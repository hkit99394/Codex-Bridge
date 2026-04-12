# Codex Control via Discord or Telegram

## Goal

Let a user send commands from Discord or Telegram and have a local Codex-powered worker:

- receive the request
- decide whether it is safe to run
- execute the task in a controlled workspace
- return progress and results back to chat

This repository is currently empty, so this document is a greenfield architecture analysis rather than a review of an existing implementation.

## Online landscape update

Reviewed on March 27, 2026.

The first version of this document was based on first-principles architecture only. After a quick research pass, there are clearly existing community patterns worth borrowing from.

### What appears to exist already

#### Telegram bridges for Claude Code

- `RichardAtCT/claude-code-telegram`
  - GitHub: <https://github.com/RichardAtCT/claude-code-telegram>
  - Strong reference for: mobile-first remote control, session persistence, auth, file navigation, quick actions, and git status from Telegram

- `Nickqiaoo/chatcode`
  - GitHub: <https://github.com/Nickqiaoo/chatcode>
  - Strong reference for: permission modes, project management, Telegram-friendly tool approval flows, and message formatting

#### Discord bridges for Claude Code

- `RhysSullivan/claude-sandbox-bot`
  - GitHub: <https://github.com/RhysSullivan/claude-sandbox-bot>
  - Strong reference for: Discord thread-per-session UX, streaming agent updates, and sandboxed execution

- `zebbern/claude-code-discord`
  - GitHub: <https://github.com/zebbern/claude-code-discord>
  - Strong reference for: slash-command-heavy Discord workflows, role-based access control, branch-aware organization, and chat-triggered shell/git operations

#### Multi-platform remote coding agent projects

- `coleam00/remote-agentic-coding-system`
  - GitHub: <https://github.com/coleam00/remote-agentic-coding-system>
  - Especially relevant because it explicitly positions itself as a remote control layer for both Claude Code and Codex across Telegram, GitHub, and additional adapters
  - Strong reference for: adapter pattern, persistent sessions, assistant abstraction, and platform-agnostic command routing

- `potproject/code-agent`
  - GitHub: <https://github.com/potproject/code-agent>
  - Not a Discord or Telegram bot, but highly relevant because it already exposes both Claude Code and Codex through GitHub comments and automates patch/PR flows

### What appears not to exist officially

I did not find an official OpenAI-maintained Discord bot or Telegram bot for Codex.

What does exist officially:

- OpenAI Codex CLI repository
  - <https://github.com/openai/codex>
- OpenAI engineering write-up on the Codex harness and App Server
  - <https://openai.com/index/unlocking-the-codex-harness/>

The OpenAI App Server write-up is especially important because it suggests the most future-aligned architecture is not "screen scrape the CLI" or "relay raw shell text from chat." Instead, it points toward a client/server model where a chat bot can act as a client surface for a Codex runtime using a bidirectional protocol, approvals, persistent threads, and structured events.

### Updated conclusion from the research

The ecosystem evidence supports three conclusions:

1. Telegram is a proven personal-control interface
   - The community examples show Telegram works well for 1:1 remote coding because approval buttons, status updates, and quick project actions map cleanly to mobile chat

2. Discord is a proven team-control interface
   - The Discord examples consistently lean on threads, slash commands, and role-based controls, which makes Discord stronger for collaborative workflows

3. For Codex specifically, a bridge built around structured sessions is more credible than a raw shell relay
   - The best community projects already add session persistence, permission gates, and adapter layers
   - OpenAI's App Server direction reinforces that same design choice

## What "control Codex" should mean

There are three different levels of control:

1. Task submission
   - "Analyze this repo"
   - "Run tests"
   - "Summarize errors"

2. Session interaction
   - "Continue"
   - "Apply the suggested fix"
   - "Show me the diff"

3. Full remote shell control
   - arbitrary command execution from chat

For an MVP, aim for level 1 first, then add a small amount of level 2. Avoid level 3 unless this is strictly personal-use and heavily locked down.

