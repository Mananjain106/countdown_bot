import {
  AudioPlayer,
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayerState,
  type DiscordGatewayAdapterCreator,
  type PlayerSubscription,
  type VoiceConnection,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import { Readable } from 'node:stream';
import { logger } from './logger.js';
import { prepareSpeech } from './tts.js';

export interface VoiceState {
  guildId: string;
  channelId: string;
  adapterCreator: DiscordGatewayAdapterCreator;
  connection: VoiceConnection;
  player: AudioPlayer;
  subscription: PlayerSubscription | null;
  /** Incremented to cancel the active countdown. */
  countdownId: number;
  countdownActive: boolean;
  /** True after leaveChannel, stop recovery and ignore late events. */
  canceled: boolean;
  /** True while recoverConnection is running. */
  recovering: boolean;
  /** Consecutive recovery failures for the current outage. */
  recoveryAttempts: number;
  /** True after the connection reached Ready at least once. */
  readyOnce: boolean;
  cancelReconnectDelay: ((completed: boolean) => void) | null;
  watchdog: NodeJS.Timeout | null;
  /** Resets recoveryAttempts after the connection stayed Ready for a while. */
  stabilityTimer: NodeJS.Timeout | null;
}

const states = new Map<string, VoiceState>();
const pendingJoins = new Map<string, Promise<VoiceState>>();

const READY_TIMEOUT_MS = 15_000;
const DISCONNECT_STATE_TIMEOUT_MS = 5_000;
const DISCONNECT_READY_TIMEOUT_MS = 10_000;
const NOT_READY_WATCHDOG_MS = 15_000;
const STABILITY_RESET_MS = 60_000;
const MAX_RECOVERY_ATTEMPTS = 3;
const PLAYBACK_START_TIMEOUT_MS = 6_000;
const PLAYBACK_MAX_MS = 15_000;
const PREPARE_CONCURRENCY = 4;
const PREPARE_BUDGET_MS = 20_000;
const TEXT_ONLY_PAUSE_MS = 700;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function getState(guildId: string): VoiceState | undefined {
  return states.get(guildId);
}

export function getVoiceStateCount(): number {
  return states.size;
}

/** Keep the recovery target in sync if the bot is moved to another channel. */
export function setVoiceChannel(guildId: string, channelId: string): void {
  const state = states.get(guildId);
  if (state && !state.canceled) {
    logger.log(`Voice channel changed. Guild ${guildId}, channel ${channelId}.`);
    state.channelId = channelId;
  }
}

function clearWatchdog(state: VoiceState): void {
  if (state.watchdog) {
    clearTimeout(state.watchdog);
    state.watchdog = null;
  }
}

function clearStabilityTimer(state: VoiceState): void {
  if (state.stabilityTimer) {
    clearTimeout(state.stabilityTimer);
    state.stabilityTimer = null;
  }
}

/**
 * Count recovery attempts are reset only after the connection stays Ready.
 * This stops an unstable connection from reconnecting forever.
 */
function armStabilityTimer(state: VoiceState, connection: VoiceConnection): void {
  clearStabilityTimer(state);
  state.stabilityTimer = setTimeout(() => {
    state.stabilityTimer = null;
    if (state.canceled || state.recovering) return;
    if (state.connection !== connection) return;
    if (connection.state.status !== VoiceConnectionStatus.Ready) return;
    state.recoveryAttempts = 0;
  }, STABILITY_RESET_MS);
  state.stabilityTimer.unref();
}

function armWatchdog(state: VoiceState, connection: VoiceConnection): void {
  if (state.watchdog || state.recovering || state.canceled) return;
  state.watchdog = setTimeout(() => {
    state.watchdog = null;
    if (state.canceled || state.recovering || states.get(state.guildId) !== state) return;
    if (state.connection !== connection) return;
    if (connection.state.status === VoiceConnectionStatus.Ready) return;
    logger.warn(
      `Voice connection stayed in ${connection.state.status} for ${NOT_READY_WATCHDOG_MS} ms. Guild ${state.guildId}.`,
    );
    void recoverConnection(state, `connection stuck in ${connection.state.status}`);
  }, NOT_READY_WATCHDOG_MS);
  state.watchdog.unref();
}

function subscribePlayer(state: VoiceState): void {
  if (state.canceled) return;
  if (state.connection.state.status !== VoiceConnectionStatus.Ready) return;
  try {
    if (state.subscription) {
      state.subscription.unsubscribe();
      state.subscription = null;
    }
    state.subscription = state.connection.subscribe(state.player) ?? null;
    if (state.subscription) {
      logger.log(`Audio player subscribed to voice connection. Guild ${state.guildId}.`);
    }
  } catch (error) {
    logger.error(`Failed to subscribe audio player. Guild ${state.guildId}.`, error);
  }
}

function createPlayer(guildId: string): AudioPlayer {
  const player = new AudioPlayer();
  player.on('error', (error) => {
    logger.error(`Audio player error. Guild ${guildId}.`, error);
  });
  player.on('stateChange', (oldState, newState) => {
    if (oldState.status === newState.status) return;
    logger.log(`Audio player state: ${oldState.status} -> ${newState.status}. Guild ${guildId}.`);
  });
  return player;
}

function attachConnection(state: VoiceState, connection: VoiceConnection): void {
  connection.on('error', (error) => {
    logger.error(`Voice connection error. Guild ${state.guildId}.`, error);
  });

  connection.on('stateChange', (oldState, newState) => {
    if (oldState.status === newState.status) return;
    logger.log(
      `Voice connection state: ${oldState.status} -> ${newState.status}. Guild ${state.guildId}.`,
    );
    if (state.connection !== connection) return;

    if (newState.status === VoiceConnectionStatus.Ready) {
      clearWatchdog(state);
      state.readyOnce = true;
      armStabilityTimer(state, connection);
      subscribePlayer(state);
    } else if (
      state.readyOnce &&
      !state.recovering &&
      !state.canceled &&
      (newState.status === VoiceConnectionStatus.Signalling ||
        newState.status === VoiceConnectionStatus.Connecting)
    ) {
      armWatchdog(state, connection);
    }
  });

  connection.on(VoiceConnectionStatus.Disconnected, () => {
    if (state.connection !== connection) return;
    void handleDisconnected(state, connection);
  });

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    if (state.connection !== connection && !state.recovering) return;
    if (states.get(state.guildId) !== state) return;
    if (state.recovering || state.canceled) return;
    logger.warn(`Voice connection destroyed unexpectedly. Guild ${state.guildId}.`);
    void recoverConnection(state, 'connection destroyed');
  });
}

