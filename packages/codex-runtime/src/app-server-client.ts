import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

import type {
  AgentMessageDeltaNotification,
  ApplyPatchApprovalResponse,
  ClientNotification,
  CommandExecutionRequestApprovalResponse,
  DynamicToolCallResponse,
  ExecCommandApprovalResponse,
  FileChangeRequestApprovalResponse,
  InitializeParams,
  InitializeResponse,
  McpServerElicitationRequestResponse,
  PermissionsRequestApprovalResponse,
  RequestId,
  ServerNotification,
  ServerRequest,
  ThreadForkParams,
  ThreadForkResponse,
  ThreadResumeParams,
  ThreadResumeResponse,
  ThreadSetNameParams,
  ThreadSetNameResponse,
  ThreadStartParams,
  ThreadStartResponse,
  TurnCompletedNotification,
  AgentMessageDeltaServerNotification,
  TurnCompletedServerNotification,
  TurnInterruptParams,
  TurnInterruptResponse,
  TurnStartParams,
  TurnStartResponse,
  ToolRequestUserInputResponse,
} from "./generated.js";
import {
  isJsonRpcErrorResponse,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcSuccessResponse,
  type JsonRpcErrorResponse,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcSuccessResponse,
} from "./jsonrpc.js";

export type ApprovalMode = "deny" | "approve-once" | "approve-session";

export type CodexAppServerClientOptions = {
  codexCommand?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  approvalMode?: ApprovalMode;
};

export type ApprovalResponsePayload =
  | ApplyPatchApprovalResponse
  | ExecCommandApprovalResponse
  | CommandExecutionRequestApprovalResponse
  | FileChangeRequestApprovalResponse
  | PermissionsRequestApprovalResponse
  | ToolRequestUserInputResponse
  | McpServerElicitationRequestResponse
  | DynamicToolCallResponse
  | Record<string, never>;

export type ServerRequestEnvelope = ServerRequest;

type PendingRequest = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type ClientEvents = {
  notification: [ServerNotification];
  serverRequest: [ServerRequest];
  stderr: [string];
  exit: [number | null, NodeJS.Signals | null];
  agentMessageDelta: [AgentMessageDeltaNotification];
  turnCompleted: [TurnCompletedNotification];
};

export class CodexAppServerClient extends EventEmitter<ClientEvents> {
  private process: ChildProcessWithoutNullStreams | null = null;
  private stdoutReader: Interface | null = null;
  private readonly pendingRequests = new Map<RequestId, PendingRequest>();
  private readonly pendingServerRequests = new Set<RequestId>();
  private nextId = 0;

  constructor(private readonly options: CodexAppServerClientOptions = {}) {
    super();
  }