## Recommended architecture

The cleanest design is a bot + bridge + worker model.

```text
Discord/Telegram
        |
        v
   Bot Adapter
        |
        v
 Command Router
        |
        v
 Safety Layer
        |
        v
 Codex Worker Runtime
        |
        +--> local repo / files
        +--> test commands
        +--> result formatter
        |
        v
 Reply back to Discord/Telegram
```

### Components

#### 1. Bot Adapter

One adapter per chat platform.

- Discord: slash commands, bot mentions, threads
- Telegram: bot commands, inline keyboard buttons, message replies

Responsibility:

- receive user messages
- identify the chat user
- map the message into a normalized internal command

#### 2. Command Router

Turns chat messages into internal actions such as:

- `start_task`
- `continue_task`
- `show_status`
- `cancel_task`
- `show_diff`

This keeps Discord and Telegram-specific code thin.

#### 3. Safety Layer

This is the most important part.

Suggested controls:

- allowlist who can use the bot
- map each user to allowed repositories
- restrict commands by policy
- require confirmation for risky actions
- strip secrets from outputs
- cap runtime, token use, and output size

#### 4. Codex Worker Runtime

This should run locally on the machine that has access to the repo and tooling.

The worker can:

- launch Codex or a Codex-like agent flow
- keep task state
- stream progress
- collect artifacts such as logs, patch summaries, and diffs

#### 5. Result Formatter

Chat platforms are not terminals, so raw output will be noisy.

Format responses into:

- short status updates
- expandable logs or attached text files
- diff summaries
- action buttons like `Approve`, `Cancel`, `Show Diff`

## Best implementation pattern

### Pattern A: Job queue and worker

This is the best option for stability.

Flow:

1. User sends `/codex fix failing tests`
2. Bot creates a job
3. Worker picks up the job
4. Worker runs the task in a controlled workspace
5. Bot posts status updates and final result

Pros:

- resilient
- easy to retry
- easy to audit
- safer than a live shell bridge

Cons:

- a little slower
- more moving parts

### Pattern B: Live interactive session bridge

This gives more of a "remote Codex terminal" feel.

Flow:

1. User opens a session in chat
2. Messages are routed to a persistent worker session
3. Worker sends back streaming updates

Pros:

- more natural conversation
- supports follow-up instructions

Cons:

- harder session management
- harder concurrency
- higher risk of accidental misuse

### Pattern C: Direct shell command relay

The bot forwards text directly into a shell or agent process.

This is not recommended for anything beyond a private experiment because:

- permissions are hard to control
- audit trails are weaker
- prompt injection and command abuse become much more dangerous

Note:

Some community projects do expose shell or git operations directly from chat. They are useful references for UX and command design, but they also illustrate why strong policy controls, role checks, allowlists, and approval gates are mandatory.

## Discord vs Telegram

### Discord strengths

- better for team use
- slash commands are structured
- threads are good for long-running jobs
- richer permissions model
- better UI for logs, files, and approvals

### Discord weaknesses

- slightly heavier bot setup
- more UI decisions if you want a polished workflow

### Telegram strengths

- faster to get running
- simple command model
- good for 1:1 control from mobile
- inline buttons work well for approve/cancel/status

### Telegram weaknesses

- weaker team workflow than Discord
- chat history can get noisy for technical output
- permission boundaries are simpler, which can be a downside for group use

### Recommendation

- If this is for personal control from your phone: start with Telegram
- If this is for shared engineering workflows: start with Discord

## Discord-first architecture for persistent, forkable, multi-project use

If the target experience is:

- keep all conversation history
- support multiple ongoing conversations at once
- work across multiple repositories or projects
- fork a conversation into a new branch of work

then Discord is the better frontend surface.

The key design decision is this:

- Discord should be the user interface
- the backend should own the real session graph

Do not treat a Discord thread as the source of truth. Treat it as a view over a persistent backend session.

### Recommended model

