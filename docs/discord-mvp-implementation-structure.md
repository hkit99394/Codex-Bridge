# Discord MVP Implementation Structure

## Goal

Turn the Discord-first architecture into a buildable project layout that supports:

- multiple projects
- persistent sessions
- forkable conversations
- approval-gated code changes
- future Telegram or web adapters without reworking the backend

## Recommended stack

This is an opinionated but practical starting point:

- language: TypeScript
- package manager: `pnpm`
- monorepo: `pnpm` workspaces
- Discord SDK: `discord.js`
- API layer: `Fastify`
- database: PostgreSQL
- queue: `pg-boss`
- validation: `zod`
- ORM or query layer: Drizzle or Prisma

Why this shape:

- Discord and service glue are both strong in TypeScript
- PostgreSQL can hold both durable state and the job queue
- `pg-boss` avoids introducing Redis for the MVP
- a monorepo makes it easy to share types and policy code

## Top-level layout

```text
Codex Connection/
  apps/
    discord-bot/
    control-plane/
    worker/
  packages/
    domain/
    db/
    queue/
    policy/
    codex-runtime/
    workspace/
    config/
    observability/
  docs/
  infra/
```

## App responsibilities

### `apps/discord-bot`

The Discord-facing application.

Responsibilities:

- register slash commands
- create and manage Discord threads
- receive user messages and interactions
- map Discord events into backend commands
- render status, approvals, and artifacts back into Discord

Should not own:

- session truth
- project truth
- Codex execution logic
- git/worktree logic

Suggested internal structure:

```text
apps/discord-bot/
  src/
    index.ts
    bootstrap/
    commands/
    interactions/
    presenters/
    thread-sync/
    clients/
```

### `apps/control-plane`

The API and orchestration boundary.

Responsibilities:

- own projects, sessions, forks, approvals, and artifact metadata
- expose internal APIs for the Discord bot
- create jobs for the worker
- maintain session state transitions
- act as the system of record for conversations

Suggested internal structure:

```text
apps/control-plane/
  src/
    index.ts
    routes/
    services/
    use-cases/
    repositories/
    mappers/
```

### `apps/worker`

The background executor for Codex and workspace actions.

Responsibilities:

- consume queued jobs
- create or resume Codex runtime sessions
- stream execution events
- manage git branches and worktrees
- run tests and gather artifacts
- request approvals for write actions

Suggested internal structure:

```text
apps/worker/
  src/
    index.ts
    jobs/
    execution/
    approvals/
    artifacts/
    adapters/
```

## Package responsibilities

### `packages/domain`

Pure domain models and shared contracts.

Examples:

- `Project`
- `Session`
- `Turn`
- `Fork`
- `ApprovalRequest`
- command and event schemas

This package should have no Discord SDK or database dependency.

### `packages/db`

Database schema and persistence layer.

Examples:

- migrations
- typed database client
- repository implementations
- seed helpers

### `packages/queue`

Job definitions and queue utilities.

Examples:

- job names
- enqueue helpers
- worker registration
- retry and dead-letter policies

### `packages/policy`

All guardrails in one place.

Examples:

- who can access which project
- which actions need approval
- dangerous command denylist
- output redaction helpers

### `packages/codex-runtime`

The Codex adapter abstraction.

Responsibilities:

- create session
- resume session
- fork session if supported
- stream events
- submit prompts or tasks
- normalize runtime output

This package is where you keep the interface flexible enough to support Codex now and another agent later if needed.

### `packages/workspace`

Workspace and git isolation logic.

Responsibilities:

- resolve project working directory
- create branch
- create worktree
- attach session to workspace
- run test commands safely

### `packages/config`

Environment configuration and validation.

Examples:

- Discord token
- database URL
- allowed guild IDs
- bot mode flags

### `packages/observability`

Shared logging, tracing, and event formatting.

Examples:

- structured logger
- request correlation IDs
- session-scoped logs
- audit event helpers

## Recommended folder tree