async function handleDisconnected(state: VoiceState, connection: VoiceConnection): Promise<void> {
  if (state.recovering || state.canceled || state.connection !== connection) return;
  logger.warn(`Voice connection Disconnected. Waiting for automatic recovery. Guild ${state.guildId}.`);

  try {
    // Discord can move the bot to a new voice server/channel. The library
    // reconnects by itself when it enters Signalling or Connecting.
    await Promise.race([
      entersState(connection, VoiceConnectionStatus.Signalling, DISCONNECT_STATE_TIMEOUT_MS),
      entersState(connection, VoiceConnectionStatus.Connecting, DISCONNECT_STATE_TIMEOUT_MS),
    ]);
    await entersState(connection, VoiceConnectionStatus.Ready, DISCONNECT_READY_TIMEOUT_MS);
    logger.log(`Voice connection restored automatically. Guild ${state.guildId}.`);
  } catch (error) {
    if (state.recovering || state.canceled || state.connection !== connection) return;
    logger.warn(
      `Voice connection did not recover automatically: ${errorMessage(error)}. Guild ${state.guildId}.`,
    );
    void recoverConnection(state, `disconnected: ${errorMessage(error)}`);
  }
}

function cancelReconnectDelay(state: VoiceState): void {
  if (state.cancelReconnectDelay) {
    const cancel = state.cancelReconnectDelay;
    state.cancelReconnectDelay = null;
    cancel(false);
  }
}

function waitForReconnectDelay(state: VoiceState, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.cancelReconnectDelay = null;
      resolve(true);
    }, ms);
    state.cancelReconnectDelay = (completed: boolean) => {
      clearTimeout(timer);
      resolve(completed);
    };
    timer.unref();
  });
}

function destroyConnection(state: VoiceState): void {
  clearWatchdog(state);
  clearStabilityTimer(state);
  try {
    if (state.subscription) {
      state.subscription.unsubscribe();
      state.subscription = null;
    }
  } catch (error) {
    logger.warn(`Failed to unsubscribe audio player. Guild ${state.guildId}.`, error);
  }
  try {
    if (state.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      state.connection.destroy();
    }
  } catch (error) {
    logger.warn(`Failed to destroy voice connection. Guild ${state.guildId}.`, error);
  }
}

/**
 * Rebuild the voice connection with a bounded number of attempts.
 * Never loops forever: after MAX_RECOVERY_ATTEMPTS it leaves the channel.
 */
