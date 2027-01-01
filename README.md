# Discord Voice Countdown Bot

A small Discord bot. It speaks a countdown in a voice channel and sends every number in the text channel.

Built with Node.js, TypeScript, discord.js and `@discordjs/voice`.

## Commands

The bot uses normal text messages, not slash commands. Commands ignore case and extra spaces.

| Message | What the bot does |
| --- | --- |
| `.spawn` | Joins the voice channel you are in. Replies `Spawned successfully!` |
| `go 5` | Counts down from 5 to 1. Sends and speaks each number, then says `🚀 GO!` |
| `go 2` | Counts down from 2 to 1. |
| `stop` | Stops the active countdown. Replies `Countdown stopped!` |
| `leave` | Stops the countdown and leaves the voice channel. Replies `Left the voice channel!` |

Rules:

- The number in `go <number>` must be a whole number from 1 to 60.
- If you are not in a voice channel, `.spawn` replies `You must be in a voice channel first!`.
- If the bot is already in a voice channel on that server, `.spawn` replies `I'm already spawned in a voice channel!`.
- If the bot is not in a voice channel when you type `go 5`, it joins your channel first.
- Only one countdown can run at a time. A new `go` during a countdown gets a reply.
- Messages from bots are ignored.
- Unrelated messages get no reply.

## Requirements

- Node.js 22.12.0 or newer. `@discordjs/voice` needs this version.
- No system FFmpeg install is needed. The `ffmpeg-static` package installs an FFmpeg binary for you.
- The `opusscript` package supplies the Opus audio encoder. It is pure JavaScript (WebAssembly), so no native build tools are needed.
- The voice text (TTS) comes from `discord-tts`, which uses the public Google Translate voice endpoint with language `en`. It needs outbound HTTPS access and no API key.

## Project structure

```
src/
  index.ts      Discord client, gateway logs, message handling, shutdown, startup
  commands.ts   Text command parser
  voice.ts      Voice join, leave, recovery, countdown and audio playback
  tts.ts        TTS pre-generation, timeout and small audio cache
  logger.ts     Timestamped log output
  health.ts     HTTP health check server for Render
  types/        Type declaration for discord-tts
dist/           Compiled JavaScript (created by npm run build, not committed)
```

## Environment variables

| Name | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | Yes | Bot token from the Discord Developer Portal. Never commit it. |
| `PORT` | No | Port for the health server. Render sets it automatically. Default is 3000. |

Copy `.env.example` to `.env` for local runs. `.env` is in `.gitignore`.

## Local setup

```bash
npm install
npm run build
# Windows Git Bash:
DISCORD_TOKEN="your-token" npm start
# PowerShell:
$env:DISCORD_TOKEN="your-token"; npm start
```

Or run the TypeScript directly during development:

```bash
DISCORD_TOKEN="your-token" npm run dev
```

## Discord Developer Portal setup

1. Create an application and a bot at https://discord.com/developers/applications.
2. Open the **Bot** page and copy the token. Put it in `DISCORD_TOKEN`, not in code.
3. Under **Privileged Gateway Intents**, turn on **Message Content Intent**. The bot needs it to read `go 5`, `stop` and `leave`.
4. Under **OAuth2 -> URL Generator**, select the scopes `bot` and the permissions **View Channels**, **Send Messages**, **Connect** and **Speak**.
5. Open the generated URL and add the bot to your server.

The bot requests these intents: `Guilds`, `GuildMessages`, `MessageContent` and `GuildVoiceStates`.

## How the countdown stays in sync

1. `go N` checks the voice connection is `Ready`.
2. The bot makes all TTS clips for `N ... 1` and `GO!` before the countdown starts. Up to 4 requests run in parallel. Each request has a timeout, and the total preparation has a 20 second budget.
3. The generated audio is kept in memory in a small cache. Numbers 1 to 60 and `GO!` are reused, so later countdowns start almost at once.
4. The clips play one by one through one `AudioPlayer`. The next clip starts only after the player emits `idle`, so clips cannot overlap.
5. The text message for a number is sent when the player emits `playing` for that clip. The text log and the audio log then have almost the same timestamp.
6. `🚀 GO!` is queued after the number `1` clip emits `idle`.
7. If TTS fails for a clip, the bot still sends the text and waits 0.7 seconds, so the countdown does not stop.