```text
apps/
  discord-bot/
    src/
      index.ts
      bootstrap/register-commands.ts
      bootstrap/start-bot.ts
      commands/project-add.ts
      commands/project-list.ts
      commands/project-use.ts
      commands/session-new.ts
      commands/session-list.ts
      commands/session-resume.ts
      commands/session-fork.ts
      commands/status.ts
      commands/approve.ts
      commands/cancel.ts
      interactions/on-message.ts
      interactions/on-button.ts
      presenters/post-status.ts
      presenters/post-artifact.ts
      thread-sync/create-thread.ts
      thread-sync/archive-thread.ts
      clients/control-plane-client.ts

  control-plane/
    src/
      index.ts
      routes/projects.ts
      routes/sessions.ts
      routes/approvals.ts
      routes/artifacts.ts
      services/project-service.ts
      services/session-service.ts
      services/fork-service.ts
      services/approval-service.ts
      services/artifact-service.ts
      use-cases/create-session.ts
      use-cases/fork-session.ts
      use-cases/record-turn.ts
      use-cases/request-approval.ts
      repositories/project-repository.ts
      repositories/session-repository.ts
      repositories/turn-repository.ts

  worker/
    src/
      index.ts
      jobs/run-turn-job.ts
      jobs/fork-session-job.ts
      jobs/collect-artifacts-job.ts
      execution/run-readonly-task.ts
      execution/run-write-task.ts
      approvals/create-approval-checkpoint.ts
      artifacts/save-diff-summary.ts
      artifacts/save-test-results.ts
      adapters/codex-runner.ts

packages/
  domain/
    src/
      project.ts
      session.ts
      turn.ts
      fork.ts
      approval.ts
      artifact.ts
      commands.ts
      events.ts

  db/
    src/
      client.ts
      schema/
      migrations/
      repositories/

  queue/
    src/
      jobs.ts
      enqueue.ts
      worker.ts

  policy/
    src/
      access-policy.ts
      approval-policy.ts
      redaction.ts

  codex-runtime/
    src/
      types.ts
      codex-client.ts
      event-normalizer.ts

  workspace/
    src/
      resolve-project-path.ts
      branch-manager.ts
      worktree-manager.ts
      command-runner.ts

  config/
    src/
      env.ts

  observability/
    src/
      logger.ts
      audit.ts
```

## Service boundaries

Keep these rules strict:

- Discord bot can call the control-plane, but not the database directly
- worker can call the database through repositories and can publish events, but should not know Discord details
- Codex runtime adapter should not contain Discord logic
- workspace code should not know about Discord or approval UI
- policy checks should be reusable from both control-plane and worker

## Core flow

### New session

1. Discord user runs `/session new <project> <task>`
2. `discord-bot` sends request to `control-plane`
3. `control-plane` creates `session` and `turn`
4. `control-plane` enqueues `run-turn-job`
5. `worker` starts Codex session and executes task
6. `worker` persists events and artifacts
7. `discord-bot` posts thread updates from control-plane data

### Fork session

1. Discord user runs `/session fork <session_id> mode:worktree`
2. `control-plane` creates child session linked to parent
3. `control-plane` enqueues `fork-session-job`
4. `worker` creates branch or worktree and initializes new runtime session
5. `discord-bot` creates new Discord thread and links back to the original

### Approval flow

1. `worker` reaches a write checkpoint
2. `worker` asks `control-plane` to create an approval request
3. `discord-bot` renders approve or deny buttons
4. user clicks approve
5. `control-plane` records approval
6. `worker` resumes the blocked step

## Database shape

Minimum tables:

- `projects`
- `sessions`
- `session_forks`
- `turns`
- `messages`
- `approval_requests`
- `artifacts`
- `workspace_bindings`
- `job_runs`

## Deployment shape

For local development:

- `discord-bot` process
- `control-plane` process
- `worker` process
- PostgreSQL

For a later hosted deployment:

- bot and API can be separate services
- workers can scale horizontally
- project workspaces can move to dedicated runners

## What not to collapse together

Avoid a single giant bot process that:

- talks to Discord
- stores session truth
- runs Codex
- manages git
- writes directly to the database

That works for a demo, but it becomes hard to reason about once you add forks, approvals, or more than one project.

## Suggested next implementation step

After this structure, the next useful artifact should be:

1. `pnpm` workspace scaffolding
2. PostgreSQL schema for projects and sessions
3. Discord slash command contract
4. stubbed control-plane endpoints
5. worker job contracts

That would give you a true skeleton to start coding against.
