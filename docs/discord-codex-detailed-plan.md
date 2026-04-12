# Discord + Codex Detailed Plan

## Purpose

Define a concrete, build-ready plan for connecting this local Codex setup to Discord in a way that supports:

- persistent conversation history
- multiple projects
- forkable sessions
- approval-gated actions
- future expansion beyond a single-user prototype

This document assumes the current workspace structure from:

- [docs/codex-discord-telegram-analysis.md](/Users/jacktam/Documents/Project/Codex Connection/docs/codex-discord-telegram-analysis.md)
- [docs/discord-mvp-implementation-structure.md](/Users/jacktam/Documents/Project/Codex Connection/docs/discord-mvp-implementation-structure.md)

It also uses the local Codex App Server protocol surface generated from the installed CLI:

- [references/app-server-ts/index.ts](/Users/jacktam/Documents/Project/Codex Connection/references/app-server-ts/index.ts)
- [references/app-server-schema/codex_app_server_protocol.schemas.json](/Users/jacktam/Documents/Project/Codex Connection/references/app-server-schema/codex_app_server_protocol.schemas.json)

Current local CLI version on this machine:

- `codex-cli 0.119.0-alpha.28`

## Official grounding

These decisions are based on official OpenAI Codex documentation plus the generated local protocol bindings.

