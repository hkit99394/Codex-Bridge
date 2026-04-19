export type ProjectRecord = {
  id: string;
  name: string;
  rootPath: string;
  createdAt: string;
  updatedAt: string;
};

export type SessionStatus = "starting" | "active" | "waiting_for_approval" | "completed" | "failed" | "cancelled";

export type SessionRecord = {
  id: string;
  projectId: string;
  codexThreadId: string | null;
  creationKey: string | null;
  title: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
};

export type TurnStatus = "queued" | "running" | "waiting_for_approval" | "completed" | "failed" | "cancelled";

export type TurnRecoveryProvenance = "main_state_active_at_restart" | "ledger_only_terminal_unknown";

export type TurnRecord = {
  id: string;
  sessionId: string;
  codexTurnId: string | null;
  idempotencyKey: string | null;
  prompt: string;
  assistantText: string;
  status: TurnStatus;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  syntheticRecoveryFailure?: boolean;
  recoveryProvenance?: TurnRecoveryProvenance | null;
};

export type ApprovalKind =
  | "command_execution"
  | "file_change"
  | "exec_command"
  | "apply_patch"
  | "permissions"
  | "tool_request_user_input"
  | "mcp_elicitation"
  | "tool_call"
  | "auth_refresh";

export type ApprovalStatus = "pending" | "approved" | "approved_for_session" | "denied" | "cancelled";

export type JsonRpcRequestId = string | number;

export type ApprovalRecord = {
  id: string;
  sessionId: string;
  turnId: string | null;
  codexRequestId: JsonRpcRequestId;
  kind: ApprovalKind;
  reason: string | null;
  payload: unknown;
  status: ApprovalStatus;
  createdAt: string;
  resolvedAt: string | null;
};

export type SessionEventRecord = {
  id: string;
  sessionId: string;
  turnId: string | null;
  kind: string;
  payload: unknown;
  createdAt: string;
};

export type ControlPlaneState = {
  projects: ProjectRecord[];
  sessions: SessionRecord[];
  turns: TurnRecord[];
  approvals: ApprovalRecord[];
  events: SessionEventRecord[];
};