  async start(): Promise<void> {
    if (isChildProcessUsable(this.process)) {
      return;
    }

    if (this.process) {
      this.cleanup(new Error("Discarding stale Codex App Server process state before restart"));
    }

    const command = this.options.codexCommand ?? "codex";
    const child = spawn(command, ["app-server", "--listen", "stdio://"], {
      cwd: this.options.cwd ?? process.cwd(),
      env: {
        ...process.env,
        ...this.options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.process = child;
    this.stdoutReader = createInterface({
      input: child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    this.stdoutReader.on("line", (line) => {
      void this.handleStdoutLine(line).catch((error) => {
        this.cleanup(asError(error, "Codex App Server stdout handling failed"));
      });
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.emit("stderr", chunk);
    });

    child.on("exit", (code, signal) => {
      this.cleanup(new Error(`Codex App Server exited with code=${code} signal=${signal}`));
      this.emit("exit", code, signal);
    });

    child.on("error", (error) => {
      this.cleanup(error);
    });
  }

  async stop(): Promise<void> {
    if (!this.process) {
      return;
    }

    const child = this.process;
    this.closeStdoutReader();
    this.process = null;
    child.kill("SIGTERM");
  }

  async initialize(clientName = "codex-bridge-harness"): Promise<InitializeResponse> {
    const params: InitializeParams = {
      clientInfo: {
        name: clientName,
        title: "CodexBridge Harness",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    };

    const response = await this.request<InitializeParams, InitializeResponse>("initialize", params);
    await this.notify({ method: "initialized" });
    return response;
  }

  startThread(params: ThreadStartParams): Promise<ThreadStartResponse> {
    return this.request<ThreadStartParams, ThreadStartResponse>("thread/start", params);
  }

  resumeThread(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
    return this.request<ThreadResumeParams, ThreadResumeResponse>("thread/resume", params);
  }

  forkThread(params: ThreadForkParams): Promise<ThreadForkResponse> {
    return this.request<ThreadForkParams, ThreadForkResponse>("thread/fork", params);
  }

  setThreadName(params: ThreadSetNameParams): Promise<ThreadSetNameResponse> {
    return this.request<ThreadSetNameParams, ThreadSetNameResponse>("thread/name/set", params);
  }

  startTurn(params: TurnStartParams): Promise<TurnStartResponse> {
    return this.request<TurnStartParams, TurnStartResponse>("turn/start", params);
  }

  interruptTurn(params: TurnInterruptParams): Promise<TurnInterruptResponse> {
    return this.request<TurnInterruptParams, TurnInterruptResponse>("turn/interrupt", params);
  }

  async waitForTurnCompletion(
    threadId: string,
    turnId: string,
    timeoutMs: number,
  ): Promise<TurnCompletedNotification> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("turnCompleted", onTurnCompleted);
        reject(new Error(`Timed out waiting for turn ${turnId} to complete`));
      }, timeoutMs);

      const onTurnCompleted = (notification: TurnCompletedNotification) => {
        if (notification.threadId !== threadId || notification.turn.id !== turnId) {
          return;
        }

        clearTimeout(timer);
        this.off("turnCompleted", onTurnCompleted);
        resolve(notification);
      };

      this.on("turnCompleted", onTurnCompleted);
    });
  }

  async respondToServerRequest(id: RequestId, result: ApprovalResponsePayload): Promise<void> {
    if (!this.pendingServerRequests.has(id)) {
      throw new Error(`Unknown or already-resolved server request: ${String(id)}`);
    }

    await this.sendMessage({
      id,
      result,
    });
    this.pendingServerRequests.delete(id);
  }

  async rejectServerRequest(id: RequestId, code: number, message: string, data?: unknown): Promise<void> {
    if (!this.pendingServerRequests.has(id)) {
      throw new Error(`Unknown or already-resolved server request: ${String(id)}`);
    }

    await this.sendMessage({
      id,
      error: {
        code,
        message,
        data,
      },
    });
    this.pendingServerRequests.delete(id);
  }

  private async request<TParams, TResult>(method: string, params: TParams): Promise<TResult> {
    const message: JsonRpcRequest = {
      id: this.makeRequestId(),
      method,
      params,
    };

    return new Promise<TResult>((resolve, reject) => {
      this.pendingRequests.set(message.id, {
        method,
        resolve: (value) => resolve(value as TResult),
        reject,
      });

      this.sendMessage(message).catch((error) => {
        this.pendingRequests.delete(message.id);
        reject(error);
      });
    });
  }

  private async notify(notification: ClientNotification): Promise<void> {
    await this.sendMessage(notification as JsonRpcNotification);
  }

  private async sendMessage(
    message: JsonRpcRequest | JsonRpcNotification | JsonRpcSuccessResponse | JsonRpcErrorResponse,
  ): Promise<void> {
    const child = this.assertRunning();
    const payload = JSON.stringify(message);

    await new Promise<void>((resolve, reject) => {
      child.stdin.write(`${payload}\n`, "utf8", (error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }

  private async handleStdoutLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch (error) {
      throw new Error(`Failed to parse App Server message: ${String(error)}\n${trimmed}`);
    }

    if (isJsonRpcSuccessResponse(message)) {
      this.resolvePendingRequest(message);
      return;
    }

    if (isJsonRpcErrorResponse(message)) {
      this.rejectPendingRequest(message);
      return;
    }

    if (isJsonRpcRequest(message)) {
      await this.handleServerRequest(message);
      return;
    }

    if (isJsonRpcNotification(message)) {
      const notification = message as unknown as ServerNotification;
      this.emit("notification", notification);
      this.emitTypedNotifications(notification);
    }
  }

  private emitTypedNotifications(notification: ServerNotification): void {
    switch (notification.method) {
      case "item/agentMessage/delta": {
        const typed = notification as AgentMessageDeltaServerNotification;
        this.emit("agentMessageDelta", typed.params);
        break;
      }
      case "turn/completed": {
        const typed = notification as TurnCompletedServerNotification;
        this.emit("turnCompleted", typed.params);
        break;
      }
      default:
        break;
    }
  }

  private async handleServerRequest(message: JsonRpcRequest): Promise<void> {
    const request = message as unknown as ServerRequest;
    this.pendingServerRequests.add(request.id);
    this.emit("serverRequest", request);

    if (request.method === "account/chatgptAuthTokens/refresh") {
      await this.rejectServerRequest(
        request.id,
        -32601,
        "CodexBridge does not support ChatGPT auth token refresh requests",
      );
      return;
    }

    if (this.options.approvalMode !== undefined || this.shouldAutoResolveRequest(request)) {
      const result = this.defaultServerRequestResult(request);
      await this.respondToServerRequest(request.id, result);
    }
  }

  private shouldAutoResolveRequest(request: ServerRequest): boolean {
    switch (request.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "execCommandApproval":
      case "applyPatchApproval":
        return this.options.approvalMode !== undefined;
      default:
        return false;
    }
  }

  private defaultServerRequestResult(request: ServerRequest): ApprovalResponsePayload {
    const approvalMode = this.options.approvalMode ?? "deny";

    switch (request.method) {
      case "item/commandExecution/requestApproval":
        return {
          decision: approvalMode === "approve-session" ? "acceptForSession" : approvalMode === "approve-once" ? "accept" : "decline",
        };
      case "item/fileChange/requestApproval":
        return {
          decision: approvalMode === "approve-session" ? "acceptForSession" : approvalMode === "approve-once" ? "accept" : "decline",
        };
      case "execCommandApproval":
        return {
          decision: approvalMode === "approve-session" ? "approved_for_session" : approvalMode === "approve-once" ? "approved" : "denied",
        };
      case "applyPatchApproval":
        return {
          decision: approvalMode === "approve-session" ? "approved_for_session" : approvalMode === "approve-once" ? "approved" : "denied",
        };
      case "item/permissions/requestApproval":
        return {
          permissions: {},
          scope: "turn",
        };
      case "item/tool/requestUserInput":
        return {
          answers: {},
        };
      case "mcpServer/elicitation/request":
        return {
          action: "decline",
          content: null,
          _meta: null,
        };
      case "item/tool/call":
        return {
          contentItems: [],
          success: false,
        };
      case "account/chatgptAuthTokens/refresh":
        return {};
      default:
        return {};
    }
  }

  private resolvePendingRequest(message: JsonRpcSuccessResponse): void {
    const pending = this.pendingRequests.get(message.id);
    if (!pending) {
      return;
    }

    this.pendingRequests.delete(message.id);
    pending.resolve(message.result);
  }

  private rejectPendingRequest(message: JsonRpcErrorResponse): void {
    const pending = this.pendingRequests.get(message.id);
    if (!pending) {
      return;
    }

    this.pendingRequests.delete(message.id);
    pending.reject(
      new Error(`App Server request ${pending.method} failed: ${message.error.message}`),
    );
  }

  private assertRunning(): ChildProcessWithoutNullStreams {
    if (!isChildProcessUsable(this.process)) {
      if (this.process) {
        this.cleanup(new Error("Codex App Server process is no longer running"));
      }
      throw new Error("Codex App Server is not running");
    }

    return this.process;
  }

  private makeRequestId(): RequestId {
    this.nextId += 1;
    return `${Date.now()}-${this.nextId}-${randomUUID()}`;
  }

  private cleanup(error: Error): void {
    this.closeStdoutReader();
    this.process = null;

    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();
    this.pendingServerRequests.clear();
  }

  private closeStdoutReader(): void {
    this.stdoutReader?.removeAllListeners();
    this.stdoutReader?.close();
    this.stdoutReader = null;
  }
}

function isChildProcessUsable(
  child: ChildProcessWithoutNullStreams | null,
): child is ChildProcessWithoutNullStreams {
  return Boolean(
    child &&
      child.exitCode === null &&
      child.signalCode === null &&
      !child.stdin.destroyed &&
      !child.stdout.destroyed,
  );
}

function asError(error: unknown, fallbackMessage: string): Error {
  return error instanceof Error ? error : new Error(`${fallbackMessage}: ${String(error)}`);
}
