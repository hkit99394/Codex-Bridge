import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { ApprovalRecord, ControlPlaneState, ProjectRecord, SessionEventRecord, SessionRecord, TurnRecord } from "@codex-bridge/domain";

export type AcceptanceTerminalTurnStatus = Extract<TurnRecord["status"], "completed" | "failed" | "cancelled">;

export type AcceptanceRecord = {
  id: string;
  kind: "session_start" | "turn_start";
  projectId: string;
  projectName: string;
  projectRootPath: string;
  projectCreatedAt: string;
  sessionId: string;
  sessionTitle: string;
  sessionCreatedAt: string;
  turnId: string;
  turnPrompt: string;
  turnCreatedAt: string;
  creationKey: string | null;
  idempotencyKey: string | null;
  codexThreadId: string;
  codexTurnId: string;
  acceptedAt: string;
  reconciledAt: string | null;
  finalTurnStatus: AcceptanceTerminalTurnStatus | null;
  finalizedAt: string | null;
  finalErrorMessage: string | null;
};

const EMPTY_STATE: ControlPlaneState = {
  projects: [],
  sessions: [],
  turns: [],
  approvals: [],
  events: [],
};

export class FileStateStore {
  private state: ControlPlaneState = structuredClone(EMPTY_STATE);
  private acceptanceRecords: AcceptanceRecord[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private readonly acceptancePath: string;

  constructor(private readonly filePath: string) {
    this.acceptancePath = `${filePath}.acceptance.json`;
  }

  async load(): Promise<void> {
    let nextState = structuredClone(EMPTY_STATE);
    try {
      const raw = await readFile(this.filePath, "utf8");
      nextState = normalizeState(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    let nextAcceptanceRecords: AcceptanceRecord[] = [];
    try {
      const raw = await readFile(this.acceptancePath, "utf8");
      nextAcceptanceRecords = normalizeAcceptanceRecords(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    this.state = nextState;
    this.acceptanceRecords = nextAcceptanceRecords;
  }

  getState(): ControlPlaneState {
    return structuredClone(this.state);
  }

  getAcceptanceRecords(): AcceptanceRecord[] {
    return structuredClone(this.acceptanceRecords);
  }

  async mutate<T>(mutator: (draft: ControlPlaneState) => T | Promise<T>): Promise<T> {
    return this.enqueueWrite(async () => {
      const draft = structuredClone(this.state);
      const result = await mutator(draft);
      await this.persistState(draft);
      this.state = draft;
      return result;
    });
  }

  async recordAcceptance(record: AcceptanceRecord): Promise<AcceptanceRecord> {
    return this.enqueueWrite(async () => {
      const nextRecords = upsertById(this.acceptanceRecords, record);
      await this.persistAcceptanceRecords(nextRecords);
      this.acceptanceRecords = nextRecords;
      return structuredClone(record);
    });
  }

  async markAcceptanceRecordReconciled(recordId: string, reconciledAt: string): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const index = this.acceptanceRecords.findIndex((record) => record.id === recordId);
      if (index === -1) {
        return false;
      }

      const existing = this.acceptanceRecords[index];
      if (existing.reconciledAt !== null) {
        return true;
      }

      const nextRecords = [...this.acceptanceRecords];
      nextRecords[index] = {
        ...existing,
        reconciledAt,
      };
      await this.persistAcceptanceRecords(nextRecords);
      this.acceptanceRecords = nextRecords;
      return true;
    });
  }

  async recordAcceptanceTurnFinalState(
    recordId: string,
    finalState: {
      finalTurnStatus: AcceptanceTerminalTurnStatus;
      finalizedAt: string;
      finalErrorMessage: string | null;
    },
  ): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const index = this.acceptanceRecords.findIndex((record) => record.id === recordId);
      if (index === -1) {
        return false;
      }

      const existing = this.acceptanceRecords[index];
      if (
        existing.finalTurnStatus === finalState.finalTurnStatus &&
        existing.finalizedAt === finalState.finalizedAt &&
        existing.finalErrorMessage === finalState.finalErrorMessage
      ) {
        return true;
      }

      const nextRecords = [...this.acceptanceRecords];
      nextRecords[index] = {
        ...existing,
        finalTurnStatus: finalState.finalTurnStatus,
        finalizedAt: finalState.finalizedAt,
        finalErrorMessage: finalState.finalErrorMessage,
      };
      await this.persistAcceptanceRecords(nextRecords);
      this.acceptanceRecords = nextRecords;
      return true;
    });
  }

  async clearAcceptanceRecord(recordId: string): Promise<boolean> {
    return this.enqueueWrite(async () => {
      if (!this.acceptanceRecords.some((record) => record.id === recordId)) {
        return false;
      }

      const nextRecords = this.acceptanceRecords.filter((record) => record.id !== recordId);
      await this.persistAcceptanceRecords(nextRecords);
      this.acceptanceRecords = nextRecords;
      return true;
    });
  }

  async upsertProject(project: ProjectRecord): Promise<void> {
    await this.mutate((state) => {
      state.projects = upsertById(state.projects, project);
    });
  }

  async upsertSession(session: SessionRecord): Promise<void> {
    await this.mutate((state) => {
      state.sessions = upsertById(state.sessions, session);
    });
  }

  async upsertTurn(turn: TurnRecord): Promise<void> {
    await this.mutate((state) => {
      state.turns = upsertById(state.turns, turn);
    });
  }

  async upsertApproval(approval: ApprovalRecord): Promise<void> {
    await this.mutate((state) => {
      state.approvals = upsertById(state.approvals, approval);
    });
  }

  async appendEvent(event: SessionEventRecord): Promise<void> {
    await this.mutate((state) => {
      state.events.push(event);
    });
  }

  private async enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.writeChain.then(operation, operation);
    this.writeChain = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async persistState(state: ControlPlaneState): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    await writeFile(tempPath, JSON.stringify(state, null, 2), "utf8");
    await rename(tempPath, this.filePath);
  }

  private async persistAcceptanceRecords(records: AcceptanceRecord[]): Promise<void> {
    await mkdir(dirname(this.acceptancePath), { recursive: true });
    const tempPath = `${this.acceptancePath}.tmp`;
    await writeFile(tempPath, JSON.stringify(records, null, 2), "utf8");
    await rename(tempPath, this.acceptancePath);
  }
}

