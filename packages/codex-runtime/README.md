# codex-runtime

Adapter layer for creating, resuming, and streaming Codex sessions.

This package should normalize Codex runtime events into shared domain events.

## Current scope

Milestone 1 now includes a minimal local App Server harness that can:

- start `codex app-server`
- initialize the JSON-RPC session
- create a thread
- start a turn
- stream notifications
- auto-resolve approval callbacks for harness testing

Main files:

- `src/app-server-client.ts`
- `src/jsonrpc.ts`
- `src/generated.ts`
- `src/harness.ts`

## Run the harness

From the repo root:

```bash
npm install
npm run codex:harness -- --prompt "Reply with exactly: harness ok"
```

Useful flags:

- `--cwd /absolute/path`
- `--name "Session Name"`
- `--approval deny|approve-once|approve-session`
- `--timeout-ms 60000`
- `--raw-notifications`

## Notes

- The harness uses the built JavaScript output with `node`, not `tsx`, because that is more reliable in restricted environments.
- Codex App Server writes session and trusted-project state under `~/.codex`, so fully sandboxed runs may fail unless that path is writable.
- Initial end-to-end validation succeeded locally with a simple read-only prompt after allowing Codex to write its state under `~/.codex`.