- [App Server docs](https://developers.openai.com/codex/app-server)
  - use this as the primary integration path for a product-style client that needs threads, turns, streamed events, and approvals
- [Agent approvals & security](https://developers.openai.com/codex/agent-approvals-security)
  - use this to set safe sandbox and approval defaults
- [Slack integration](https://developers.openai.com/codex/integrations/slack)
  - use this as the closest official reference for chat-thread-driven Codex UX
- [CLI docs](https://developers.openai.com/codex/cli)
  - confirms the local CLI is a first-class Codex surface and that local execution is a supported model

Important takeaways from those sources:

- OpenAI already treats chat-thread-driven task launching as a valid Codex pattern in Slack
- Codex can use thread context rather than requiring the full prompt to be restated every turn
- default safety posture is local sandboxing plus approval controls, with network off by default
- the App Server exposes first-class thread, turn, fork, and approval concepts, which fits Discord better than a shell relay

## Decisions

These are the decisions to build around unless we discover a hard blocker.

### 1. Use Codex App Server, not raw CLI scraping

We should integrate through `codex app-server`, not by pretending Discord is a terminal.

Why:

- the local protocol already exposes `thread/start`, `thread/resume`, `thread/fork`, `turn/start`, `turn/steer`, and `turn/interrupt`
- it also exposes streamed notifications and approval requests
- it aligns with OpenAI’s official direction for deeper client integrations

### 2. Use `stdio` transport in v1

The local CLI defaults App Server to `stdio://`, and that is the right starting point.

Why:

- simplest transport on the same machine
- easiest process supervision model
- avoids premature network exposure
- no need to solve websocket auth before the product works

We can revisit websocket mode later if we split the worker onto another machine.

### 3. Treat Discord as UI, not as source of truth

The real source of truth should be our own database plus Codex thread IDs.

Why:

- Discord threads can be archived, renamed, deleted, or permission-shifted
- Codex thread history and runtime state should remain recoverable independent of Discord
- forks and session trees need stronger guarantees than chat history alone can provide

### 4. Use one Discord thread per Codex thread

This is the cleanest user experience.

Mapping:

- Discord channel = project
- Discord thread = backend session + Codex thread
- Discord message reply = new user turn
- Discord button = approval or control action

### 5. Support multiple projects from day one

Each project should be explicitly registered and bound to:

- repo URL
- local path
- default branch
- default test command
- Discord channel
- policy profile

No hidden project switching inside a thread.

### 6. Make forks a first-class operation

Forking should use both:

- Codex `thread/fork`
- a git branch or git worktree strategy

For any write-enabled fork, separate worktrees are the preferred default.

### 7. Default to safe execution

Initial worker defaults should be:

- `approvalPolicy: "on-request"`
- `approvalsReviewer: "user"`
- sandbox policy: `workspaceWrite`
- network access: `false`
- writable roots: the selected project workspace only
- `persistExtendedHistory: true`
- `experimentalRawEvents: false`

These defaults match the spirit of the official security docs while still allowing useful work.

## Proposed system topology

```mermaid
flowchart LR
    U["Discord User"] --> B["discord-bot"]
    B --> C["control-plane"]
    C --> Q["job queue"]
    Q --> W["worker"]
    W --> A["codex app-server (stdio)"]
    A --> W
    W --> DB["PostgreSQL"]
    C --> DB
    B --> DB
    W --> FS["Project workspace / git worktrees"]
```

## How Discord maps to Codex

### Discord objects

- server or guild: installation boundary
- category: optional team or domain grouping
- channel: one project
- thread: one Codex session
- reply message: one user turn
- buttons: approve, deny, cancel, fork, show diff

### Codex App Server objects

- thread: persistent Codex conversation
- turn: one prompt or follow-up in that thread
- server request: approval or elicitation callback
- server notification: streaming updates, token usage, diffs, plans, command output

### Backend objects

- project
- session
- turn
- approval request
- artifact
- workspace binding
- Discord binding

## Required App Server methods

These are the protocol methods we should plan around now because they are already present in the generated local bindings.

### Session lifecycle

- `thread/start`
- `thread/resume`
- `thread/read`
- `thread/list`
- `thread/fork`
- `thread/setName`
- `thread/archive`
- `thread/unarchive`

### Turn lifecycle

- `turn/start`
- `turn/steer`
- `turn/interrupt`

### Streaming and inspection

- `thread/started`
- `thread/status/changed`
- `thread/tokenUsage/updated`
- `turn/started`
- `turn/completed`
- `turn/diff/updated`
- `turn/plan/updated`
- `item/agentMessage/delta`
- `item/commandExecution/outputDelta`
- `item/fileChange/outputDelta`

### Approval and user input

- `item/commandExecution/requestApproval`
- `item/fileChange/requestApproval`
- `item/permissions/requestApproval`
- `item/tool/requestUserInput`
- `applyPatchApproval`
- `execCommandApproval`

## Detailed workflow mapping

### 1. Create a new Discord session

User action:

- `/session new project:<name> task:<prompt>`

Control-plane action:

- validate project access
- create `session` row with status `starting`
- enqueue worker job

Worker action:

- start or attach to managed App Server connection
- call `thread/start`
- pass:
  - `cwd` = project root
  - `approvalPolicy` = `"on-request"`
  - `approvalsReviewer` = `"user"`
  - sandbox = workspace-write, network disabled
  - `developerInstructions` = shared Discord bridge operating rules
  - `persistExtendedHistory` = `true`
- optionally call `thread/setName`
- call `turn/start` with the initial user prompt

Discord action:

- create Discord thread
- post “session started”
- stream updates as they arrive

### 2. Continue a session

User action:

- reply inside the Discord thread

Control-plane action:

- locate backend session by Discord thread ID
- persist the user message as a pending turn

Worker action:

- if no active turn is running, call `turn/start`
- if the user is steering an active turn, call `turn/steer`

Rule:

- normal follow-up messages use `turn/start`
- only use `turn/steer` when there is a known active turn and the user is intentionally steering it

### 3. Resume a session after restart

User action:

- `/session resume <session_id>` or reply in a previously bound Discord thread

Worker action:

- call `thread/resume`
- if needed, call `thread/read` with `includeTurns=true`
- rebuild any in-memory routing state

Important:

- our backend should be able to recover even if the worker process crashed
- Discord thread existence should not be required for Codex thread recovery

### 4. Fork a session

User action:

- `/session fork <session_id> mode:conversation|branch|worktree`

Control-plane action:

- create child session linked to parent session
- choose workspace strategy

Worker action:

- call `thread/fork`
- if mode is `branch`, create a new git branch
- if mode is `worktree`, create a dedicated git worktree
- update the forked thread `cwd` if worktree mode is used

Discord action:

- create a new Discord thread
- post a backlink to the parent session

Default:

- use `worktree` for any fork that may write files

### 5. Interrupt a running turn

User action:

- press `Cancel` button or run `/session cancel`

Worker action:

- call `turn/interrupt`

Discord action:

- mark the turn as interrupted
- leave the session open for future turns

### 6. Handle approvals

When App Server sends approval-related requests:

- `item/commandExecution/requestApproval`
- `item/fileChange/requestApproval`
- `item/permissions/requestApproval`
- `applyPatchApproval`
- `execCommandApproval`

The control-plane should:

- persist an `approval_request` row
- classify the request
- post a Discord message with buttons

The Discord bot should show:

- action requested
- cwd or target path
- short reason if present
- diff summary when available
- `Approve once`
- `Approve for session` if the callback supports it
- `Deny`

Design rule:

- never auto-approve from Discord in v1
- keep the reviewer as `user`, not `guardian_subagent`

## Recommended developer instructions for Codex threads

Every thread created by the Discord bridge should inject stable developer instructions tailored to the chat surface.

The instructions should tell Codex:

- the user is interacting from Discord, not a terminal
- progress should be concise and incremental
- risky or destructive actions must wait for approval
- diffs and plans should be summarized before applying changes
- outputs should favor short status updates over huge logs

This keeps the agent behavior better aligned to Discord UX.

## Data model additions

These tables should exist in PostgreSQL before implementation starts.

### `projects`

- `id`
- `name`
- `repo_url`
- `local_path`
- `default_branch`
- `default_test_command`
- `discord_guild_id`
- `discord_channel_id`
- `policy_profile`
- `created_at`

### `sessions`

- `id`
- `project_id`
- `codex_thread_id`
- `parent_session_id`
- `discord_thread_id`
- `discord_channel_id`
- `workspace_strategy`
- `workspace_path`
- `git_branch`
- `status`
- `title`
- `created_by_discord_user_id`
- `created_at`
- `updated_at`

### `turns`

- `id`
- `session_id`
- `codex_turn_id`
- `discord_message_id`
- `request_text`
- `status`
- `started_at`
- `completed_at`

### `approval_requests`

- `id`
- `session_id`
- `turn_id`
- `codex_request_id`
- `codex_item_id`
- `kind`
- `reason`
- `payload_json`
- `status`
- `discord_message_id`
- `resolved_by_discord_user_id`
- `resolved_at`

### `artifacts`

- `id`
- `session_id`
- `turn_id`
- `kind`
- `path`
- `summary`
- `payload_json`
- `created_at`

### `discord_bindings`

- `id`
- `guild_id`
- `channel_id`
- `thread_id`
- `session_id`
- `project_id`

## Package-level implementation plan

### `packages/codex-runtime`

This package should become the typed App Server client.

Responsibilities:

- spawn `codex app-server`
- perform JSON-RPC initialize handshake
- expose typed methods for thread and turn actions
- route notifications by `threadId` and `turnId`
- route approval callbacks back to control-plane
- reconnect and resume after process restart

Recommended files:

- `src/app-server-process.ts`
- `src/jsonrpc-client.ts`
- `src/methods/thread.ts`
- `src/methods/turn.ts`
- `src/methods/approval.ts`
- `src/event-router.ts`
- `src/session-router.ts`

### `apps/worker`

Responsibilities:

- supervise the App Server process
- execute queued session jobs
- create worktrees and branches
- persist runtime notifications as structured events
- translate App Server requests into approval records

### `apps/control-plane`

Responsibilities:

- own project registration and session metadata
- expose APIs used by the Discord bot
- own approval lifecycle
- own session-to-Discord mappings

### `apps/discord-bot`

Responsibilities:

- register slash commands
- create and archive Discord threads
- post streaming updates
- render approval and fork controls
- convert thread replies into queued turns

## Discord command contract

These are the commands to implement first.

### Project commands

- `/project add`
- `/project list`
- `/project sync`

### Session commands

- `/session new`
- `/session list`
- `/session resume`
- `/session fork`
- `/session cancel`
- `/session close`

### Inspection commands

- `/status`
- `/diff`
- `/artifacts`

### Approval actions

- `Approve once`
- `Approve for session`
- `Deny`

### Thread reply behavior

Any normal message reply inside an active session thread should enqueue a new `turn/start`.

## Worker process strategy

### V1 recommendation

Use one long-lived worker-managed App Server process per worker instance.

Why:

- simple process supervision
- supports multiple threads on one connection
- easiest way to route notifications centrally
- lower startup overhead than per-session processes

### When to revisit

Revisit this if:

- per-project isolation becomes a hard requirement
- process crashes affect too many active sessions
- concurrency grows enough that one connection becomes noisy

### Future alternative

Move to per-project or per-session App Server processes if we need stronger failure isolation later.

## Sandbox and security defaults

Initial defaults:

- sandbox type: workspace-write
- writable roots: project root only
- network access: false
- approval reviewer: user
- approval policy: on-request

Additional rules:

- only approved Discord users can start sessions
- only approved channels can bind to projects
- only project-scoped workspaces are writable
- no arbitrary `command/exec` from chat in v1
- no danger-full-access mode
- no automatic push to remote

## Event ingestion plan

The worker should persist high-signal events only.

Persist:

- thread started
- turn started
- agent message deltas
- command output summaries
- diff updates
- plan updates
- approvals requested
- turn completed
- thread archived or closed

Do not dump full raw terminal output into Discord by default.

Instead:

- persist full output in the database or artifact storage when needed
- post concise progress summaries to Discord
- attach full logs only on explicit request

## Milestones

### Milestone 1: Protocol foundation

Deliverables:

- generated App Server types committed
- worker can spawn `codex app-server`
- typed JSON-RPC client works
- `thread/start`, `thread/resume`, `turn/start` implemented

Acceptance:

- create a thread locally without Discord and complete one turn

### Milestone 2: Discord shell

Deliverables:

- bot login and command registration
- `/project add`
- `/session new`
- Discord thread creation

Acceptance:

- starting a session from Discord creates a Codex thread and posts streaming updates

### Milestone 3: Persistence

Deliverables:

- PostgreSQL schema
- session and turn persistence
- resume support

Acceptance:

- restart services and continue a prior session successfully

### Milestone 4: Approvals

Deliverables:

- approval request persistence
- Discord approve or deny buttons
- App Server approval response handling

Acceptance:

- a blocked action can be approved from Discord and the turn continues

### Milestone 5: Forks and worktrees

Deliverables:

- `/session fork`
- worktree creation
- parent-child session graph

Acceptance:

- a forked Discord thread continues independently in a separate worktree

## Risks and open questions

### 1. Approval UX nuance

The protocol includes several approval callback shapes, including `applyPatchApproval`, `execCommandApproval`, and `item/*/requestApproval`.

Open question:

- which of these appear consistently for all write flows in our target configuration?

Plan:

- test with a small harness before building the full Discord UI

### 2. Process recovery

If the worker or App Server process crashes mid-turn, some streamed state may be lost from memory.

Plan:

- always persist session and turn records outside the worker
- rely on `thread/resume` and `thread/read` for recovery

### 3. Output volume

Discord is a poor sink for massive logs.

Plan:

- aggregate verbose output into artifacts
- keep live updates concise

### 4. Version churn

The local CLI is an alpha build and the generated protocol includes experimental and unstable fields.

Plan:

- keep our client wrapper narrow
- avoid depending on unstable fields unless needed
- pin the tested Codex CLI version in documentation

## Pre-implementation checklist

These are the decisions and fixes worth locking down before we start building the actual services.

### Must decide before implementation

#### 1. Trust model

We need to decide whether v1 is:

- single-user private bot
- small allowlisted team bot

Why it matters:

- changes Discord permission design
- changes approval routing assumptions
- changes database schema for access control

Recommendation:

- start as single-user or strict allowlist

#### 2. Project onboarding model

We need to decide how a project becomes usable by the bot.

Options:

- manual registration of an existing local path
- bot clones repositories itself

Why it matters:

- affects `/project add`
- affects security and filesystem policy
- affects worker setup complexity

Recommendation:

- v1 should register existing local paths only

#### 3. Workspace isolation default

We need to choose the default write model:

- shared checkout
- git branch in same checkout
- git worktree per write-enabled session

Why it matters:

- determines fork behavior
- determines concurrency safety
- determines cleanup strategy

Recommendation:

- read-only sessions may share a checkout
- write-enabled sessions and forks should use worktrees

#### 4. Active-turn behavior

We need to decide what happens when a Discord reply arrives while a turn is still running.

Options:

- queue a new turn
- steer the active turn
- reject and ask the user to use a special command

Why it matters:

- changes Discord UX
- changes worker scheduling
- affects risk of accidental instruction collisions

Recommendation:

- default to queueing
- reserve steering for an explicit `/steer` command or button later

#### 5. Persistence boundary

We need to decide what is authoritative:

- only Codex thread history
- our database plus Codex thread IDs

Why it matters:

- affects recovery
- affects audits
- affects fork and artifact behavior

Recommendation:

- our database is the source of truth
- Codex thread history is a runtime-aligned backing store, not the only record

#### 6. Approval policy surface

We need to decide which approval actions appear in Discord v1.

Open choices:

- approve once only
- approve once plus approve for session
- command approvals only
- command plus file change plus permission escalation approvals

Why it matters:

- affects Discord component design
- affects safety posture
- depends on the actual App Server callback behavior

Recommendation:

- implement all request types
- expose `Approve once` and `Deny` first
- add `Approve for session` only after local protocol testing confirms the semantics cleanly

#### 7. Artifact retention policy

We need to decide what we keep and for how long.

Why it matters:

- affects database size
- affects privacy posture
- affects observability and debugging

Recommendation:

- keep summaries and metadata in PostgreSQL
- store large logs and diffs as artifacts
- avoid posting raw full logs to Discord by default

### Must validate before implementation

These are not product decisions so much as things we should test immediately.

#### 1. Approval callback coverage

We should confirm which of these fire in real local runs:

- `item/commandExecution/requestApproval`
- `item/fileChange/requestApproval`
- `applyPatchApproval`
- `execCommandApproval`

This is the single biggest protocol uncertainty right now.

#### 2. App Server recovery behavior

We should confirm:

- whether one long-lived App Server process handles multiple active threads well
- what state is recoverable through `thread/resume` and `thread/read`
- what happens if the worker process dies mid-turn

#### 3. Fork semantics with changed `cwd`

We should confirm:

- how cleanly `thread/fork` works when we move the fork to a worktree path
- whether the thread’s stored Git metadata stays coherent after that move

#### 4. Streaming event volume

We should confirm:

- how noisy `item/*` notifications are in practice
- what minimum aggregation we need before reflecting updates into Discord

### Fixes to make now

These are small but worthwhile before coding starts.

#### 1. Pin the tested Codex CLI version

Current tested local version:

- `codex-cli 0.119.0-alpha.28`

We should document this as the initial supported version so protocol churn does not quietly break the integration.

#### 2. Restart Codex if we want MCP-based OpenAI doc lookups in-session

The official OpenAI docs MCP server was added globally, but this current session does not see it yet.

That suggests a restart is needed before MCP doc tools become usable here.

#### 3. Create a thin protocol harness before the Discord bot

This should be treated as a gate, not an optional extra.

Success criteria:

- starts App Server
- initializes JSON-RPC
- creates a thread
- starts a turn
- logs notifications
- handles one approval callback end-to-end

### Safe to defer

These do not need to block the first implementation pass.

- websocket App Server transport
- guardian subagent approval reviewer
- multi-guild support
- automatic repository cloning
- advanced role-based access control
- Telegram companion adapter
- polished diff rendering beyond basic summaries

## Immediate next build step

The next highest-value implementation step is:

1. create the `pnpm` workspace files
2. add a typed `packages/codex-runtime` client scaffold
3. implement a tiny local harness that:
   - starts App Server
   - calls `thread/start`
   - calls `turn/start`
   - logs notifications
   - handles one approval callback path

That harness should exist before we write Discord bot logic, because it will validate the protocol assumptions in the safest possible loop.
