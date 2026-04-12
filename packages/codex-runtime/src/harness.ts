import process from "node:process";

import type {
  AgentMessageDeltaNotification,
  AgentMessageDeltaServerNotification,
  CommandExecutionOutputDeltaServerNotification,
  FileChangeOutputDeltaServerNotification,
  ServerNotification,
  ServerRequest,
  ThreadStartedServerNotification,
  ThreadStatus,
  ThreadStatusChangedServerNotification,
  ThreadStartParams,
  TurnCompletedServerNotification,
  TurnDiffUpdatedServerNotification,
  TurnPlanUpdatedServerNotification,
  TurnStartedServerNotification,
  TurnStartParams,
  UserInput,
} from "./generated.js";
import { CodexAppServerClient, type ApprovalMode } from "./app-server-client.js";

type HarnessOptions = {
  cwd: string;
  prompt: string;
  sessionName: string;
  approvalMode: ApprovalMode;
  timeoutMs: number;
  rawNotifications: boolean;
};

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const client = new CodexAppServerClient({
    cwd: options.cwd,
    approvalMode: options.approvalMode,
  });

  const messageBuffer: string[] = [];
  let latestDiff = "";

  client.on("stderr", (chunk) => {
    process.stderr.write(`[codex stderr] ${chunk}`);
  });

  client.on("serverRequest", (request) => {
    printServerRequest(request, options.approvalMode);
  });

  client.on("notification", (notification) => {
    if (options.rawNotifications) {
      process.stdout.write(`[notification] ${notification.method}\n`);
    }

    handleNotification(notification, messageBuffer, (diff) => {
      latestDiff = diff;
    });
  });

  await client.start();
  const initialize = await client.initialize();
  process.stdout.write(
    `Initialized Codex App Server (${initialize.userAgent}) on ${initialize.platformOs}\n`,
  );

  const threadParams: ThreadStartParams = {
    cwd: options.cwd,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
    config: {
      sandbox_workspace_write: {
        writable_roots: [options.cwd],
        network_access: false,
        exclude_tmpdir_env_var: false,
        exclude_slash_tmp: false,
      },
      sandbox_mode: "workspace-write",
    },
    serviceName: "codex-bridge-harness",
    developerInstructions:
      "You are being exercised by a local harness for a future Discord integration. Keep progress updates short, avoid unnecessary file changes, and end with a concise final answer.",
    experimentalRawEvents: false,
    persistExtendedHistory: true,
  };

  const threadStart = await client.startThread(threadParams);
  await client.setThreadName({
    threadId: threadStart.thread.id,
    name: options.sessionName,
  });

  process.stdout.write(
    `Started thread ${threadStart.thread.id} at ${threadStart.cwd}\n`,
  );

  const input: UserInput[] = [
    {
      type: "text",
      text: options.prompt,
      text_elements: [],
    },
  ];

  const turnParams: TurnStartParams = {
    threadId: threadStart.thread.id,
    input,
  };

  const turnStart = await client.startTurn(turnParams);
  process.stdout.write(`Started turn ${turnStart.turn.id}\n`);

  const turnCompleted = await client.waitForTurnCompletion(
    threadStart.thread.id,
    turnStart.turn.id,
    options.timeoutMs,
  );

  process.stdout.write(`Turn completed with status: ${turnCompleted.turn.status}\n`);
  if (messageBuffer.length > 0) {
    process.stdout.write("\nAssistant output:\n");
    process.stdout.write(`${messageBuffer.join("")}\n`);
  }

  if (latestDiff) {
    process.stdout.write("\nLatest diff summary:\n");
    process.stdout.write(`${latestDiff}\n`);
  }

  if (turnCompleted.turn.error) {
    process.stderr.write(
      `Turn failed: ${turnCompleted.turn.error.message ?? "unknown error"}\n`,
    );
    process.exitCode = 1;
  }

  await client.stop();
}

function parseArgs(argv: string[]): HarnessOptions {
  const defaults: HarnessOptions = {
    cwd: process.cwd(),
    prompt: "Summarize the current workspace in two short paragraphs and then stop.",
    sessionName: "CodexBridge Harness",
    approvalMode: "deny",
    timeoutMs: 120000,
    rawNotifications: false,
  };

  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (!current.startsWith("--")) {
      continue;
    }

    const key = current.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args.set(key, "true");
      continue;
    }

    args.set(key, next);
    index += 1;
  }

  const approval = args.get("approval");
  const approvalMode: ApprovalMode =
    approval === "approve-once" || approval === "approve-session" || approval === "deny"
      ? approval
      : defaults.approvalMode;

  return {
    cwd: args.get("cwd") ?? defaults.cwd,
    prompt: args.get("prompt") ?? process.env.CODEX_PROMPT ?? defaults.prompt,
    sessionName: args.get("name") ?? defaults.sessionName,
    approvalMode,
    timeoutMs: Number(args.get("timeout-ms") ?? defaults.timeoutMs),
    rawNotifications: args.get("raw-notifications") === "true",
  };
}

function printServerRequest(request: ServerRequest, approvalMode: ApprovalMode): void {
  const suffix = approvalMode === "deny" ? "denied by default" : `auto-resolved as ${approvalMode}`;
  process.stdout.write(`[approval] ${request.method} (${suffix})\n`);
}

function handleNotification(
  notification: ServerNotification,
  messageBuffer: string[],
  setLatestDiff: (diff: string) => void,
): void {
  switch (notification.method) {
    case "thread/started": {
      const typed = notification as ThreadStartedServerNotification;
      process.stdout.write(`[thread] ${typed.params.thread.id} started\n`);
      break;
    }
    case "thread/status/changed": {
      const typed = notification as ThreadStatusChangedServerNotification;
      process.stdout.write(
        `[thread] ${typed.params.threadId} -> ${formatThreadStatus(typed.params.status)}\n`,
      );
      break;
    }
    case "turn/started": {
      const typed = notification as TurnStartedServerNotification;
      process.stdout.write(`[turn] ${typed.params.turn.id} started\n`);
      break;
    }
    case "turn/completed": {
      const typed = notification as TurnCompletedServerNotification;
      process.stdout.write(`[turn] ${typed.params.turn.id} completed\n`);
      break;
    }
    case "turn/diff/updated": {
      const typed = notification as TurnDiffUpdatedServerNotification;
      setLatestDiff(typed.params.diff);
      process.stdout.write("[turn] diff updated\n");
      break;
    }
    case "turn/plan/updated": {
      const _typed = notification as TurnPlanUpdatedServerNotification;
      process.stdout.write("[turn] plan updated\n");
      break;
    }
    case "item/agentMessage/delta": {
      const typed = notification as AgentMessageDeltaServerNotification;
      appendAgentMessage(typed.params, messageBuffer);
      process.stdout.write(typed.params.delta);
      break;
    }
    case "item/commandExecution/outputDelta": {
      const typed = notification as CommandExecutionOutputDeltaServerNotification;
      process.stdout.write(`[command] ${typed.params.delta}`);
      break;
    }
    case "item/fileChange/outputDelta": {
      const typed = notification as FileChangeOutputDeltaServerNotification;
      process.stdout.write(`[file-change] ${typed.params.delta}`);
      break;
    }
    default:
      break;
  }
}

function appendAgentMessage(
  notification: AgentMessageDeltaNotification,
  messageBuffer: string[],
): void {
  messageBuffer.push(notification.delta);
}

function formatThreadStatus(status: ThreadStatus): string {
  if (status.type !== "active") {
    return status.type;
  }

  return status.activeFlags.length > 0
    ? `${status.type}(${status.activeFlags.join(",")})`
    : status.type;
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
