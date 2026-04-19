export type RequestId = string | number;

export type ClientNotification = {
  method: "initialized";
};

export type InitializeParams = {
  clientInfo: {
    name: string;
    title: string | null;
    version: string;
  };
  capabilities: {
    experimentalApi: boolean;
    optOutNotificationMethods?: string[] | null;
  } | null;
};

export type InitializeResponse = {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
};

export type UserInput =
  | {
      type: "text";
      text: string;
      text_elements: unknown[];
    }
  | {
      type: "image";
      url: string;
    }
  | {
      type: "localImage";
      path: string;
    }
  | {
      type: "skill";
      name: string;
      path: string;
    }
  | {
      type: "mention";
      name: string;
      path: string;
    };

export type Thread = {
  id: string;
  forkedFromId: string | null;
  preview: string;
  ephemeral: boolean;
  modelProvider: string;
  createdAt: number;
  updatedAt: number;
  status: ThreadStatus;
  path: string | null;
  cwd: string;
  cliVersion: string;
  source: string;
  agentNickname: string | null;
  agentRole: string | null;
  gitInfo: unknown;
  name: string | null;
  turns: Turn[];
};

export type ThreadStatus =
  | { type: "notLoaded" }
  | { type: "idle" }
  | { type: "systemError" }
  | { type: "active"; activeFlags: string[] };

export type TurnError = {
  message: string;
  codexErrorInfo: unknown;
  additionalDetails: string | null;
};

export type Turn = {
  id: string;
  items: unknown[];
  status: string;
  error: TurnError | null;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
};

export type ThreadStartParams = {
  model?: string | null;
  modelProvider?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never" | Record<string, unknown> | null;
  approvalsReviewer?: "user" | "guardian_subagent" | null;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null;
  config?: Record<string, unknown> | null;
  serviceName?: string | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  personality?: string | null;
  ephemeral?: boolean | null;
  experimentalRawEvents: boolean;
  persistExtendedHistory: boolean;
};

export type ThreadStartResponse = {
  thread: Thread;
  model: string;
  modelProvider: string;
  serviceTier: string | null;
  cwd: string;
  approvalPolicy: ThreadStartParams["approvalPolicy"];
  approvalsReviewer: NonNullable<ThreadStartParams["approvalsReviewer"]>;
  sandbox: unknown;
  reasoningEffort: string | null;
};

export type ThreadSetNameParams = {
  threadId: string;
  name: string;
};

export type ThreadSetNameResponse = Record<string, never>;

export type ThreadResumeParams = {
  threadId: string;
  model?: string | null;
  modelProvider?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  approvalPolicy?: ThreadStartParams["approvalPolicy"];
  approvalsReviewer?: ThreadStartParams["approvalsReviewer"];
  sandbox?: ThreadStartParams["sandbox"];
  config?: Record<string, unknown> | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  ephemeral?: boolean | null;
  persistExtendedHistory: boolean;
};

export type ThreadResumeResponse = ThreadStartResponse;

export type ThreadForkParams = {
  threadId: string;
  path?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  approvalPolicy?: ThreadStartParams["approvalPolicy"];
  approvalsReviewer?: ThreadStartParams["approvalsReviewer"];
  sandbox?: ThreadStartParams["sandbox"];
  config?: Record<string, unknown> | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  ephemeral?: boolean;
  persistExtendedHistory: boolean;
};

export type ThreadForkResponse = ThreadStartResponse;

export type TurnStartParams = {
  threadId: string;
  input: UserInput[];
  cwd?: string | null;
  approvalPolicy?: ThreadStartParams["approvalPolicy"];
  approvalsReviewer?: ThreadStartParams["approvalsReviewer"];
  sandboxPolicy?: unknown;
  model?: string | null;
  serviceTier?: string | null;
  effort?: string | null;
  summary?: unknown;
  personality?: string | null;
  outputSchema?: unknown;
  collaborationMode?: unknown;
};

export type TurnStartResponse = {
  turn: Turn;
};

export type TurnInterruptParams = {
  threadId: string;
  turnId: string;
};

export type TurnInterruptResponse = Record<string, never>;

export type TurnStartedNotification = {
  threadId: string;
  turn: Turn;
};

export type TurnCompletedNotification = {
  threadId: string;
  turn: Turn;
};

export type AgentMessageDeltaNotification = {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
};

export type ThreadStartedServerNotification = {
  method: "thread/started";
  params: {
    thread: Thread;
  };
};

export type ThreadStatusChangedServerNotification = {
  method: "thread/status/changed";
  params: {
    threadId: string;
    status: ThreadStatus;
  };
};

export type TurnStartedServerNotification = {
  method: "turn/started";
  params: TurnStartedNotification;
};

