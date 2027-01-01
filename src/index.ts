import { Client, Events, GatewayIntentBits } from 'discord.js';
import { isValidCount, parseCommand } from './commands.js';
import { startHealthServer, type HealthServer } from './health.js';
import { logger } from './logger.js';
import {
  getState,
  getVoiceStateCount,
  joinChannel,
  leaveAllChannels,
  leaveChannel,
  runCountdown,
  setVoiceChannel,
  stopCountdown,
} from './voice.js';

logger.log('Bot starting...');

const token = process.env.DISCORD_TOKEN;
if (!token) {
  logger.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

let botReady = false;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

client.on(Events.Error, (error) => {
  logger.error('Discord client error.', error);
});

client.on(Events.Warn, (message) => {
  logger.warn(`Discord client warning: ${message}`);
});

client.on(Events.ShardDisconnect, (event, shardId) => {
  logger.warn(
    `Discord Gateway disconnected (shard ${shardId}, code ${event.code}, reason ${event.reason || 'none'}). Waiting for automatic reconnect.`,
  );
});

client.on(Events.ShardReconnecting, (shardId) => {
  logger.log(`Discord Gateway reconnecting (shard ${shardId})...`);
});

client.on(Events.ShardResume, (shardId, replayedEvents) => {
  logger.log(`Discord Gateway connection restored (shard ${shardId}, replayed ${replayedEvents} events).`);
});

client.on(Events.ShardError, (error, shardId) => {
  logger.error(`Discord Gateway connection error (shard ${shardId}).`, error);
});

client.on(Events.Invalidated, () => {
  // The session cannot be resumed. Let discord.js attempt automatic reconnection.
  logger.warn('Discord session was invalidated. The client will try to reconnect automatically.');
});

client.once(Events.ClientReady, (readyClient) => {
  botReady = true;
  logger.log('Discord Gateway connected.');
  logger.log(`Bot ready. Logged in as ${readyClient.user.tag}`);
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== client.user?.id) return;
  const guildId = newState.guild.id;
  if (!getState(guildId)) return;

  if (newState.channelId === null) {
    logger.warn(`Bot was disconnected from voice by Discord or a user. Guild ${guildId}.`);
    leaveChannel(guildId);
  } else if (oldState.channelId !== newState.channelId) {
    setVoiceChannel(guildId, newState.channelId);
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;
  if (!message.channel.isTextBased() || message.channel.isDMBased()) return;

  const command = parseCommand(message.content);
  if (!command) return;

  const guildId = message.guild.id;
  const memberChannel = message.member?.voice.channel ?? null;
  const reply = (text: string) => message.channel.send(text);

  try {
    switch (command.type) {
      case 'spawn': {
        if (getState(guildId)) {
          await reply("I'm already spawned in a voice channel!");
          return;
        }
        if (!memberChannel) {
          await reply('You must be in a voice channel first!');
          return;
        }
        await joinChannel(memberChannel);
        await reply('Spawned successfully!');
        return;
      }

      case 'go': {
        if (!isValidCount(command.count)) {
          logger.warn(`Invalid countdown value ignored: ${command.count}. Guild ${guildId}.`);
          await reply('Countdown value must be a whole number between 1 and 60.');
          return;
        }
        let state = getState(guildId);
        if (!state) {
          if (!memberChannel) {
            await reply('The bot is not in a voice channel. Join one first, then type .spawn.');
            return;
          }
          state = await joinChannel(memberChannel);
        }
        await runCountdown(state, guildId, command.count, reply);
        return;
      }

      case 'stop': {
        stopCountdown(guildId);
        await reply('Countdown stopped!');
        return;
      }

      case 'leave': {
        leaveChannel(guildId);
        await reply('Left the voice channel!');
        return;
      }
    }
  } catch (error) {
    logger.error(`Command failed in guild ${guildId}.`, error);
    try {
      await reply('Voice connection could not be started. Try again shortly.');
    } catch (replyError) {
      logger.error(`Failed to send error reply. Guild ${guildId}.`, replyError);
    }
  }
});

let health: HealthServer | null = null;
let shuttingDown = false;

const statsTimer = setInterval(() => {
  const memory = process.memoryUsage();
  const toMb = (bytes: number) => Math.round(bytes / 1048576);
  logger.log(
    `Status: uptime ${Math.round(process.uptime())} s, memory rss ${toMb(memory.rss)} MB, heap ${toMb(memory.heapUsed)}/${toMb(memory.heapTotal)} MB, voice connections ${getVoiceStateCount()}, bot ready ${botReady}.`,
  );
}, 5 * 60_000);
statsTimer.unref();

// Log gateway debug messages that hint at heartbeat or connection problems.
client.on(Events.Debug, (message) => {
  const isHeartbeatProblem = /heartbeat/i.test(message) && /fail|timeout|miss|not ack|late/i.test(message);
  const isConnectionProblem = /\b(close|error|invalid|disconnect)\b/i.test(message);
  if (isHeartbeatProblem || isConnectionProblem) {
    logger.log(`Gateway debug: ${message}`);
  }
});

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.log(`${signal} received. Shutting down...`);

  // Do not hang if a step below does not finish.
  setTimeout(() => {
    logger.error('Shutdown timed out.');
    process.exit(0);
  }, 5_000).unref();

  clearInterval(statsTimer);

  try {
    leaveAllChannels();
  } catch (error) {
    logger.error('Failed to leave voice channels.', error);
  }

  try {
    client.destroy();
  } catch (error) {
    logger.error('Failed to destroy Discord client.', error);
  }

  try {
    await health?.close();
  } catch (error) {
    logger.error('Failed to close health server.', error);
  }

  logger.log('Shutdown complete.');
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection.', reason);
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception. Exiting.', error);
  process.exit(1);
});

async function main(): Promise<void> {
  health = await startHealthServer(() => botReady);

  client.login(token!).catch((error) => {
    logger.error('Discord login failed.', error);
    process.exit(1);
  });
}

main().catch((error) => {
  logger.error('Fatal startup error.', error);
  process.exit(1);
});