The old version sent the text first and then made the TTS request. It also waited for the player to become idle and had no working timeout for a failed TTS request. That caused the delay between the text and the voice.

## Voice connection recovery

- The bot logs every voice connection state change and every audio player state change.
- If the connection enters `Disconnected`, the bot first waits for the library to reconnect on its own.
- If the connection enters `Signalling` or `Connecting` and is not `Ready` again within 15 seconds, the bot rebuilds the connection.
- A rebuild attempt has a delay of 1, 2 or 4 seconds. The bot tries at most 3 times. After that it leaves the channel and logs an error. It does not loop forever.
- An active countdown is cancelled when the voice connection is lost. Run `go N` again after the connection recovers.
- `leave` cancels a pending reconnect.
- If Discord or a user disconnects the bot from voice, the bot detects it and cleans up.
- Only one voice connection and one audio player exist per server.

## Logging

Every log line starts with a time in `[HH:MM:SS]` format (UTC on Render). The bot never logs the Discord token.

```
[18:30:01] Bot starting...
[18:30:01] Health server started on http://0.0.0.0:10000/health
[18:30:03] Discord Gateway connected.
[18:30:04] Bot ready. Logged in as YourBot#1234
[18:30:10] Voice channel join requested. Guild 123, channel 456.
[18:30:12] Voice connection Ready. Guild 123, channel 456.
[18:30:12] Audio player subscribed to voice connection. Guild 123.
[18:35:00] Countdown requested: 5. Guild 123.
[18:35:00] Preparing countdown audio.
[18:35:01] TTS generated: "5". 7296 bytes in 350 ms.
[18:35:01] Countdown audio prepared in 900 ms.
[18:35:01] Audio playback started: 5. Guild 123.
[18:35:01] Text message sent: 5. Guild 123.
[18:35:01] Audio playback finished: "5". Duration 520 ms. Guild 123.
...
[18:35:04] Countdown completed: 5. Guild 123.
```

The bot also logs:

- Voice connection and audio player state changes.
- TTS generation time and cache hits.
- Audio playback start time, end time and duration.
- Countdown stops, completions and cancellations.
- Gateway disconnect, reconnect and resume events.
- Voice reconnect attempts and results.
- Unhandled promise rejections, uncaught exceptions and stack traces.
- Every 5 minutes: uptime, memory use (RSS and heap), voice connection count and bot ready state.

## Health check server

The bot starts a small HTTP server on `0.0.0.0` at the `PORT` from the environment.

- `GET /health` returns HTTP 200 with JSON: `{"status":"ok","botReady":true,"uptimeSeconds":123,"memoryMb":61,"voiceConnections":1}`.
- `botReady` shows if the Discord client is connected. The HTTP response is 200 as long as the process runs.
- Other paths return 404.
- Errors in the request handler or on the server are logged and do not crash the bot.

The Discord bot starts on its own. HTTP requests are not needed for the bot to work.

**Note:** The health endpoint does not keep the bot awake on Render Free. See the limitations below.

## Deploy to Render (Free Web Service)

1. Push this project to a GitHub repository (see below).
2. In the Render dashboard, choose **New -> Web Service** and connect the repository.
3. Use these settings:
   - **Runtime:** Node
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `node dist/index.js`
   - **Instance Type:** Free
   - **Health Check Path:** `/health` (optional, but recommended)
4. Add the environment variable `DISCORD_TOKEN` with your bot token. `PORT` is set by Render.
5. Click **Deploy Web Service**.

Render reads the Node version from `engines.node` in `package.json` and installs the Linux FFmpeg binary through `ffmpeg-static`.

### Shutdown

On `SIGTERM` or `SIGINT` (for example during a Render deploy or restart), the bot leaves voice channels, stops audio, closes the Discord client, closes the health server and exits. A 5 second safety timeout stops a stuck shutdown.