async function recoverConnection(state: VoiceState, reason: string): Promise<void> {
  if (state.recovering || state.canceled) return;
  if (states.get(state.guildId) !== state) return;
  state.recovering = true;
  clearWatchdog(state);
  clearStabilityTimer(state);

  // A countdown cannot continue without a voice connection.
  state.countdownId += 1;
  state.countdownActive = false;
  try {
    state.player.stop(true);
  } catch (error) {
    logger.warn(`Failed to stop audio player. Guild ${state.guildId}.`, error);
  }

  const guildId = state.guildId;

  try {
    while (!state.canceled && states.get(guildId) === state) {
      state.recoveryAttempts += 1;
      if (state.recoveryAttempts > MAX_RECOVERY_ATTEMPTS) {
        logger.error(
          `Voice recovery failed after ${MAX_RECOVERY_ATTEMPTS} attempts. Leaving voice channel. Guild ${guildId}.`,
        );
        leaveChannel(guildId);
        return;
      }

      const delayMs = 1_000 * 2 ** (state.recoveryAttempts - 1);
      logger.warn(
        `Voice reconnect attempt ${state.recoveryAttempts}/${MAX_RECOVERY_ATTEMPTS} in ${delayMs} ms. Guild ${guildId}, channel ${state.channelId}. Reason: ${reason}.`,
      );
      const completed = await waitForReconnectDelay(state, delayMs);
      if (!completed || state.canceled || states.get(guildId) !== state) return;

      // The old connection may have recovered by itself during the delay.
      if (state.connection.state.status === VoiceConnectionStatus.Ready) {
        subscribePlayer(state);
        state.recovering = false;
        logger.log(`Voice connection recovered. Guild ${guildId}.`);
        return;
      }

      destroyConnection(state);

      let connection: VoiceConnection;
      try {
        connection = joinVoiceChannel({
          channelId: state.channelId,
          guildId,
          adapterCreator: state.adapterCreator,
          selfDeaf: true,
        });
      } catch (error) {
        logger.warn(
          `Voice reconnect attempt ${state.recoveryAttempts} could not start. Guild ${guildId}.`,
          error,
        );
        continue;
      }

      state.connection = connection;
      attachConnection(state, connection);

      try {
        await entersState(connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
      } catch (error) {
        logger.warn(
          `Voice reconnect attempt ${state.recoveryAttempts} timed out: ${errorMessage(error)}. Guild ${guildId}.`,
        );
        if (state.connection === connection) destroyConnection(state);
        continue;
      }

      if (state.canceled || states.get(guildId) !== state || state.connection !== connection) {
        try {
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
        } catch {
          // Ignore cleanup errors for a connection we no longer use.
        }
        return;
      }

      state.recovering = false;
      logger.log(`Voice connection recovered. Guild ${guildId}, channel ${state.channelId}.`);
      return;
    }
  } finally {
    if (states.get(guildId) === state && !state.canceled && state.connection.state.status === VoiceConnectionStatus.Ready) {
      state.recovering = false;
    }
  }
}

async function createJoinedState(channel: VoiceBasedChannel): Promise<VoiceState> {
  const guildId = channel.guild.id;
  logger.log(`Voice channel join requested. Guild ${guildId}, channel ${channel.id}.`);

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  const state: VoiceState = {
    guildId,
    channelId: channel.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    connection,
    player: createPlayer(guildId),
    subscription: null,
    countdownId: 0,
    countdownActive: false,
    canceled: false,
    recovering: false,
    recoveryAttempts: 0,
    readyOnce: false,
    cancelReconnectDelay: null,
    watchdog: null,
    stabilityTimer: null,
  };
  attachConnection(state, connection);
  states.set(guildId, state);

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
  } catch (error) {
    logger.error(`Voice channel join failed. Guild ${guildId}.`, error);
    state.canceled = true;
    if (states.get(guildId) === state) states.delete(guildId);
    clearWatchdog(state);
    clearStabilityTimer(state);
    try {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }

  if (state.canceled || states.get(guildId) !== state) {
    try {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    } catch {
      // Ignore cleanup errors.
    }
    throw new Error('Voice join was cancelled.');
  }

  logger.log(`Voice channel joined. Guild ${guildId}, channel ${channel.id}.`);
  return state;
}

export async function joinChannel(channel: VoiceBasedChannel): Promise<VoiceState> {
  const guildId = channel.guild.id;

  const pending = pendingJoins.get(guildId);
  if (pending) return pending;

  const existing = states.get(guildId);
  if (existing && !existing.canceled) {
    const status = existing.connection.state.status;
    if (existing.channelId === channel.id && status !== VoiceConnectionStatus.Destroyed) {
      logger.log(`Already in voice channel ${channel.id}. Guild ${guildId}.`);
      return existing;
    }
    leaveChannel(guildId);
  }

  const promise = createJoinedState(channel);
  pendingJoins.set(guildId, promise);
  try {
    return await promise;
  } finally {
    if (pendingJoins.get(guildId) === promise) pendingJoins.delete(guildId);
  }
}

export function stopCountdown(guildId: string): void {
  const state = states.get(guildId);
  if (!state) return;
  state.countdownId += 1;
  state.countdownActive = false;
  try {
    state.player.stop(true);
  } catch (error) {
    logger.warn(`Failed to stop audio player. Guild ${guildId}.`, error);
  }
  logger.log(`Countdown stopped. Guild ${guildId}.`);
}

export function leaveChannel(guildId: string): void {
  const state = states.get(guildId);
  if (!state) return;
  state.canceled = true;
  state.countdownId += 1;
  state.countdownActive = false;
  clearWatchdog(state);
  clearStabilityTimer(state);
  cancelReconnectDelay(state);
  states.delete(guildId);
  try {
    state.player.stop(true);
  } catch (error) {
    logger.warn(`Failed to stop audio player. Guild ${guildId}.`, error);
  }
  destroyConnection(state);
  logger.log(`Left the voice channel. Guild ${guildId}.`);
}

export function leaveAllChannels(): void {
  for (const guildId of [...states.keys()]) {
    leaveChannel(guildId);
  }
}

function interruptibleSleep(ms: number, isCancelled: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const end = Date.now() + ms;
    const tick = () => {
      if (isCancelled() || Date.now() >= end) {
        resolve();
        return;
      }
      setTimeout(tick, Math.min(50, Math.max(0, end - Date.now())));
    };
    setTimeout(tick, Math.min(50, ms));
  });
}

