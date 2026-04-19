import { randomUUID } from "node:crypto";

import type {
  ControlPlaneState,
  ProjectRecord,
  SessionEventRecord,
  SessionRecord,
  SessionStatus,
  TurnRecord,
  TurnStatus,
} from "@codex-bridge/domain";

import type { AcceptanceRecord, AcceptanceTerminalTurnStatus } from "./store.js";

const SERVICE_NAME = "codex-bridge-control-plane";
const DEVELOPER_INSTRUCTIONS =
  "You are running behind CodexBridge. Keep progress concise, summarize diffs before risky changes, and wait for approval requests to resolve before proceeding.";

export function trimTitle(prompt: string): string {
  return prompt.length > 80 ? `${prompt.slice(0, 77)}...` : prompt;
}

export function timestamp(): string {
  return new Date().toISOString();
}

export function buildTextInput(prompt: string) {
  return {
    type: "text" as const,
    text: prompt,
    text_elements: [],
  };
}

export function buildThreadRuntimeOptions(rootPath: string) {
  return {
    cwd: rootPath,
    approvalPolicy: "on-request" as const,
    approvalsReviewer: "user" as const,
    sandbox: "workspace-write" as const,
    config: {
      sandbox_workspace_write: {
        writable_roots: [rootPath],
        network_access: false,
        exclude_tmpdir_env_var: false,
        exclude_slash_tmp: false,
      },
      sandbox_mode: "workspace-write",
    },
    serviceName: SERVICE_NAME,
    developerInstructions: DEVELOPER_INSTRUCTIONS,
    persistExtendedHistory: true,
  };
}

export function appendEventRecord(
  state: ControlPlaneState,
  input: Omit<SessionEventRecord, "id" | "createdAt">,
): void {
  state.events.push({
    id: randomUUID(),
    sessionId: input.sessionId,
    turnId: input.turnId,
    kind: input.kind,
    payload: input.payload,
    createdAt: timestamp(),
  });
}

export function hasPendingSessionApproval(state: ControlPlaneState, sessionId: string): boolean {
  return state.approvals.some((entry) => entry.sessionId === sessionId && entry.status === "pending");
}

export function hasPendingTurnApproval(state: ControlPlaneState, turnId: string): boolean {
  return state.approvals.some((entry) => entry.turnId === turnId && entry.status === "pending");
}

