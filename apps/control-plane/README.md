# control-plane

Internal API and orchestration service for projects, sessions, forks, approvals, and artifacts.

This service is the system of record for the chat-driven coding workflow.

## Current scope

The current implementation is a minimal local control-plane with:

- file-backed persistence
- a single shared Codex App Server client
- project registration
- session creation
- follow-up turn creation
- approval request persistence
- approval resolution endpoint
- event capture for session and turn lifecycle

## Run

From the repo root:

```bash
npm install
npm run control-plane
```

Defaults:

- host: `127.0.0.1`
- port: `8787`
- state file: `.tmp/codex-bridge/control-plane-state.json`

Optional environment variables:

- `CODEX_BRIDGE_HOST`
- `CODEX_BRIDGE_PORT`
- `CODEX_BRIDGE_STATE_PATH`
- `CODEX_BRIDGE_CODEX_COMMAND`
  - optional absolute path to the `codex` executable when `codex` is not on your shell `PATH`

Example on macOS if Codex is installed from the app bundle:

```bash
export CODEX_BRIDGE_CODEX_COMMAND='/Applications/Codex.app/Contents/Resources/codex'
```

## Routes

- `GET /health`
- `GET /state`
- `GET /projects`
- `POST /projects`
- `GET /sessions`
- `GET /sessions/:id`
- `GET /sessions/:id/events`
- `POST /sessions`
- `POST /sessions/:id/turns`
- `GET /approvals`
- `POST /approvals/:id/resolve`

### Example

Register a project:

```bash
curl -s -X POST http://127.0.0.1:8787/projects \
  -H 'content-type: application/json' \
  --data '{"id":"local-root","name":"CodexBridge Root","rootPath":"/absolute/path/to/repo"}'
```

Create a session:

```bash
curl -s -X POST http://127.0.0.1:8787/sessions \
  -H 'content-type: application/json' \
  --data '{"projectId":"local-root","title":"Smoke test","prompt":"Reply with exactly: control plane ok"}'
```

## Notes

- The service starts and validates its Codex runtime connection on boot.
- Creating sessions or turns will cause Codex to write session state under `~/.codex`, so fully sandboxed environments may need elevated execution.
- The current persistence layer is JSON-file-backed for fast iteration. PostgreSQL is still the intended long-term store.
- If startup fails with `spawn codex ENOENT`, set `CODEX_BRIDGE_CODEX_COMMAND` to the full path of your Codex binary.