/**
 * Generate all countdown clips before playback starts.
 * Requests run in small parallel batches and respect cancellation and a
 * total time budget so a failing TTS service cannot block the countdown forever.
 */
async function prepareClips(
  texts: string[],
  isCancelled: () => boolean,
): Promise<Map<string, Buffer | null>> {
  const results = new Map<string, Buffer | null>();
  const startedAt = Date.now();
  const deadline = startedAt + PREPARE_BUDGET_MS;
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (isCancelled()) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= texts.length) return;

      const text = texts[index];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        logger.warn(`TTS preparation budget reached. No audio for "${text}".`);
        results.set(text, null);
        continue;
      }

      const prepared = await prepareSpeech(text, remaining);
      results.set(text, prepared.buffer);
    }
  };

  const workerCount = Math.min(PREPARE_CONCURRENCY, texts.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  logger.log(`Countdown audio prepared in ${Date.now() - startedAt} ms.`);
  return results;
}

/**
 * Play one prepared clip and wait for the player to become Idle.
 * The text message is sent when the player emits Playing.
 */
async function playClip(
  state: VoiceState,
  text: string,
  buffer: Buffer,
  isCancelled: () => boolean,
  onPlaybackStart: () => void,
): Promise<void> {
  if (isCancelled()) return;

  if (state.connection.state.status !== VoiceConnectionStatus.Ready) {
    logger.warn(
      `Cannot play audio: voice connection is ${state.connection.state.status}. Guild ${state.guildId}.`,
    );
    return;
  }

  let resource;
  try {
    resource = createAudioResource(Readable.from(buffer), { inputType: StreamType.Arbitrary });
  } catch (error) {
    logger.error(`Failed to create audio resource for "${text}". Guild ${state.guildId}.`, error);
    return;
  }

  await new Promise<void>((resolve) => {
    const startedAt = Date.now();
    let started = false;
    let settled = false;
    let startTimer: NodeJS.Timeout | undefined;
    let maxTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (startTimer) clearTimeout(startTimer);
      if (maxTimer) clearTimeout(maxTimer);
      state.player.off('stateChange', onStateChange);
      state.player.off('error', onError);
    };

    const finish = (result: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (started) {
        logger.log(
          `Audio playback ${result}: "${text}". Duration ${Date.now() - startedAt} ms. Guild ${state.guildId}.`,
        );
      }
      resolve();
    };

    const onStateChange = (_oldState: AudioPlayerState, newState: AudioPlayerState) => {
      if (settled) return;
      if (newState.status === AudioPlayerStatus.Playing && !started) {
        started = true;
        if (startTimer) clearTimeout(startTimer);
        logger.log(`Audio playback started: ${text}. Guild ${state.guildId}.`);
        onPlaybackStart();
      } else if (newState.status === AudioPlayerStatus.Idle) {
        finish(started ? 'finished' : 'ended before start');
      }
    };

    const onError = (error: unknown) => {
      logger.error(`Audio playback error: "${text}". Guild ${state.guildId}.`, error);
      finish('failed');
    };

    state.player.on('stateChange', onStateChange);
    state.player.on('error', onError);

    startTimer = setTimeout(() => {
      if (settled) return;
      logger.warn(
        `Audio playback did not start within ${PLAYBACK_START_TIMEOUT_MS} ms: "${text}". Guild ${state.guildId}.`,
      );
      try {
        state.player.stop(true);
      } catch {
        // The playback promise resolves below.
      }
      finish('failed to start');
    }, PLAYBACK_START_TIMEOUT_MS);

    maxTimer = setTimeout(() => {
      if (settled) return;
      logger.warn(
        `Audio playback timed out after ${PLAYBACK_MAX_MS} ms: "${text}". Guild ${state.guildId}.`,
      );
      try {
        state.player.stop(true);
      } catch {
        // The playback promise resolves below.
      }
      finish('timed out');
    }, PLAYBACK_MAX_MS);

    try {
      state.player.play(resource);
    } catch (error) {
      logger.error(`Failed to start audio playback: "${text}". Guild ${state.guildId}.`, error);
      finish('failed to start');
    }
  });

  // Never let two clips overlap, even after a cancellation or timeout.
  if (state.player.state.status !== AudioPlayerStatus.Idle) {
    try {
      state.player.stop(true);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export async function runCountdown(
  state: VoiceState,
  guildId: string,
  count: number,
  send: (text: string) => Promise<unknown>,
): Promise<void> {
  if (state.canceled || states.get(guildId) !== state) return;

  if (state.countdownActive) {
    logger.warn(`Countdown rejected: another countdown is active. Guild ${guildId}.`);
    await send('A countdown is already running. Type stop to cancel it.');
    return;
  }

  state.countdownId += 1;
  const myId = state.countdownId;
  state.countdownActive = true;
  const isCancelled = () =>
    state.countdownId !== myId || state.canceled || states.get(guildId) !== state;

  if (state.recovering || state.connection.state.status !== VoiceConnectionStatus.Ready) {
    state.countdownActive = false;
    logger.warn(
      `Countdown rejected: voice connection is ${state.recovering ? 'reconnecting' : state.connection.state.status}. Guild ${guildId}.`,
    );
    await send('Voice connection is not ready. Type .spawn to reconnect.');
    return;
  }

  logger.log(`Countdown requested: ${count}. Guild ${guildId}.`);
  logger.log('Preparing countdown audio.');

  try {
    // Stop any residual audio before playback starts.
    if (state.player.state.status !== AudioPlayerStatus.Idle) {
      state.player.stop(true);
    }

    const items: { text: string; spoken: string }[] = [];
    for (let n = count; n >= 1; n -= 1) {
      items.push({ text: String(n), spoken: String(n) });
    }
    items.push({ text: '🚀 GO!', spoken: 'GO!' });

    const clips = await prepareClips(
      items.map((item) => item.spoken),
      isCancelled,
    );
    if (isCancelled()) return;

    // Messages are sent in order. Each message is queued when its audio starts.
    let sendChain: Promise<void> = Promise.resolve();
    const queueSend = (text: string) => {
      sendChain = sendChain.then(async () => {
        try {
          await send(text);
          logger.log(`Text message sent: ${text}. Guild ${guildId}.`);
        } catch (error) {
          logger.error(`Failed to send text message: "${text}". Guild ${guildId}.`, error);
        }
      });
    };

    for (const item of items) {
      if (isCancelled()) return;

      if (state.recovering || state.connection.state.status !== VoiceConnectionStatus.Ready) {
        logger.warn(`Countdown cancelled: voice connection is not Ready. Guild ${guildId}.`);
        return;
      }

      const buffer = clips.get(item.spoken) ?? null;
      if (buffer) {
        await playClip(state, item.text, buffer, isCancelled, () => queueSend(item.text));
      } else {
        // TTS failed for this clip. Send the text and wait briefly so the countdown advances.
        logger.warn(`No audio for "${item.text}". Sending text only. Guild ${guildId}.`);
        queueSend(item.text);
        await interruptibleSleep(TEXT_ONLY_PAUSE_MS, isCancelled);
      }

      if (isCancelled()) return;
      // Keep text messages in order before the next clip starts.
      await sendChain;
    }

    if (!isCancelled()) {
      logger.log(`Countdown completed: ${count}. Guild ${guildId}.`);
    }
  } finally {
    if (state.countdownId === myId) state.countdownActive = false;
  }
}