function upsertById<T extends { id: string }>(collection: T[], item: T): T[] {
  const index = collection.findIndex((entry) => entry.id === item.id);
  if (index === -1) {
    return [...collection, item];
  }

  const next = [...collection];
  next[index] = item;
  return next;
}

function normalizeState(value: unknown): ControlPlaneState {
  if (!value || typeof value !== "object") {
    return structuredClone(EMPTY_STATE);
  }

  const candidate = value as Partial<ControlPlaneState>;
  return {
    projects: Array.isArray(candidate.projects) ? candidate.projects : [],
    sessions: Array.isArray(candidate.sessions) ? candidate.sessions : [],
    turns: Array.isArray(candidate.turns) ? candidate.turns : [],
    approvals: Array.isArray(candidate.approvals) ? candidate.approvals : [],
    events: Array.isArray(candidate.events) ? candidate.events : [],
  };
}

function normalizeAcceptanceRecords(value: unknown): AcceptanceRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }

    const candidate = entry as Partial<AcceptanceRecord>;
    if (
      (candidate.kind !== "session_start" && candidate.kind !== "turn_start") ||
      typeof candidate.id !== "string" ||
      typeof candidate.sessionId !== "string" ||
      typeof candidate.turnId !== "string" ||
      typeof candidate.codexThreadId !== "string" ||
      typeof candidate.codexTurnId !== "string" ||
      typeof candidate.acceptedAt !== "string"
    ) {
      return [];
    }

    return [
      {
        id: candidate.id,
        kind: candidate.kind,
        projectId: typeof candidate.projectId === "string" ? candidate.projectId : "",
        projectName:
          typeof candidate.projectName === "string" && candidate.projectName.length > 0
            ? candidate.projectName
            : "Recovered project",
        projectRootPath: typeof candidate.projectRootPath === "string" ? candidate.projectRootPath : "",
        projectCreatedAt:
          typeof candidate.projectCreatedAt === "string" ? candidate.projectCreatedAt : candidate.acceptedAt,
        sessionId: candidate.sessionId,
        sessionTitle:
          typeof candidate.sessionTitle === "string" && candidate.sessionTitle.length > 0
            ? candidate.sessionTitle
            : "Recovered session",
        sessionCreatedAt:
          typeof candidate.sessionCreatedAt === "string" ? candidate.sessionCreatedAt : candidate.acceptedAt,
        turnId: candidate.turnId,
        turnPrompt: typeof candidate.turnPrompt === "string" ? candidate.turnPrompt : "",
        turnCreatedAt:
          typeof candidate.turnCreatedAt === "string" ? candidate.turnCreatedAt : candidate.acceptedAt,
        creationKey: typeof candidate.creationKey === "string" ? candidate.creationKey : null,
        idempotencyKey: typeof candidate.idempotencyKey === "string" ? candidate.idempotencyKey : null,
        codexThreadId: candidate.codexThreadId,
        codexTurnId: candidate.codexTurnId,
        acceptedAt: candidate.acceptedAt,
        reconciledAt: typeof candidate.reconciledAt === "string" ? candidate.reconciledAt : null,
        finalTurnStatus: normalizeAcceptanceTerminalTurnStatus(candidate.finalTurnStatus),
        finalizedAt: typeof candidate.finalizedAt === "string" ? candidate.finalizedAt : null,
        finalErrorMessage: typeof candidate.finalErrorMessage === "string" ? candidate.finalErrorMessage : null,
      },
    ];
  });
}

function normalizeAcceptanceTerminalTurnStatus(value: unknown): AcceptanceTerminalTurnStatus | null {
  if (value === "completed" || value === "failed" || value === "cancelled") {
    return value;
  }

  return null;
}
