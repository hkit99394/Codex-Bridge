# Discord Server Setup Guide

This guide walks through setting up a brand new Discord server for CodexBridge and connecting it to the local control-plane and Discord bot in this repo.

## What you will set up

- a Discord application
- a Discord bot user
- bot install permissions for your server
- the required local environment variables
- the local CodexBridge control-plane
- the local CodexBridge Discord bot

## Prerequisites

- a Discord account with permission to install apps into your server
- a brand new or private Discord server for testing
- Node.js and `npm`
- this repository checked out locally
- a local project path you want CodexBridge to control

## Step 1: Create the Discord app

1. Open the Discord Developer Portal:
   `https://discord.com/developers/applications`
2. Click `New Application`.
3. Enter a name such as `CodexBridge`.
4. Create the application.

## Step 2: Collect the Discord credentials

In the Discord Developer Portal:

1. Open `General Information`.
2. Copy the `Application ID`.
   Save it as `DISCORD_APPLICATION_ID`.
3. Open `Bot`.
4. Under `Token`, generate or reset the token, then copy it.
   Save it as `DISCORD_BOT_TOKEN`.

Important:

- Treat the bot token like a password.
- If you expose it, reset it immediately.

## Step 3: Enable the required bot setting

On the `Bot` page in the Developer Portal:

1. Find `Privileged Gateway Intents`.
2. Enable `MESSAGE CONTENT INTENT`.

CodexBridge needs this because the bot reads normal replies inside Discord threads as follow-up prompts.

## Step 4: Configure install settings

In the Developer Portal, open `Installation`.

Under `Guild Install`, include these scopes:

- `bot`
- `applications.commands`

Grant these bot permissions:

- `View Channels`
- `Send Messages`
- `Send Messages in Threads`
- `Create Public Threads`
- `Read Message History`
- `Use Slash Commands`

Then copy the install link from the same page and use it to add the bot to your Discord server.

## Step 5: Get your server ID and user ID

In Discord:

1. Open `User Settings -> Advanced`.
2. Enable `Developer Mode`.
3. Right-click the server icon and choose `Copy ID`.
   Save it as `DISCORD_GUILD_ID`.
4. Right-click your own Discord user and choose `Copy ID`.
   Save it for `DISCORD_ALLOWED_USER_IDS`.

If multiple operators should control the bot, collect each user ID and store them as a comma-separated list.

Example:

```bash
DISCORD_ALLOWED_USER_IDS='123456789012345678,234567890123456789'
```

## Step 6: Install local dependencies

From the repository root:

```bash
npm install
```

## Step 7: Start the control-plane

In one terminal:

```bash
npm run control-plane
```

By default the control-plane listens on:

```bash
http://127.0.0.1:8787
```

## Step 8: Register a local project

Before Discord can open a Codex session, the control-plane needs at least one registered project.

Replace `/absolute/path/to/your/project` with the real local path:

```bash
curl -s -X POST http://127.0.0.1:8787/projects \
  -H 'content-type: application/json' \
  --data '{"id":"local-root","name":"CodexBridge Root","rootPath":"/absolute/path/to/your/project"}'
```

You can change `id` and `name`, but `local-root` is a good first default.

## Step 9: Export the Discord bot environment variables

In a second terminal:

```bash
export DISCORD_BOT_TOKEN='your_bot_token'
export DISCORD_APPLICATION_ID='your_application_id'
export DISCORD_GUILD_ID='your_server_id'
export DISCORD_ALLOWED_USER_IDS='your_user_id'
```

Optional overrides:

```bash
export CODEX_BRIDGE_CONTROL_PLANE_URL='http://127.0.0.1:8787'
export CODEX_BRIDGE_DISCORD_STATE_PATH='.tmp/codex-bridge/discord-bot-state.json'
export CODEX_BRIDGE_DISCORD_POLL_INTERVAL_MS='4000'
export CODEX_BRIDGE_CODEX_COMMAND='/Applications/Codex.app/Contents/Resources/codex'
```

## Step 10: Start the Discord bot

In that same second terminal:

```bash
npm run discord-bot
```

If startup succeeds, the bot will connect to Discord and register the guild slash commands for the configured server.

## Step 11: First smoke test in Discord

In your Discord server:

1. Run `/project-list`
   You should see the registered project such as `local-root`.
2. Run `/session-new`
   Use:
   - `project`: `local-root`
   - `prompt`: `Reply with exactly: discord bot ok`
3. CodexBridge should create a Discord thread for the session.
4. Reply inside that thread with another prompt to test follow-up turns.
5. If an approval request appears, use the approval buttons in Discord.

## Supported slash commands in the current MVP

- `/project-list`
- `/session-new`
- `/session-status`
- `/approvals`

## Common problems

### Slash commands do not appear

Check:

- the bot was installed with `applications.commands`
- `DISCORD_GUILD_ID` matches the server where you are testing
- the bot process actually started without crashing

### Bot says you are not authorized

Your Discord user ID is not included in `DISCORD_ALLOWED_USER_IDS`.

### Bot cannot read thread replies

Check:

- `MESSAGE CONTENT INTENT` is enabled on the bot page
- you restarted the local bot after enabling it

### Bot cannot create or use threads

Recheck the bot permissions:

- `Create Public Threads`
- `Send Messages in Threads`
- `Read Message History`

Also make sure the channel itself does not override those permissions.

### `/project-list` works but `/session-new` fails

Check:

- the project path in the control-plane is a real local path
- the control-plane is still running
- Codex can write its session state under `~/.codex`

### Control-plane fails with `spawn codex ENOENT`

Your shell cannot find the `codex` executable.

On macOS, if Codex is installed from the app bundle, try:

```bash
export CODEX_BRIDGE_CODEX_COMMAND='/Applications/Codex.app/Contents/Resources/codex'
npm run control-plane
```

You can also add that directory to your `PATH`, but using `CODEX_BRIDGE_CODEX_COMMAND` is the most explicit fix for CodexBridge.

### The bot was installed but does not respond

Check both local processes:

- `npm run control-plane`
- `npm run discord-bot`

Both must be running at the same time for the full flow to work.

## Local references

- `apps/control-plane/README.md`
- `apps/discord-bot/README.md`
- `apps/discord-bot/src/config.ts`

## Official Discord references

- Discord quick start:
  `https://docs.discord.com/developers/quick-start/getting-started`
- OAuth2 and permissions:
  `https://docs.discord.com/developers/platform/oauth2-and-permissions`
- Gateway intents and Message Content Intent:
  `https://docs.discord.com/developers/events/gateway`
- Finding Application ID and Guild ID:
  `https://support-dev.discord.com/hc/en-us/articles/360028717192-Where-can-I-find-my-Application-Team-Server-ID`
