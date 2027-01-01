# Discord Voice Countdown Bot

A small Discord bot. It speaks a countdown in a voice channel and sends every number in the text channel.

Built with Node.js, TypeScript, discord.js and `@discordjs/voice`.

## Commands

The bot uses normal text messages, not slash commands. Commands ignore case and extra spaces.

| Message | What the bot does |
| --- | --- |
| `!join` | Joins the voice channel you are in. Replies `Joined voice channel successfully!` |
| `go 5` | Counts down from 5 to 1. Sends and speaks each number, then says `🚀 GO!` |
| `go 2` | Counts down from 2 to 1. |
| `stop` | Stops the active countdown. Replies `Countdown stopped!` |
| `leave` | Stops the countdown and leaves the voice channel. Replies `Left the voice channel!` |

Rules:

- The number in `go <number>` must be a whole number from 1 to 60.
- If the bot is not in a voice channel when you type `go 5`, it joins your channel first.
- Messages from bots are ignored.
- Unrelated messages get no reply.

## Requirements

- Node.js 22.12.0 or newer. `@discordjs/voice` needs this version.
- No system FFmpeg install is needed. The `ffmpeg-static` package installs an FFmpeg binary for you.
- The `opusscript` package supplies the Opus audio encoder. It is pure JavaScript (WebAssembly), so no native build tools are needed.
- The voice text (TTS) comes from `discord-tts`, which uses the public Google Translate voice endpoint. It needs outbound HTTPS access and no API key.

## Project structure

```
src/
  index.ts      Discord client, message handling, shutdown, startup
  commands.ts   Text command parser
  voice.ts      Voice join, leave, countdown and TTS playback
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

## Health check server

The bot starts a small HTTP server on `0.0.0.0` at the `PORT` from the environment.

- `GET /health` returns HTTP 200 with JSON: `{"status":"ok","botReady":true,"uptimeSeconds":123}`.
- `botReady` shows if the Discord client is connected. The HTTP response is 200 as long as the process runs.
- Other paths return 404.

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

### Logs to expect

```
Bot starting...
Health server started on http://0.0.0.0:10000/health
Discord connection successful.
Bot ready. Logged in as YourBot#1234
Voice channel joined. Guild 123, channel 456.
Countdown started. Guild 123, from 5.
Countdown completed. Guild 123, from 5.
```

The bot writes a log for disconnect, reconnect, stop, leave, TTS errors and Discord errors. It never logs the token.

### Shutdown

On `SIGTERM` or `SIGINT` (for example during a Render deploy or restart), the bot leaves voice channels, stops audio, closes the Discord client, closes the health server and exits.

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

## Known limitations of Render Free

- **Sleep:** A Free Web Service sleeps after about 15 minutes without inbound HTTP traffic. When it sleeps, the bot disconnects from Discord and misses commands until it wakes up. The next HTTP request (for example a visit to `/health`) wakes it again, and startup takes some time. The health endpoint does not prevent sleep.
- **No 24/7 uptime:** This setup does not guarantee that the bot is always online. For always-on use, use a paid Render instance type or another host that does not sleep.
- **Memory and CPU:** The free instance has 512 MB RAM and a shared CPU. `ffmpeg-static` adds an FFmpeg binary (about 80 MB) to the build, and a countdown runs one short FFmpeg process per number.
- **Build time:** `npm install` downloads the FFmpeg binary. A cold build takes longer than a normal Node install.
- **TTS reliability:** Speech uses the public Google Translate voice endpoint through `discord-tts`. It needs no API key and is free, but Google can limit or change it. If TTS fails, the countdown still sends the text numbers and continues after a short pause.
- **Ephemeral storage:** Render Free does not keep files between deploys. The bot stores no data on disk.
- **Command format:** The bot only reads messages with the exact commands, for example `go 5`. Files, images and logs are not sent by `go`.
