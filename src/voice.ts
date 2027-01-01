import {
  AudioPlayer,
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from '@discordjs/voice';
import discordTTS from 'discord-tts';
import type { VoiceBasedChannel } from 'discord.js';
import type { Readable } from 'node:stream';

interface VoiceState {
  connection: VoiceConnection;
  player: AudioPlayer;
  /** Incremented to cancel the active countdown. */
  countdownId: number;
}

const states = new Map<string, VoiceState>();

export function getState(guildId: string): VoiceState | undefined {
  return states.get(guildId);
}

export async function joinChannel(channel: VoiceBasedChannel): Promise<VoiceState> {
  const guildId = channel.guild.id;
  const existing = states.get(guildId);

  if (
    existing &&
    existing.connection.state.status !== VoiceConnectionStatus.Destroyed &&
    existing.connection.joinConfig.channelId === channel.id
  ) {
    return existing;
  }

  if (existing) {
    leaveChannel(guildId);
  }

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  const player = new AudioPlayer();
  player.on('error', (error) => console.error('Audio player error:', error));
  connection.on('error', (error) => console.error('Voice connection error:', error));

  const state: VoiceState = { connection, player, countdownId: 0 };
  states.set(guildId, state);

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      // Wait for a channel move or a short network drop to recover.
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      console.warn(`Voice connection lost in guild ${guildId}. Leaving channel.`);
      if (states.get(guildId) === state) {
        leaveChannel(guildId);
      } else {
        connection.destroy();
      }
    }
  });

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    if (states.get(guildId) === state) {
      state.countdownId += 1;
      state.player.stop(true);
      states.delete(guildId);
      console.log(`Voice connection closed in guild ${guildId}.`);
    }
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
  } catch (error) {
    connection.destroy();
    if (states.get(guildId) === state) states.delete(guildId);
    throw error;
  }

  connection.subscribe(player);
  console.log(`Voice channel joined. Guild ${guildId}, channel ${channel.id}.`);
  return state;
}

export function stopCountdown(guildId: string): void {
  const state = states.get(guildId);
  if (!state) return;
  state.countdownId += 1;
  state.player.stop(true);
  console.log(`Countdown stopped. Guild ${guildId}.`);
}

export function leaveChannel(guildId: string): void {
  const state = states.get(guildId);
  if (!state) return;
  state.countdownId += 1;
  states.delete(guildId);
  state.player.stop(true);
  state.connection.destroy();
  console.log(`Left the voice channel. Guild ${guildId}.`);
}

export function leaveAllChannels(): void {
  for (const guildId of [...states.keys()]) {
    leaveChannel(guildId);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Speak one piece of text in the voice channel and wait until it ends.
 * If speech fails, the countdown still ticks after a short pause.
 */
async function playSpeech(state: VoiceState, text: string, isCancelled: () => boolean): Promise<void> {
  if (isCancelled()) return;

  let stream: Readable | null = null;
  try {
    stream = discordTTS.getVoiceStream(text, { lang: 'en' });
    stream.on('error', (error) => console.error('TTS stream error:', error));
  } catch (error) {
    console.error('TTS error:', error);
  }

  if (!stream) {
    await sleep(900);
    return;
  }

  let resource;
  try {
    resource = createAudioResource(stream, { inputType: StreamType.Arbitrary });
  } catch (error) {
    console.error('Audio playback failed:', error);
    stream.destroy();
    return;
  }

  try {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.player.off(AudioPlayerStatus.Idle, finish);
        state.player.off('error', finish);
        resolve();
      };
      // Do not hang if the TTS stream never delivers audio.
      const timer = setTimeout(() => {
        state.player.stop(true);
        finish();
      }, 5_000);
      state.player.once(AudioPlayerStatus.Idle, finish);
      state.player.once('error', finish);
      state.connection.subscribe(state.player);
      state.player.play(resource);
      if (isCancelled()) state.player.stop(true);
    });
  } catch (error) {
    console.error('Audio playback failed:', error);
  } finally {
    // Release the audio stream if it is still open.
    if (!stream.destroyed) stream.destroy();
  }
}

export async function runCountdown(
  state: VoiceState,
  guildId: string,
  count: number,
  send: (text: string) => Promise<unknown>,
): Promise<void> {
  state.countdownId += 1;
  const myId = state.countdownId;
  const isCancelled = () => state.countdownId !== myId || states.get(guildId) !== state;

  state.player.stop(true);
  console.log(`Countdown started. Guild ${guildId}, from ${count}.`);

  for (let n = count; n >= 1 && !isCancelled(); n -= 1) {
    await send(String(n));
    await playSpeech(state, String(n), isCancelled);
  }

  if (isCancelled()) return;

  await send('🚀 GO!');
  await playSpeech(state, 'GO!', isCancelled);

  if (!isCancelled()) {
    console.log(`Countdown completed. Guild ${guildId}, from ${count}.`);
  }
}
