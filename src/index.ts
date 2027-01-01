import { Client, Events, GatewayIntentBits } from 'discord.js';
import { isValidCount, parseCommand } from './commands.js';
import { startHealthServer, type HealthServer } from './health.js';
import {
  getState,
  joinChannel,
  leaveAllChannels,
  leaveChannel,
  runCountdown,
  stopCountdown,
} from './voice.js';

console.log('Bot starting...');

const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error('Missing DISCORD_TOKEN environment variable.');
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
  console.error('Discord client error:', error);
});

client.on(Events.ShardDisconnect, (event, shardId) => {
  console.warn(`Discord connection lost (shard ${shardId}, code ${event.code}). Reconnecting...`);
});

client.on(Events.ShardReconnecting, (shardId) => {
  console.log(`Discord reconnecting (shard ${shardId})...`);
});

client.on(Events.ShardResume, (shardId, replayedEvents) => {
  console.log(`Discord connection restored (shard ${shardId}, replayed ${replayedEvents} events).`);
});

client.on(Events.ShardError, (error, shardId) => {
  console.error(`Discord connection error (shard ${shardId}):`, error);
});

client.once(Events.ClientReady, (readyClient) => {
  botReady = true;
  console.log('Discord connection successful.');
  console.log(`Bot ready. Logged in as ${readyClient.user.tag}`);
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
      case 'join': {
        if (!memberChannel) {
          await reply('You are not in a voice channel. Join one first, then type !join.');
          return;
        }
        await joinChannel(memberChannel);
        await reply('Joined voice channel successfully!');
        return;
      }

      case 'go': {
        if (!isValidCount(command.count)) {
          await reply('Countdown value must be a whole number between 1 and 60.');
          return;
        }
        let state = getState(guildId);
        if (!state) {
          if (!memberChannel) {
            await reply('The bot is not in a voice channel. Join one first, then type !join.');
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
    console.error('Command failed:', error);
  }
});

let health: HealthServer | null = null;
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received. Shutting down...`);

  // Do not hang if a step below does not finish.
  setTimeout(() => {
    console.error('Shutdown timed out.');
    process.exit(0);
  }, 5_000).unref();

  try {
    leaveAllChannels();
  } catch (error) {
    console.error('Failed to leave voice channels:', error);
  }

  try {
    client.destroy();
  } catch (error) {
    console.error('Failed to destroy Discord client:', error);
  }

  try {
    await health?.close();
  } catch (error) {
    console.error('Failed to close health server:', error);
  }

  console.log('Shutdown complete.');
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

async function main(): Promise<void> {
  health = await startHealthServer(() => botReady);

  client.login(token).catch((error) => {
    console.error('Discord login failed:', error);
  });
}

main().catch((error) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