```text
Discord Server
  -> Channel or category per project
  -> Thread per active session
  -> Message actions / slash commands per turn

Discord Bot
  -> command parsing
  -> permission checks
  -> message/thread sync

Session Service
  -> session store
  -> fork graph
  -> project mapping
  -> approval state

Codex Runtime Adapter
  -> create/resume/fork threads
  -> stream events
  -> request approvals
  -> collect diffs/artifacts

Workspace Manager
  -> repo checkout selection
  -> branch/worktree isolation
  -> per-project policy

Database
  -> projects
  -> sessions
  -> messages
  -> forks
  -> jobs
  -> approvals
  -> artifacts
```

### Why Discord wins for this use case

Discord is better suited than Telegram when you need durable organization around complex work:

- threads naturally represent concurrent sessions
- channels/categories can group projects cleanly
- slash commands are better for structured operations
- role and channel permissions are more useful for future multi-user setups
- long technical output is easier to manage in threads than in a mobile-first chat stream

Telegram is still excellent for lightweight control, but it starts to feel cramped when you need a session tree, multiple repos, and team-visible history.

## Core backend concepts

### Project

A project is a logical coding workspace, usually one repository.

Suggested fields:

- `project_id`
- `name`
- `repo_url`
- `local_path`
- `default_branch`
- `allowed_users`
- `policy_profile`
- `created_at`

### Session

A session is a persistent Codex conversation attached to a project.

Suggested fields:

- `session_id`
- `project_id`
- `parent_session_id` nullable
- `root_session_id`
- `codex_thread_id`
- `discord_channel_id`
- `discord_thread_id`
- `title`
- `status`
- `cwd`
- `git_branch`
- `created_by`
- `created_at`
- `updated_at`

### Turn

A turn is one user request plus the resulting agent work.

Suggested fields:

- `turn_id`
- `session_id`
- `discord_message_id`
- `requested_by`
- `request_text`
- `status`
- `started_at`
- `completed_at`

### Fork

A fork is a new session created from an existing session at a chosen point in history.

Suggested fields:

- `fork_id`
- `source_session_id`
- `source_turn_id` nullable
- `new_session_id`
- `fork_reason`
- `created_by`
- `created_at`

### Artifact

Artifacts are outputs worth preserving outside the chat transcript.

Examples:

- diff summary
- patch file
- log file
- test result
- plan summary

## How Discord should map to the backend

Recommended mapping:

- Discord category = project group or team area
- Discord channel = one project
- Discord thread = one persistent session
- Discord message = one turn or one streamed event block

This gives you a clean mental model:

- project browsing happens at the channel level
- session browsing happens at the thread level
- forking creates a new thread linked back to the parent session

### Important rule

Never rely on Discord thread history alone as your conversation memory.

Persist the full conversation, session metadata, approvals, artifacts, and fork relationships in your own database. Discord should be treated as a synchronized UI layer, not the system of record.

## Fork behavior

Forking should be a first-class workflow.

### What a fork means

Forking a session creates:

- a new backend session
- a new Discord thread
- a new Codex thread or resumed context branch
- optionally a new git branch or worktree

### When users should fork

Examples:

- try a different fix strategy
- explore an experimental refactor
- branch off from a prior checkpoint
- hand work to another collaborator without polluting the original thread

### Recommended fork modes

#### 1. Conversation-only fork

Copies the session history into a new session but keeps the same underlying repository checkout strategy.

Use when:

- you want a different line of reasoning
- you are not changing files yet

#### 2. Branch fork

Creates a new session plus a new git branch in the same repo checkout.

Use when:

- you want to test an alternate implementation
- repository size makes separate worktrees unnecessary

#### 3. Worktree fork

Creates a new session plus a separate git worktree or isolated checkout.

Use when:

- you want strong isolation
- multiple active sessions may write files in parallel
- long-lived branches should not interfere with each other

For a serious multi-session system, worktree fork is the safest default for write-enabled sessions.

## Multiple project support

A good Discord-first system should support many projects from day one.

