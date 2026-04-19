import type {
  ApprovalRecord,
  ProjectRecord,
  SessionRecord,
  TurnRecord,
} from "@codex-bridge/domain";

export type SessionDetail = {
  session: SessionRecord;
  turns: TurnRecord[];
  approvals: ApprovalRecord[];
};

export type ControlPlaneOperationOutcome = "accepted_new" | "reused_existing";

export type CreateSessionResult = {
  session: SessionRecord;
  turn: TurnRecord;
  accepted: boolean;
  reused: boolean;
  durable: boolean;
  outcome: ControlPlaneOperationOutcome;
};

export type AppendTurnResult = {
  turn: TurnRecord;
  accepted: boolean;
  reused: boolean;
  durable: boolean;
  outcome: ControlPlaneOperationOutcome;
};

export const CREATE_SESSION_OUTCOME_UNKNOWN_CODE = "create_session_outcome_unknown";

export class ControlPlaneClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

type ErrorPayload = {
  error?: string;
  code?: string;
};

export class ControlPlaneClient {
  constructor(private readonly baseUrl: string) {}

  async health(): Promise<{ ok: boolean }> {
    return this.request("health");
  }

  async listProjects(): Promise<ProjectRecord[]> {
    return this.request("projects");
  }

  async createSession(input: {
    projectId: string;
    title?: string;
    prompt: string;
    idempotencyKey?: string;
  }): Promise<CreateSessionResult> {
    try {
      const payload = await this.request<unknown>("sessions", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return parseCreateSessionResult(payload);
    } catch (error) {
      if (
        error instanceof ControlPlaneClientError &&
        !shouldTreatCreateSessionOutcomeAsUnknown(error)
      ) {
        throw error;
      }

      throw createSessionOutcomeUnknownError();
    }
  }

  async getSession(sessionId: string): Promise<SessionDetail> {
    return this.request(`sessions/${sessionId}`);
  }

  async appendTurn(
    sessionId: string,
    prompt: string,
    idempotencyKey?: string,
  ): Promise<AppendTurnResult> {
    const payload = await this.request<unknown>(`sessions/${sessionId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        prompt,
        idempotencyKey,
      }),
    });
    return parseAppendTurnResult(payload);
  }

  async resolveApproval(
    approvalId: string,
    resolution: "approve-once" | "approve-session" | "deny" | "cancel",
  ): Promise<ApprovalRecord> {
    return this.request(`approvals/${approvalId}/resolve`, {
      method: "POST",
      body: JSON.stringify({ resolution }),
    });
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(new URL(path, this.baseUrl), {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
    });

    const text = await response.text();
    const payload = text.length > 0 ? (JSON.parse(text) as unknown) : null;

    if (!response.ok) {
      const errorPayload = parseErrorPayload(payload);
      const message = errorPayload.error ?? `Control-plane request failed with status ${response.status}`;
      throw new ControlPlaneClientError(message, response.status, errorPayload.code);
    }

    return payload as T;
  }
}

function parseErrorPayload(payload: unknown): ErrorPayload {
  if (!payload || typeof payload !== "object") {
    return {};
  }

  const record = payload as Record<string, unknown>;

  return {
    error: typeof record.error === "string" ? record.error : undefined,
    code: typeof record.code === "string" ? record.code : undefined,
  };
}

function shouldTreatCreateSessionOutcomeAsUnknown(error: ControlPlaneClientError): boolean {
  return !error.code;
}

function parseCreateSessionResult(payload: unknown): CreateSessionResult {
  if (!isCreateSessionResult(payload)) {
    throw createSessionOutcomeUnknownError();
  }

  return payload;
}

function isCreateSessionResult(payload: unknown): payload is CreateSessionResult {
  if (!isRecord(payload)) {
    return false;
  }

  return (
    isSessionRecord(payload.session) &&
    isTurnRecord(payload.turn) &&
    typeof payload.accepted === "boolean" &&
    typeof payload.reused === "boolean" &&
    typeof payload.durable === "boolean" &&
    isControlPlaneOperationOutcome(payload.outcome)
  );
}

function parseAppendTurnResult(payload: unknown): AppendTurnResult {
  if (!isAppendTurnResult(payload)) {
    throw new ControlPlaneClientError(
      "CodexBridge returned an unrecognized append-turn response.",
      502,
    );
  }

  return payload;
}

function isAppendTurnResult(payload: unknown): payload is AppendTurnResult {
  if (!isRecord(payload)) {
    return false;
  }

  return (
    isTurnRecord(payload.turn) &&
    typeof payload.accepted === "boolean" &&
    typeof payload.reused === "boolean" &&
    typeof payload.durable === "boolean" &&
    isControlPlaneOperationOutcome(payload.outcome)
  );
}

function isSessionRecord(payload: unknown): payload is SessionRecord {
  if (!isRecord(payload)) {
    return false;
  }

  return (
    typeof payload.id === "string" &&
    typeof payload.projectId === "string" &&
    (typeof payload.codexThreadId === "string" || payload.codexThreadId === null) &&
    (typeof payload.creationKey === "string" || payload.creationKey === null) &&
    typeof payload.title === "string" &&
    typeof payload.status === "string" &&
    typeof payload.createdAt === "string" &&
    typeof payload.updatedAt === "string"
  );
}

function isTurnRecord(payload: unknown): payload is TurnRecord {
  if (!isRecord(payload)) {
    return false;
  }

  return (
    typeof payload.id === "string" &&
    typeof payload.sessionId === "string" &&
    (typeof payload.codexTurnId === "string" || payload.codexTurnId === null) &&
    (typeof payload.idempotencyKey === "string" || payload.idempotencyKey === null) &&
    typeof payload.prompt === "string" &&
    typeof payload.assistantText === "string" &&
    typeof payload.status === "string" &&
    (typeof payload.errorMessage === "string" || payload.errorMessage === null) &&
    typeof payload.createdAt === "string" &&
    (typeof payload.startedAt === "string" || payload.startedAt === null) &&
    (typeof payload.completedAt === "string" || payload.completedAt === null)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

function isControlPlaneOperationOutcome(value: unknown): value is ControlPlaneOperationOutcome {
  return value === "accepted_new" || value === "reused_existing";
}

function createSessionOutcomeUnknownError(): ControlPlaneClientError {
  return new ControlPlaneClientError(
    "CodexBridge could not confirm whether session creation completed. Retry /session-new in this same thread to recover safely.",
    503,
    CREATE_SESSION_OUTCOME_UNKNOWN_CODE,
  );
}