export function isTerminalSessionStatus(status: SessionStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function isTerminalTurnStatus(status: TurnStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function isActiveTurnStatus(status: TurnStatus): boolean {
  return status === "queued" || status === "running" || status === "waiting_for_approval";
}

export function adoptAcceptedTurnSignal(
  turn: TurnRecord,
  codexTurnId: string | null,
  nextStatus: Extract<TurnStatus, "running" | "waiting_for_approval" | "completed" | "failed" | "cancelled">,
): boolean {
  let changed = false;

  if (turn.syntheticRecoveryFailure === true) {
    turn.syntheticRecoveryFailure = false;
    changed = true;
  }

  if (codexTurnId && turn.codexTurnId !== codexTurnId) {
    turn.codexTurnId = codexTurnId;
    changed = true;
  }

  if (turn.startedAt === null) {
    turn.startedAt = timestamp();
    changed = true;
  }

  if (turn.status === "queued") {
    turn.status = nextStatus;
    changed = true;
  }

  if ((nextStatus === "running" || nextStatus === "waiting_for_approval") && turn.errorMessage !== null) {
    turn.errorMessage = null;
    changed = true;
  }

  return changed;
}

export function clearTurnRecoveryProvenanceOnTerminalEvidence(turn: TurnRecord): boolean {
  if (turn.recoveryProvenance === undefined || turn.recoveryProvenance === null) {
    return false;
  }

  turn.recoveryProvenance = null;
  return true;
}

export function ensureProjectFromAcceptance(state: ControlPlaneState, record: AcceptanceRecord): ProjectRecord {
  const projectId = acceptanceProjectId(record);
  let project = state.projects.find((entry) => entry.id === projectId);
  if (project) {
    return project;
  }

  project = {
    id: projectId,
    name: record.projectName || "Recovered project",
    rootPath: record.projectRootPath,
    createdAt: record.projectCreatedAt || record.acceptedAt,
    updatedAt: timestamp(),
  };
  state.projects.push(project);

  appendEventRecord(state, {
    sessionId: record.sessionId,
    turnId: record.turnId,
    kind: "state.reconstructed_from_acceptance_journal",
    payload: {
      recordId: record.id,
      resource: "project",
      projectId: project.id,
    },
  });

  return project;
}

export function ensureSessionFromAcceptance(
  state: ControlPlaneState,
  record: AcceptanceRecord,
  projectId: string,
): SessionRecord {
  let session = state.sessions.find((entry) => entry.id === record.sessionId);
  if (session) {
    if (!session.projectId) {
      session.projectId = projectId;
    }
    return session;
  }

  session = {
    id: record.sessionId,
    projectId,
    codexThreadId: record.codexThreadId,
    creationKey: record.creationKey,
    title: record.sessionTitle || "Recovered session",
    status: "active",
    createdAt: record.sessionCreatedAt || record.acceptedAt,
    updatedAt: timestamp(),
  };
  state.sessions.push(session);

  appendEventRecord(state, {
    sessionId: session.id,
    turnId: record.turnId,
    kind: "state.reconstructed_from_acceptance_journal",
    payload: {
      recordId: record.id,
      resource: "session",
      sessionId: session.id,
    },
  });

  return session;
}

export function ensureTurnFromAcceptance(state: ControlPlaneState, record: AcceptanceRecord): TurnRecord {
  let turn = state.turns.find((entry) => entry.id === record.turnId);
  if (turn) {
    return turn;
  }

  const terminalSnapshot = acceptanceRecordTerminalTurnSnapshot(record);
  turn = {
    id: record.turnId,
    sessionId: record.sessionId,
    codexTurnId: record.codexTurnId,
    idempotencyKey: record.idempotencyKey,
    prompt: record.turnPrompt,
    assistantText: "",
    status: terminalSnapshot?.status ?? "running",
    errorMessage: terminalSnapshot?.errorMessage ?? null,
    createdAt: record.turnCreatedAt || record.acceptedAt,
    startedAt: record.acceptedAt,
    completedAt: terminalSnapshot?.completedAt ?? null,
    syntheticRecoveryFailure: false,
    recoveryProvenance: terminalSnapshot ? null : "ledger_only_terminal_unknown",
  };
  state.turns.push(turn);

  appendEventRecord(state, {
    sessionId: record.sessionId,
    turnId: turn.id,
    kind: "state.reconstructed_from_acceptance_journal",
    payload: {
      recordId: record.id,
      resource: "turn",
      turnId: turn.id,
    },
  });

  return turn;
}

export function acceptanceRecordTerminalTurnSnapshot(record: AcceptanceRecord): {
  status: AcceptanceTerminalTurnStatus;
  completedAt: string;
  errorMessage: string | null;
} | null {
  if (record.finalTurnStatus === null) {
    return null;
  }

  return {
    status: record.finalTurnStatus,
    completedAt: record.finalizedAt ?? record.acceptedAt,
    errorMessage: record.finalErrorMessage,
  };
}

export function hasRealTerminalTurnEvidence(turn: TurnRecord): boolean {
  return (
    isTerminalTurnStatus(turn.status) &&
    turn.syntheticRecoveryFailure !== true &&
    turn.recoveryProvenance !== "ledger_only_terminal_unknown"
  );
}

export function buildTurnOperationKey(sessionId: string, idempotencyKey: string): string {
  return `${sessionId}:${idempotencyKey}`;
}

export function mapRuntimeTurnStatus(status: string): Extract<TurnStatus, "completed" | "failed" | "cancelled"> {
  if (status === "completed") {
    return "completed";
  }

  if (status === "interrupted" || status === "cancelled") {
    return "cancelled";
  }

  return "failed";
}

function acceptanceProjectId(record: AcceptanceRecord): string {
  return record.projectId || `recovered-project:${record.sessionId}`;
}