### Recommended project model

- each project has a registered local path
- each project has a dedicated Discord channel
- sessions can only attach to one project at a time
- bot commands should always resolve or display the active project

### Good defaults

- one project channel per repository
- one active session thread per task
- separate permission policy per project
- optional default branch and default test command per project

### Avoid

- a single global channel for all repositories
- hidden project switching inside a thread without visible state
- mixing two repositories inside the same session unless explicitly designed

## Discord command spec

Recommended slash commands:

- `/project add <repo_url> <name>`
- `/project list`
- `/project use <project>`
- `/session new <project> <task>`
- `/session list [project]`
- `/session resume <session_id>`
- `/session fork <session_id> [turn_id] [mode]`
- `/session close <session_id>`
- `/run <instruction>`
- `/status [session_id]`
- `/diff [session_id]`
- `/artifacts [session_id]`
- `/approve <request_id>`
- `/deny <request_id>`
- `/cancel <session_id>`

### Best UX pattern

Use slash commands for state-changing operations and plain thread replies for normal follow-up instructions.

Example:

1. `/session new payments-api investigate flaky test`
2. Bot creates a thread named `payments-api | flaky test`
3. User keeps replying in that thread for follow-up turns
4. `/session fork sess_123 mode:worktree`
5. Bot creates a sibling thread with a visible parent link

## Session lifecycle

### New session

1. user chooses a project
2. bot creates backend session
3. bot creates Discord thread
4. worker starts a new Codex thread
5. session metadata is stored

### Resume session

1. user opens an existing session thread or runs `/session resume`
2. backend loads stored session state
3. worker resumes the mapped Codex thread

### Fork session

1. user runs `/session fork`
2. backend creates new session with parent link
3. workspace manager creates branch or worktree if requested
4. bot creates new Discord thread
5. worker starts the forked context

### Close session

1. mark the session closed in the database
2. archive or rename the Discord thread
3. keep all artifacts and transcript searchable

## Storage recommendation

For an MVP:

- PostgreSQL if you want multi-user durability from the start
- SQLite only if this remains a single-user local prototype

Because you want persistent history, forks, and multiple projects, PostgreSQL is the better long-term fit even if SQLite would work short-term.

Suggested tables:

- `projects`
- `sessions`
- `session_forks`
- `turns`
- `messages`
- `approvals`
- `artifacts`
- `workspace_bindings`

## Workspace isolation recommendation

If the bot will ever write code, do not let multiple active sessions share the same mutable checkout.

Safer options:

- read-only sessions can share a checkout
- write-enabled sessions should get a branch or worktree
- forked write sessions should default to separate worktrees

This becomes more important as soon as you support:

- multiple sessions in parallel
- multiple users
- background test runs
- patch generation

## Suggested MVP for your stated goal

If you want the strongest foundation, the MVP should be:

- Discord bot frontend
- one channel per project
- one thread per session
- backend session database
- explicit `/session fork`
- project registration and switching
- read-only and approval-gated write modes
- optional git worktree isolation for forks

That gives you a system that starts simple but already matches the long-term shape you want.

## Suggested MVP

Build a narrow command set first.

Commands:

- `/status`
- `/run <task>`
- `/diff <job_id>`
- `/approve <job_id>`
- `/cancel <job_id>`

Job types:

- summarize a repository
- run tests
- explain a failing build
- propose a code change
- apply a safe patch only after approval

Avoid in v1:

- arbitrary shell commands
- direct secret access from chat
- automatic pushes to main
- unrestricted file writes outside approved workspaces

## Proposed message flow

### Example: run a safe analysis task

1. User sends: `/run analyze why tests are failing`
2. Bot replies: `Job 124 started`
3. Worker posts:
   - `Scanning repository`
   - `Running test suite`
   - `Summarizing failures`
4. Bot returns:
   - short diagnosis
   - changed files if any
   - `Approve patch` button if a patch is ready

### Example: gated code change

