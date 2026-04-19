# discord-bot

Discord-facing app for slash commands, thread management, approval buttons, and session rendering.

This service translates Discord interactions into control-plane calls. It keeps a small local binding file for Discord thread IDs and queued replies, but it does not own Codex session truth or workspace logic.

## Current scope

The current MVP bot supports:

- `/project-list`
- `/session-new`
- `/session-status`
- `/approvals`
- one Discord thread per CodexBridge session
- thread replies as follow-up turns
- pending approval buttons for approve once, approve for session, deny, and cancel

## Run

From the repo root:

```bash
npm install
npm run discord-bot
```

Required environment variables:

- `DISCORD_BOT_TOKEN`
- `DISCORD_APPLICATION_ID`
- `DISCORD_GUILD_ID`
- `DISCORD_ALLOWED_USER_IDS`
  - comma-separated Discord user IDs allowed to create sessions, send follow-up prompts, and resolve approvals

Optional environment variables:

- `CODEX_BRIDGE_CONTROL_PLANE_URL`
  - default: `http://127.0.0.1:8787`
- `CODEX_BRIDGE_DISCORD_STATE_PATH`
  - default: `.tmp/codex-bridge/discord-bot-state.json`
- `CODEX_BRIDGE_DISCORD_POLL_INTERVAL_MS`
  - default: `4000`

## Discord setup

Create a bot application in the Discord developer portal and invite it with:

- `bot`
- `applications.commands`

Recommended bot permissions:

- View Channels
- Send Messages
- Send Messages in Threads
- Create Public Threads
- Read Message History
- Use Slash Commands

Enable the `MESSAGE CONTENT INTENT` because the bot treats normal thread replies as follow-up prompts.

To find Discord user IDs, enable `Developer Mode` in Discord, then right-click a user and choose `Copy User ID`.

## Notes

- The bot currently stores Discord thread bindings and queued replies in a local JSON file for fast iteration.
- The control-plane remains the source of truth for projects, sessions, turns, and approvals.
- Long assistant responses are truncated to fit Discord safely in v1.
- The bot now runs in default-deny mode for operators: only user IDs listed in `DISCORD_ALLOWED_USER_IDS` can mutate or approve work.
- Permission approvals can be granted from Discord. Richer request types like user-input prompts, MCP elicitations, and client-side tool calls are surfaced and can be explicitly denied or cancelled, but they do not yet have full answer forms in Discord.