## How to tell why the bot went offline

| Cause | What the logs show |
| --- | --- |
| **Render sleep** | All logs stop with no shutdown message and no error. The health endpoint does not answer. After wake, the process starts again with `Bot starting...` and uptime starts from zero. Free Web Services sleep after about 15 minutes without inbound HTTP traffic. |
| **Discord Gateway disconnect** | `Discord Gateway disconnected (shard 0, code ...)`. Then reconnect and resume lines. The process and health endpoint keep running. |
| **Voice connection disconnect** | `Voice connection Disconnected` or `Voice connection state: ready -> signalling`. Then reconnect attempts and either `Voice connection recovered` or, after 3 failed tries, `Voice recovery failed ... Leaving voice channel`. The bot stays online in Discord. |
| **Process crash or out of memory** | Logs stop at an error or at once. If it is a JavaScript error, a stack trace and `Uncaught exception. Exiting.` appear. `Bot starting...` appears again after Render restarts the service. The 5 minute `Status:` line shows the memory use before the crash. |

The code has no fixed 5 minute timer. A voice or gateway drop can happen at any time. The old code only waited 5 seconds after a voice `Disconnected` event and then left the channel. It did not check that the connection became `Ready` again and did not try to rebuild the connection.

## GitHub upload

```bash
git init
git add .
git commit -m "Prepare Discord countdown bot for Render"
git branch -M main
git remote add origin https://github.com/YOUR-USER/YOUR-REPO.git
git push -u origin main
```

Before you push, check that `git status` does not list `.env`. The `.gitignore` excludes `node_modules/`, `dist/` and `.env`. Commit `package-lock.json` so the install is the same on Render.

## Tests and checks

Run locally:

```bash
npm install
npm run build
npm start   # with DISCORD_TOKEN set
curl http://localhost:3000/health
```

Local checks do not test the real Discord voice connection. A live test needs a real bot token, a Discord server and a voice channel, and must be done after the Render deploy.

### Live tests to run after deploy

1. Start the bot, join a voice channel, wait 5 minutes, then type `go 5`. Check that the bot responds and counts down.
2. Join a voice channel, wait 10 minutes, then type `go 10`. Check all 10 numbers are sent and spoken.
3. Run several countdowns one after the other. Check that audio does not overlap and that the text order is correct.
4. Type `stop` during a countdown. Check that audio stops at once.
5. Type `leave`. Check that audio stops and the bot leaves the channel.
6. Break the voice connection (for example, move the bot to another channel or disconnect the network briefly). Check the logs for recovery or for a clear error after 3 attempts.
7. Read the `Status:` log line before and after several countdowns. Check that memory use returns to about the same value.

## Known limitations of Render Free

- **Sleep:** A Free Web Service sleeps after about 15 minutes without inbound HTTP traffic. When it sleeps, the bot disconnects from Discord and misses commands until it wakes up. The next HTTP request (for example a visit to `/health`) wakes it again, and startup takes some time. The health endpoint does not prevent sleep.
- **No 24/7 uptime:** This setup does not guarantee that the bot is always online. For always-on use, use a paid Render instance type or another host that does not sleep.
- **Memory and CPU:** The free instance has 512 MB RAM and a shared CPU. `ffmpeg-static` adds an FFmpeg binary (about 80 MB) to the build, and the bot runs one short FFmpeg process per spoken clip. The TTS cache keeps a few small clips in memory.
- **Build time:** `npm install` downloads the FFmpeg binary. A cold build takes longer than a normal Node install.
- **TTS reliability:** Speech uses the public Google Translate voice endpoint through `discord-tts`. It needs no API key and is free, but Google can limit or change it. If TTS fails, the countdown still sends the text numbers and continues after a short pause.
- **Ephemeral storage:** Render Free does not keep files between deploys. The bot stores no data on disk.
- **Command format:** The bot only reads messages with the exact commands, for example `go 5`. Files, images and logs are not sent by `go`.