1. User sends: `/run fix lint errors`
2. Worker prepares a patch
3. Bot posts summary and diff
4. User clicks `Approve`
5. Worker applies patch and optionally runs verification

This approval gate is important. Chat should request intent; the worker should decide what is allowed to execute.

## Key technical decisions

### 1. Where the worker runs

Best choice:

- on the same machine as the code and local tools

Possible alternatives:

- dedicated server
- container per job
- ephemeral cloud runner

For early development, local is simplest.

### 2. How tasks are executed

Safer approach:

- define internal task types and prompts
- route chat commands into those task types

Riskier approach:

- send raw chat text directly into a powerful coding agent

The safer approach gives better auditability and control.

### 3. Session state

You need a small store for:

- job id
- user id
- chat id
- target repo
- status
- logs
- diff summary
- approval state

SQLite is enough for an MVP.

### 4. Streaming

Streaming improves trust.

Good chat updates:

- `Queued`
- `Running tests`
- `Drafting patch`
- `Waiting for approval`
- `Completed`
- `Failed`

### 5. Security

Minimum required protections:

- allowlist users
- store bot tokens in environment variables
- never echo secrets into chat
- sandbox workspace access
- add a denylist for dangerous commands
- require approval before write actions
- log who requested what and when

## Biggest risks

### Prompt injection through repository content

If the worker reads a repo or pasted text, it may encounter instructions that try to override your policy.

Mitigation:

- keep a strong system policy in the worker
- treat repository text as untrusted input
- require approvals before mutations

### Secret leakage

Logs, environment variables, stack traces, and config files can leak secrets into chat.

Mitigation:

- redact known patterns
- avoid printing raw env
- attach filtered summaries instead of full logs by default

### Overpowered chat commands

Users may type things like "delete node_modules and force push".

Mitigation:

- do not map chat text directly to shell
- translate chat text into bounded operations
- require explicit approval for risky actions

### Long-running or stuck tasks

Agentic jobs can hang.

Mitigation:

- use timeouts
- heartbeat updates
- cancel support
- resumable jobs where possible

## Recommended stack for a first build

### If you choose Discord

- Discord bot framework
- local API service or worker daemon
- SQLite for jobs
- Codex worker wrapper

### If you choose Telegram

- Telegram bot framework
- local API service or worker daemon
- SQLite for jobs
- Codex worker wrapper

### Language choice

Good options:

- TypeScript: easiest ecosystem for both chat bots and service glue
- Python: very fast for bot prototypes and job runners

If your main goal is shipping quickly, TypeScript or Python are both fine. Choose whichever you are more likely to maintain.

Based on the current public examples, TypeScript appears especially common for Discord and multi-platform bot layers, while Python is also common for Telegram-first implementations.

## A practical roadmap

### Phase 1

- single-user bot
- local machine only
- allowlist access
- read-only tasks
- status updates

### Phase 2

- approval-gated patch generation
- diff previews
- retry and cancel support
- per-repo policy

### Phase 3

- multi-user support
- multiple repositories
- role-based permissions
- containerized workers
- audit dashboard

## Final recommendation

If your goal is to control Codex from your phone or chat with the least friction:

- build a Telegram bot first
- use a local worker and SQLite job queue
- support only a small set of safe task types
- require approval before any file-changing action

If your goal is team collaboration around coding tasks:

- build a Discord bot first
- use slash commands plus thread-based job updates
- keep the same worker architecture underneath

In both cases, do not start with "remote shell over chat". Start with a job-based control plane that sends bounded tasks to a local Codex worker.

If you want the design to stay close to OpenAI's likely long-term integration shape, prefer:

- chat bot as UI
- adapter layer per platform
- structured thread/session store
- approval-capable Codex runtime client
- event streaming back into chat

## What to build next

The next useful artifact would be one of these:

1. a minimal system design with folders and service boundaries
2. a Telegram MVP scaffold
3. a Discord MVP scaffold
4. a security policy for allowed commands and approval gates