export type TurnCompletedServerNotification = {
  method: "turn/completed";
  params: TurnCompletedNotification;
};

export type TurnDiffUpdatedServerNotification = {
  method: "turn/diff/updated";
  params: {
    threadId: string;
    turnId: string;
    diff: string;
  };
};

export type TurnPlanUpdatedServerNotification = {
  method: "turn/plan/updated";
  params: {
    threadId: string;
    turnId: string;
    explanation: string | null;
    plan: Array<{
      step: string;
      status: string;
    }>;
  };
};

export type AgentMessageDeltaServerNotification = {
  method: "item/agentMessage/delta";
  params: AgentMessageDeltaNotification;
};

export type CommandExecutionOutputDeltaServerNotification = {
  method: "item/commandExecution/outputDelta";
  params: {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
  };
};

export type FileChangeOutputDeltaServerNotification = {
  method: "item/fileChange/outputDelta";
  params: {
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
  };
};

export type ServerNotification =
  | ThreadStartedServerNotification
  | ThreadStatusChangedServerNotification
  | TurnStartedServerNotification
  | TurnCompletedServerNotification
  | TurnDiffUpdatedServerNotification
  | TurnPlanUpdatedServerNotification
  | AgentMessageDeltaServerNotification
  | CommandExecutionOutputDeltaServerNotification
  | FileChangeOutputDeltaServerNotification
  | {
      method: string;
      params: unknown;
    };

export type CommandExecutionRequestApprovalResponse = {
  decision:
    | "accept"
    | "acceptForSession"
    | "decline"
    | "cancel"
    | Record<string, unknown>;
};

export type FileChangeRequestApprovalResponse = {
  decision: "accept" | "acceptForSession" | "decline" | "cancel";
};

export type ExecCommandApprovalResponse = {
  decision:
    | "approved"
    | "approved_for_session"
    | "denied"
    | "abort"
    | Record<string, unknown>;
};

export type ApplyPatchApprovalResponse = ExecCommandApprovalResponse;

export type PermissionsRequestApprovalResponse = {
  permissions: Record<string, unknown>;
  scope: "turn" | "session";
};

export type ToolRequestUserInputResponse = {
  answers: Record<string, { answers: string[] }>;
};

export type McpServerElicitationRequestResponse = {
  action: "accept" | "decline" | "cancel";
  content: Record<string, unknown> | null;
  _meta: Record<string, unknown> | null;
};

export type DynamicToolCallResponse = {
  contentItems: unknown[];
  success: boolean;
};

export type ServerRequest =
  | {
      method: "item/commandExecution/requestApproval";
      id: RequestId;
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        approvalId?: string | null;
        reason?: string | null;
        command?: string | null;
        cwd?: string | null;
      };
    }
  | {
      method: "item/fileChange/requestApproval";
      id: RequestId;
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        reason?: string | null;
        grantRoot?: string | null;
      };
    }
  | {
      method: "execCommandApproval";
      id: RequestId;
      params: {
        conversationId: string;
        callId: string;
        approvalId: string | null;
        command: string[];
        cwd: string;
        reason: string | null;
      };
    }
  | {
      method: "applyPatchApproval";
      id: RequestId;
      params: {
        conversationId: string;
        callId: string;
        reason: string | null;
        grantRoot: string | null;
        fileChanges: Record<string, unknown>;
      };
    }
  | {
      method: "item/permissions/requestApproval";
      id: RequestId;
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        reason: string | null;
        permissions: Record<string, unknown>;
      };
    }
  | {
      method: "item/tool/requestUserInput";
      id: RequestId;
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        questions: Array<{
          id: string;
          header: string;
          question: string;
          isOther: boolean;
          isSecret: boolean;
          options: Array<{
            label: string;
            description: string;
          }> | null;
        }>;
      };
    }
  | {
      method: "mcpServer/elicitation/request";
      id: RequestId;
      params:
        | {
            threadId: string;
            turnId: string | null;
            serverName: string;
            mode: "form";
            _meta: Record<string, unknown> | null;
            message: string;
            requestedSchema: Record<string, unknown>;
          }
        | {
            threadId: string;
            turnId: string | null;
            serverName: string;
            mode: "url";
            _meta: Record<string, unknown> | null;
            message: string;
            url: string;
            elicitationId: string;
          };
    }
  | {
      method: "item/tool/call";
      id: RequestId;
      params: {
        threadId: string;
        turnId: string;
        callId: string;
        tool: string;
        arguments: unknown;
      };
    }
  | {
      method: "account/chatgptAuthTokens/refresh";
      id: RequestId;
      params: {
        reason: string;
        previousAccountId?: string | null;
      };
    };
