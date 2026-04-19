import { randomUUID } from "node:crypto";

import type {
  ApprovalRecord,
  ApprovalStatus,
  ProjectRecord,
  SessionRecord,
  TurnRecord,
} from "@codex-bridge/domain";
import {
  CodexAppServerClient,
  type ApprovalResponsePayload,
  type ServerRequestEnvelope,
} from "@codex-bridge/codex-runtime";

import {
  FileStateStore,
  type AcceptanceRecord,
  type AcceptanceTerminalTurnStatus,
} from "./store.js";
import {
  isAcceptedRecordDurable,
  resolveSessionCreationAttempt,
  resolveTurnIdempotencyAttempt,
} from "./runtime-acceptance.js";
import {
  adoptAcceptedTurnSignal,
  acceptanceRecordTerminalTurnSnapshot,
  appendEventRecord,
  buildTextInput,
  buildThreadRuntimeOptions,
  clearTurnRecoveryProvenanceOnTerminalEvidence,
  ensureProjectFromAcceptance,
  ensureSessionFromAcceptance,
  ensureTurnFromAcceptance,
  hasRealTerminalTurnEvidence,
  hasPendingSessionApproval,
  hasPendingTurnApproval,
  isActiveTurnStatus,
  isTerminalSessionStatus,
  isTerminalTurnStatus,
  mapRuntimeTurnStatus,
  timestamp,
  trimTitle,
} from "./runtime-state.js";

const SERVICE_NAME = "codex-bridge-control-plane";
const RECOVERY_ERROR_MESSAGE =
  "CodexBridge restarted before this turn completed. Re-submit the prompt if you still want it to run.";
const RUNTIME_EXIT_ERROR_MESSAGE =
  "Codex App Server exited before this turn completed. Re-submit the prompt after the runtime reconnects.";

export class ControlPlaneError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends ControlPlaneError {
  constructor(message: string) {
    super(message, 404);
  }
}

export class ConflictError extends ControlPlaneError {
  constructor(message: string) {
    super(message, 409);
  }
}

export class BadRequestError extends ControlPlaneError {
  constructor(message: string) {
    super(message, 400);
  }
}

export class ServiceUnavailableError extends ControlPlaneError {
  constructor(message: string, code?: string) {
    super(message, 503, code);
  }
}

const RETRY_SAME_CREATION_KEY_CODE = "retry_same_creation_key";
const ACCEPTED_NEW_OUTCOME = "accepted_new";
const REUSED_EXISTING_OUTCOME = "reused_existing";

export type CreateProjectInput = {
  id?: string;
  name: string;
  rootPath: string;
};

export type CreateSessionInput = {
  projectId: string;
  title?: string;
  prompt: string;
  idempotencyKey?: string;
};

export type CreateSessionResult = {
  session: SessionRecord;
  turn: TurnRecord;
  accepted: boolean;
  reused: boolean;
  durable: boolean;
  outcome: typeof ACCEPTED_NEW_OUTCOME | typeof REUSED_EXISTING_OUTCOME;
};

export type AppendTurnInput = {
  sessionId: string;
  prompt: string;
  idempotencyKey?: string;
};

export type AppendTurnResult = {
  turn: TurnRecord;
  accepted: boolean;
  reused: boolean;
  durable: boolean;
  outcome: typeof ACCEPTED_NEW_OUTCOME | typeof REUSED_EXISTING_OUTCOME;
};

export type ResolveApprovalInput = {
  approvalId: string;
  resolution: "approve-once" | "approve-session" | "deny" | "cancel";
};

type SessionRuntimeBinding = {
  sessionId: string;
  projectId: string;
  activeTurnId: string | null;
  needsResume: boolean;
};

export type RuntimeManagerOptions = {
  codexCommand?: string;
};

export class RuntimeManager {
  private readonly client: CodexAppServerClient;

  private started = false;
  private readonly threadToBinding = new Map<string, SessionRuntimeBinding>();
  private workChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: FileStateStore,
    options: RuntimeManagerOptions = {},
  ) {
    this.client = new CodexAppServerClient({
      approvalMode: undefined,
      codexCommand: options.codexCommand,
    });

    this.client.on("notification", (notification) => {
      void this.enqueueWork(() => this.handleNotification(notification)).catch((error) => {
        logRuntimeError("Control-plane notification handling failed", error);
      });
    });

    this.client.on("serverRequest", (request) => {
      void this.enqueueWork(() => this.handleServerRequest(request)).catch((error) => {
        logRuntimeError("Control-plane approval handling failed", error);
      });
    });

    this.client.on("exit", () => {
      this.started = false;
      void this.enqueueWork(async () => {
        await this.recoverInterruptedState(RUNTIME_EXIT_ERROR_MESSAGE);
        this.markBindingsForResume();
      }).catch((error) => {
        logRuntimeError("Control-plane runtime exit recovery failed", error);
      });
    });
  }

  async initialize(): Promise<void> {
    if (this.started) {
      return;
    }

    await this.client.start();
    await this.client.initialize(SERVICE_NAME);
    this.started = true;

    await this.reconcileAcceptedWork();
    await this.recoverInterruptedState(RECOVERY_ERROR_MESSAGE);
    this.rebuildBindingsFromState();
  }

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    return this.enqueueWork(async () => {
      const now = timestamp();
      const project: ProjectRecord = {
        id: input.id ?? randomUUID(),
        name: input.name,
        rootPath: input.rootPath,
        createdAt: now,
        updatedAt: now,
      };

      await this.store.upsertProject(project);
      return project;
    });
  }

  async createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    return this.enqueueWork(async () => {
      await this.initialize();
      await this.reconcileAcceptedWork();

      const state = this.store.getState();
      const project = state.projects.find((entry) => entry.id === input.projectId);
      if (!project) {
        throw new NotFoundError(`Unknown project: ${input.projectId}`);
      }

      if (input.idempotencyKey) {
        const existingAttempt = resolveSessionCreationAttempt(
          state,
          this.store.getAcceptanceRecords(),
          input.idempotencyKey,
        );
        if (existingAttempt.status === "reusable") {
          return {
            session: existingAttempt.value.session,
            turn: existingAttempt.value.turn,
            accepted: false,
            reused: true,
            durable: true,
            outcome: REUSED_EXISTING_OUTCOME,
          };
        }

        if (existingAttempt.status === "blocked_pending_recovery") {
          throw new ServiceUnavailableError(
            `Session creation key ${input.idempotencyKey} is blocked until CodexBridge storage recovers.`,
            RETRY_SAME_CREATION_KEY_CODE,
          );
        }
      }

      const now = timestamp();
      const sessionId = randomUUID();
      const turnId = randomUUID();

      let session: SessionRecord = {
        id: sessionId,
        projectId: project.id,
        codexThreadId: null,
        creationKey: input.idempotencyKey ?? null,
        title: input.title ?? trimTitle(input.prompt),
        status: "starting",
        createdAt: now,
        updatedAt: now,
      };
      let turn: TurnRecord = {
        id: turnId,
        sessionId,
        codexTurnId: null,
        idempotencyKey: null,
        prompt: input.prompt,
        assistantText: "",
        status: "queued",
        errorMessage: null,
        createdAt: now,
        startedAt: null,
        completedAt: null,
        syntheticRecoveryFailure: false,
        recoveryProvenance: null,
      };

      await this.store.mutate((draft) => {
        draft.sessions.push(session);
        draft.turns.push(turn);
      });

      let threadId: string | null = null;
      try {
        const threadStart = await this.client.startThread({
          ...buildThreadRuntimeOptions(project.rootPath),
          experimentalRawEvents: false,
        });
        threadId = threadStart.thread.id;

        session = await this.store.mutate((draft) => {
          const current = requireSession(draft.sessions, sessionId);
          current.codexThreadId = threadId;
          current.status = "active";
          current.updatedAt = timestamp();
          return structuredClone(current);
        });

        this.threadToBinding.set(threadId, {
          sessionId: session.id,
          projectId: project.id,
          activeTurnId: turn.id,
          needsResume: false,
        });

        await this.client.setThreadName({
          threadId,
          name: session.title,
        });

        const turnStart = await this.client.startTurn({
          threadId,
          input: [buildTextInput(input.prompt)],
        });

        const acceptedAt = timestamp();
        const acceptanceRecord: AcceptanceRecord = {
          id: randomUUID(),
          kind: "session_start",
          projectId: project.id,
          projectName: project.name,
          projectRootPath: project.rootPath,
          projectCreatedAt: project.createdAt,
          sessionId,
          sessionTitle: session.title,
          sessionCreatedAt: session.createdAt,
          turnId,
          turnPrompt: turn.prompt,
          turnCreatedAt: turn.createdAt,
          creationKey: input.idempotencyKey ?? null,
          idempotencyKey: null,
          codexThreadId: threadId,
          codexTurnId: turnStart.turn.id,
          acceptedAt,
          reconciledAt: null,
          finalTurnStatus: null,
          finalizedAt: null,
          finalErrorMessage: null,
        };
        try {
          await this.store.recordAcceptance(acceptanceRecord);
        } catch (error) {
          throw new ServiceUnavailableError(
            `Codex accepted the initial turn, but CodexBridge could not record recovery metadata yet. Leave the request queued and retry after storage recovers. (${errorMessage(error)})`,
            RETRY_SAME_CREATION_KEY_CODE,
          );
        }

        try {
          const result = await this.store.mutate((draft) => {
            const currentSession = requireSession(draft.sessions, sessionId);
            currentSession.codexThreadId = threadId;
            currentSession.status = "active";
            currentSession.updatedAt = timestamp();

            const currentTurn = requireTurn(draft.turns, turnId);
            currentTurn.codexTurnId = turnStart.turn.id;
            currentTurn.status = "running";
            currentTurn.startedAt = acceptedAt;
            currentTurn.syntheticRecoveryFailure = false;
            currentTurn.recoveryProvenance = null;

            appendEventRecord(draft, {
              sessionId: currentSession.id,
              turnId: currentTurn.id,
              kind: "session.created",
              payload: {
                projectId: project.id,
                codexThreadId: currentSession.codexThreadId,
              },
            });

            return {
              session: structuredClone(currentSession),
              turn: structuredClone(currentTurn),
            };
          });

          session = result.session;
          turn = result.turn;
        } catch (error) {
          await this.recoverAcceptedWorkOrThrow(
            acceptanceRecord,
            "Codex accepted the initial turn, but CodexBridge could not durably record it yet.",
            error,
            RETRY_SAME_CREATION_KEY_CODE,
          );
        }

        await this.safeMarkAcceptanceRecordReconciled(acceptanceRecord.id);

        return {
          session,
          turn,
          accepted: true,
          reused: false,
          durable: true,
          outcome: ACCEPTED_NEW_OUTCOME,
        };
      } catch (error) {
        if (threadId && !isDurabilityError(error)) {
          this.threadToBinding.delete(threadId);
        }

        if (!isDurabilityError(error)) {
          await this.failSessionStart(sessionId, turnId, threadId, error);
        }
        throw error;
      }
    });
  }

  async appendTurn(input: AppendTurnInput): Promise<AppendTurnResult> {
    return this.enqueueWork(async () => {
      await this.initialize();
      await this.reconcileAcceptedWork();

      const state = this.store.getState();
      const session = state.sessions.find((entry) => entry.id === input.sessionId);
      if (!session || !session.codexThreadId) {
        throw new NotFoundError(`Unknown session: ${input.sessionId}`);
      }

      const project = state.projects.find((entry) => entry.id === session.projectId);
      if (!project) {
        throw new NotFoundError(`Unknown project for session ${session.id}: ${session.projectId}`);
      }

      if (input.idempotencyKey) {
        const existingTurn = resolveTurnIdempotencyAttempt(
          state,
          this.store.getAcceptanceRecords(),
          session.id,
          input.idempotencyKey,
        );
        if (existingTurn.status === "reusable") {
          return {
            turn: existingTurn.value.turn,
            accepted: false,
            reused: true,
            durable: true,
            outcome: REUSED_EXISTING_OUTCOME,
          };
        }

        if (existingTurn.status === "blocked_pending_recovery") {
          throw new ServiceUnavailableError(
            `Turn idempotency key ${input.idempotencyKey} is blocked until CodexBridge storage recovers.`,
          );
        }
      }

      ensureSessionCanAcceptTurn(state, session.id);

      const now = timestamp();
      let turn: TurnRecord = {
        id: randomUUID(),
        sessionId: session.id,
        codexTurnId: null,
        idempotencyKey: input.idempotencyKey ?? null,
        prompt: input.prompt,
        assistantText: "",
        status: "queued",
        errorMessage: null,
        createdAt: now,
        startedAt: null,
        completedAt: null,
        syntheticRecoveryFailure: false,
        recoveryProvenance: null,
      };

      await this.store.mutate((draft) => {
        draft.turns.push(turn);
        const draftSession = draft.sessions.find((entry) => entry.id === session.id);
        if (draftSession) {
          draftSession.status = "active";
          draftSession.updatedAt = timestamp();
        }
      });

      try {
        const binding = await this.ensureThreadReady(session, project);
        this.threadToBinding.set(session.codexThreadId, {
          ...binding,
          activeTurnId: turn.id,
          needsResume: false,
        });

        const turnStart = await this.client.startTurn({
          threadId: session.codexThreadId,
          input: [buildTextInput(input.prompt)],
        });

        const acceptedAt = timestamp();
        const acceptanceRecord: AcceptanceRecord = {
          id: randomUUID(),
          kind: "turn_start",
          projectId: project.id,
          projectName: project.name,
          projectRootPath: project.rootPath,
          projectCreatedAt: project.createdAt,
          sessionId: session.id,
          sessionTitle: session.title,
          sessionCreatedAt: session.createdAt,
          turnId: turn.id,
          turnPrompt: turn.prompt,
          turnCreatedAt: turn.createdAt,
          creationKey: session.creationKey,
          idempotencyKey: input.idempotencyKey ?? null,
          codexThreadId: session.codexThreadId,
          codexTurnId: turnStart.turn.id,
          acceptedAt,
          reconciledAt: null,
          finalTurnStatus: null,
          finalizedAt: null,
          finalErrorMessage: null,
        };
        try {
          await this.store.recordAcceptance(acceptanceRecord);
        } catch (error) {
          throw new ServiceUnavailableError(
            `Codex accepted the turn, but CodexBridge could not record recovery metadata yet. Leave the Discord prompt queued and retry after storage recovers. (${errorMessage(error)})`,
          );
        }

        try {
          turn = await this.store.mutate((draft) => {
            const current = requireTurn(draft.turns, turn.id);
            current.codexTurnId = turnStart.turn.id;
            current.status = "running";
            current.startedAt = acceptedAt;
            current.syntheticRecoveryFailure = false;
            current.recoveryProvenance = null;
            return structuredClone(current);
          });
        } catch (error) {
          await this.recoverAcceptedWorkOrThrow(
            acceptanceRecord,
            "Codex accepted the turn, but CodexBridge could not durably record it yet.",
            error,
          );
        }

        await this.safeMarkAcceptanceRecordReconciled(acceptanceRecord.id);

        return {
          turn,
          accepted: true,
          reused: false,
          durable: true,
          outcome: ACCEPTED_NEW_OUTCOME,
        };
      } catch (error) {
        if (!isDurabilityError(error)) {
          const binding = this.threadToBinding.get(session.codexThreadId);
          if (binding) {
            this.threadToBinding.set(session.codexThreadId, {
              ...binding,
              activeTurnId: null,
            });
          }

          await this.failQueuedTurn(session.id, turn.id, error);
        }
        throw error;
      }
    });
  }

  async resolveApproval(input: ResolveApprovalInput): Promise<ApprovalRecord> {
    return this.enqueueWork(async () => {
      await this.initialize();

      const state = this.store.getState();
      const approval = state.approvals.find((entry) => entry.id === input.approvalId);
      if (!approval) {
        throw new NotFoundError(`Unknown approval: ${input.approvalId}`);
      }
      if (approval.status !== "pending") {
        throw new ConflictError(`Approval ${approval.id} has already been resolved as ${approval.status}`);
      }

      ensureSupportedApprovalResolution(approval.kind, input.resolution);

      const response = approvalResponseFor(approval, input.resolution);
      await this.client.respondToServerRequest(approval.codexRequestId, response);

      return this.store.mutate((draft) => {
        const current = requireApproval(draft.approvals, approval.id);
        current.status = resolutionToStatus(input.resolution);
        current.resolvedAt = timestamp();

        const hasPendingSessionApprovals = draft.approvals.some(
          (entry) => entry.sessionId === current.sessionId && entry.status === "pending",
        );
        const hasPendingTurnApprovals =
          current.turnId !== null &&
          draft.approvals.some(
            (entry) => entry.turnId === current.turnId && entry.status === "pending",
        );

        const session = draft.sessions.find((entry) => entry.id === current.sessionId);
        if (session) {
          session.status = hasPendingSessionApprovals ? "waiting_for_approval" : "active";
          session.updatedAt = timestamp();
        }

        if (current.turnId) {
          const turn = draft.turns.find((entry) => entry.id === current.turnId);
          if (turn && !isTerminalTurnStatus(turn.status)) {
            turn.status = hasPendingTurnApprovals ? "waiting_for_approval" : "running";
          }
        }

        return structuredClone(current);
      });
    });
  }

  listState() {
    return this.store.getState();
  }

  private async reconcileAcceptedWork(): Promise<void> {
    const records = this.store.getAcceptanceRecords().sort((left, right) =>
      left.acceptedAt.localeCompare(right.acceptedAt),
    );
    if (records.length === 0) {
      return;
    }

    const reconciledRecordIds: string[] = [];
    const terminalSnapshotBackfills: Array<{
      turnId: string;
      codexTurnId: string | null;
      finalTurnStatus: AcceptanceTerminalTurnStatus;
      finalizedAt: string;
      finalErrorMessage: string | null;
    }> = [];
    await this.store.mutate((draft) => {
      for (const record of records) {
        const project = ensureProjectFromAcceptance(draft, record);
        const session = ensureSessionFromAcceptance(draft, record, project.id);
        const turnWasAlreadyPresent = draft.turns.some((entry) => entry.id === record.turnId);
        const turn = ensureTurnFromAcceptance(draft, record);
        const terminalSnapshot = acceptanceRecordTerminalTurnSnapshot(record);

        session.codexThreadId = record.codexThreadId;
        session.creationKey = session.creationKey ?? record.creationKey;
        session.title = session.title || record.sessionTitle;
        if (!isTerminalSessionStatus(session.status)) {
          session.status = hasPendingSessionApproval(draft, session.id) ? "waiting_for_approval" : "active";
          session.updatedAt = timestamp();
        }

        turn.codexTurnId = record.codexTurnId;
        turn.idempotencyKey = turn.idempotencyKey ?? record.idempotencyKey;
        turn.prompt = turn.prompt || record.turnPrompt;
        turn.startedAt = turn.startedAt ?? record.acceptedAt;
        if (terminalSnapshot) {
          turn.status = terminalSnapshot.status;
          turn.errorMessage = terminalSnapshot.errorMessage;
          turn.completedAt = terminalSnapshot.completedAt;
          turn.syntheticRecoveryFailure = false;
          clearTurnRecoveryProvenanceOnTerminalEvidence(turn);
        } else if (!isTerminalTurnStatus(turn.status)) {
          turn.status = hasPendingTurnApproval(draft, turn.id) ? "waiting_for_approval" : "running";
          turn.errorMessage = null;
          turn.syntheticRecoveryFailure = false;
          if (!turnWasAlreadyPresent && turn.recoveryProvenance == null) {
            turn.recoveryProvenance = "ledger_only_terminal_unknown";
          }
        } else if (
          hasRealTerminalTurnEvidence(turn) &&
          turn.recoveryProvenance !== "ledger_only_terminal_unknown"
        ) {
          terminalSnapshotBackfills.push({
            turnId: turn.id,
            codexTurnId: turn.codexTurnId,
            finalTurnStatus: toAcceptanceTerminalTurnStatus(turn.status),
            finalizedAt: turn.completedAt ?? turn.startedAt ?? record.acceptedAt,
            finalErrorMessage: turn.errorMessage,
          });
        }
        if (record.reconciledAt === null && isAcceptedRecordDurable(draft, record)) {
          reconciledRecordIds.push(record.id);
        }
      }
    });

    for (const recordId of reconciledRecordIds) {
      await this.safeMarkAcceptanceRecordReconciled(recordId);
    }
    for (const backfill of terminalSnapshotBackfills) {
      await this.safeRecordAcceptanceTurnFinalState(
        backfill.turnId,
        backfill.codexTurnId,
        backfill.finalTurnStatus,
        backfill.finalizedAt,
        backfill.finalErrorMessage,
      );
    }
  }

  private async recoverAcceptedWorkOrThrow(
    record: AcceptanceRecord,
    message: string,
    cause: unknown,
    retryCode?: string,
  ): Promise<never> {
    try {
      await this.reconcileAcceptedWork();
      const state = this.store.getState();
      if (isAcceptedRecordDurable(state, record)) {
        throw new ServiceUnavailableError(
          `${message} The accepted work was recovered locally. Retry the same request so CodexBridge can reuse or rerun it safely.`,
          retryCode,
        );
      }
    } catch (recoveryError) {
      if (recoveryError instanceof ControlPlaneError) {
        throw recoveryError;
      }

      logRuntimeError("Control-plane acceptance recovery failed", recoveryError);
    }

    throw new ServiceUnavailableError(
      `${message} Leave the Discord prompt queued and retry after the control-plane storage recovers. (${errorMessage(cause)})`,
      retryCode,
    );
  }

  private async safeMarkAcceptanceRecordReconciled(recordId: string): Promise<void> {
    try {
      await this.store.markAcceptanceRecordReconciled(recordId, timestamp());
    } catch (error) {
      logRuntimeError(`Control-plane failed to reconcile acceptance record ${recordId}`, error);
    }
  }

  private async safeRecordAcceptanceTurnFinalState(
    turnId: string,
    codexTurnId: string | null,
    finalTurnStatus: AcceptanceTerminalTurnStatus,
    finalizedAt: string,
    finalErrorMessage: string | null,
  ): Promise<void> {
    const record = this.findAcceptanceRecordForTurn(turnId, codexTurnId);
    if (!record) {
      return;
    }

    try {
      await this.store.recordAcceptanceTurnFinalState(record.id, {
        finalTurnStatus,
        finalizedAt,
        finalErrorMessage,
      });
    } catch (error) {
      logRuntimeError(
        `Control-plane failed to record terminal acceptance state for turn ${turnId}`,
        error,
      );
    }
  }

  private enqueueWork<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.workChain.then(work, work);
    this.workChain = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async handleNotification(notification: { method: string; params: unknown }): Promise<void> {
    switch (notification.method) {
      case "thread/started": {
        const params = notification.params as { thread: { id: string; name: string | null } };
        const binding = this.threadToBinding.get(params.thread.id);
        if (!binding) {
          return;
        }

        await this.store.mutate((draft) => {
          appendEventRecord(draft, {
            sessionId: binding.sessionId,
            turnId: binding.activeTurnId,
            kind: notification.method,
            payload: params,
          });
        });
        return;
      }
      case "turn/started": {
        const params = notification.params as { threadId: string; turn: { id: string } };
        const binding = this.threadToBinding.get(params.threadId);
        const turn = this.resolveTurnForThread(params.threadId, params.turn.id);
        if (!binding || !turn) {
          return;
        }

        this.setActiveTurnId(params.threadId, turn.id);
        await this.store.mutate((draft) => {
          const currentTurn = draft.turns.find((entry) => entry.id === turn.id);
          if (currentTurn) {
            currentTurn.codexTurnId = params.turn.id;
            currentTurn.status = "running";
            currentTurn.startedAt = currentTurn.startedAt ?? timestamp();
            currentTurn.syntheticRecoveryFailure = false;
          }

          const session = draft.sessions.find((entry) => entry.id === binding.sessionId);
          if (session) {
            session.status = "active";
            session.updatedAt = timestamp();
          }

          appendEventRecord(draft, {
            sessionId: binding.sessionId,
            turnId: turn.id,
            kind: notification.method,
            payload: params,
          });
        });
        return;
      }
      case "item/agentMessage/delta": {
        const params = notification.params as { threadId: string; turnId: string; delta: string };
        const turn = this.resolveTurnForThread(params.threadId, params.turnId);
        if (!turn) {
          return;
        }

        await this.store.mutate((draft) => {
          const current = draft.turns.find((entry) => entry.id === turn.id);
          if (!current) {
            return;
          }

          adoptAcceptedTurnSignal(current, params.turnId, "running");
          current.assistantText = `${current.assistantText}${params.delta}`;
        });
        return;
      }
      case "turn/completed": {
        const params = notification.params as {
          threadId: string;
          turn: { id: string; status: string; error: { message: string } | null };
        };
        const binding = this.threadToBinding.get(params.threadId);
        const turn = this.resolveTurnForThread(params.threadId, params.turn.id);
        if (!binding || !turn) {
          return;
        }

        const nextTurnStatus = mapRuntimeTurnStatus(params.turn.status);
        const finalizedAt = timestamp();
        let completedTurnId: string | null = null;
        await this.store.mutate((draft) => {
          const currentTurn = draft.turns.find((entry) => entry.id === turn.id);
          if (currentTurn) {
            adoptAcceptedTurnSignal(currentTurn, params.turn.id, nextTurnStatus);
            currentTurn.status = nextTurnStatus;
            currentTurn.errorMessage = params.turn.error?.message ?? null;
            currentTurn.completedAt = finalizedAt;
            currentTurn.syntheticRecoveryFailure = false;
            clearTurnRecoveryProvenanceOnTerminalEvidence(currentTurn);
            completedTurnId = currentTurn.id;
          }

          const session = draft.sessions.find((entry) => entry.id === binding.sessionId);
          if (session) {
            session.status = nextTurnStatus;
            session.updatedAt = timestamp();
          }

          appendEventRecord(draft, {
            sessionId: binding.sessionId,
            turnId: turn.id,
            kind: notification.method,
            payload: params,
          });
        });

        if (completedTurnId) {
          await this.safeRecordAcceptanceTurnFinalState(
            completedTurnId,
            params.turn.id,
            nextTurnStatus,
            finalizedAt,
            params.turn.error?.message ?? null,
          );
        }

        this.setActiveTurnId(params.threadId, null);
        return;
      }
      case "turn/diff/updated":
      case "turn/plan/updated":
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const params = notification.params as { threadId: string; turnId: string };
        const binding = this.threadToBinding.get(params.threadId);
        const turn = this.resolveTurnForThread(params.threadId, params.turnId);
        if (!binding) {
          return;
        }

        await this.store.mutate((draft) => {
          if (turn) {
            const currentTurn = draft.turns.find((entry) => entry.id === turn.id);
            if (currentTurn) {
              adoptAcceptedTurnSignal(currentTurn, params.turnId, "running");
            }
          }

          appendEventRecord(draft, {
            sessionId: binding.sessionId,
            turnId: turn?.id ?? binding.activeTurnId,
            kind: notification.method,
            payload: notification.params,
          });
        });
        return;
      }
      case "thread/status/changed": {
        const params = notification.params as { threadId: string };
        const binding = this.threadToBinding.get(params.threadId);
        if (!binding) {
          return;
        }

        await this.store.mutate((draft) => {
          appendEventRecord(draft, {
            sessionId: binding.sessionId,
            turnId: binding.activeTurnId,
            kind: notification.method,
            payload: notification.params,
          });
        });
        return;
      }
      default:
        return;
    }
  }

  private async handleServerRequest(request: ServerRequestEnvelope): Promise<void> {
    const binding = this.bindingForRequest(request);
    if (!binding) {
      return;
    }
    const requestTurnId = extractRequestTurnId(request);

    const approval: ApprovalRecord = {
      id: randomUUID(),
      sessionId: binding.sessionId,
      turnId: binding.turnId,
      codexRequestId: request.id,
      kind: mapRequestKind(request.method),
      reason: extractRequestReason(request),
      payload: request.params,
      status: "pending",
      createdAt: timestamp(),
      resolvedAt: null,
    };

    await this.store.mutate((draft) => {
      draft.approvals.push(approval);

      const session = draft.sessions.find((entry) => entry.id === binding.sessionId);
      if (session) {
        session.status = "waiting_for_approval";
        session.updatedAt = timestamp();
      }

      if (binding.turnId) {
        const turn = draft.turns.find((entry) => entry.id === binding.turnId);
        if (turn && !isTerminalTurnStatus(turn.status)) {
          adoptAcceptedTurnSignal(turn, requestTurnId, "waiting_for_approval");
          turn.status = "waiting_for_approval";
        }
      }

      appendEventRecord(draft, {
        sessionId: binding.sessionId,
        turnId: binding.turnId,
        kind: request.method,
        payload: request.params,
      });
    });
  }

  private bindingForRequest(request: ServerRequestEnvelope): { sessionId: string; turnId: string | null } | null {
    const threadId = extractThreadId(request);
    if (!threadId) {
      return null;
    }

    const binding = this.threadToBinding.get(threadId);
    if (!binding) {
      return null;
    }

    const requestTurnId = extractRequestTurnId(request);
    const turn = requestTurnId ? this.resolveTurnForThread(threadId, requestTurnId) : null;

    return {
      sessionId: binding.sessionId,
      turnId: turn?.id ?? binding.activeTurnId,
    };
  }

  private resolveTurnForThread(threadId: string, codexTurnId: string | null): TurnRecord | undefined {
    if (codexTurnId) {
      const byCodexTurnId = this.findTurnByCodexTurnId(codexTurnId);
      if (byCodexTurnId) {
        this.setActiveTurnId(threadId, byCodexTurnId.id);
        return byCodexTurnId;
      }
    }

    const binding = this.threadToBinding.get(threadId);
    if (!binding?.activeTurnId) {
      return undefined;
    }

    return this.findTurn(binding.activeTurnId);
  }

  private async ensureThreadReady(
    session: SessionRecord,
    project: ProjectRecord,
  ): Promise<SessionRuntimeBinding> {
    if (!session.codexThreadId) {
      throw new NotFoundError(`Session ${session.id} is missing a Codex thread id`);
    }

    const current =
      this.threadToBinding.get(session.codexThreadId) ?? {
        sessionId: session.id,
        projectId: project.id,
        activeTurnId: null,
        needsResume: true,
      };

    if (!this.threadToBinding.has(session.codexThreadId)) {
      this.threadToBinding.set(session.codexThreadId, current);
    }

    if (!current.needsResume) {
      return current;
    }

    await this.client.resumeThread({
      threadId: session.codexThreadId,
      ...buildThreadRuntimeOptions(project.rootPath),
    });

    const resumed = {
      ...current,
      projectId: project.id,
      needsResume: false,
    };
    this.threadToBinding.set(session.codexThreadId, resumed);
    return resumed;
  }

  private async recoverInterruptedState(reason: string): Promise<void> {
    const now = timestamp();
    await this.store.mutate((draft) => {
      const interruptedSessionIds = new Set<string>();

      for (const turn of draft.turns) {
        if (!isActiveTurnStatus(turn.status)) {
          continue;
        }

        turn.status = "failed";
        turn.errorMessage = turn.errorMessage ?? reason;
        turn.completedAt = turn.completedAt ?? now;
        turn.syntheticRecoveryFailure = true;
        if (turn.recoveryProvenance !== "ledger_only_terminal_unknown") {
          turn.recoveryProvenance = "main_state_active_at_restart";
        }
        interruptedSessionIds.add(turn.sessionId);
      }

      for (const approval of draft.approvals) {
        if (approval.status !== "pending") {
          continue;
        }

        approval.status = "cancelled";
        approval.resolvedAt = now;
        interruptedSessionIds.add(approval.sessionId);
      }

      for (const session of draft.sessions) {
        if (isTerminalSessionStatus(session.status)) {
          continue;
        }

        if (!session.codexThreadId && session.status === "starting") {
          session.status = "failed";
          session.updatedAt = now;
          continue;
        }

        if (
          interruptedSessionIds.has(session.id) ||
          session.status === "starting" ||
          session.status === "waiting_for_approval"
        ) {
          session.status = session.codexThreadId ? "active" : "failed";
          session.updatedAt = now;
        }
      }
    });
  }

  private rebuildBindingsFromState(): void {
    this.threadToBinding.clear();

    const state = this.store.getState();
    for (const session of state.sessions) {
      if (!session.codexThreadId) {
        continue;
      }

      const activeTurn = state.turns.find(
        (turn) => turn.sessionId === session.id && isActiveTurnStatus(turn.status),
      );

      this.threadToBinding.set(session.codexThreadId, {
        sessionId: session.id,
        projectId: session.projectId,
        activeTurnId: activeTurn?.id ?? null,
        needsResume: true,
      });
    }
  }

  private markBindingsForResume(): void {
    for (const [threadId, binding] of this.threadToBinding) {
      this.threadToBinding.set(threadId, {
        ...binding,
        activeTurnId: null,
        needsResume: true,
      });
    }
  }

  private setActiveTurnId(threadId: string, turnId: string | null): void {
    const binding = this.threadToBinding.get(threadId);
    if (!binding) {
      return;
    }

    this.threadToBinding.set(threadId, {
      ...binding,
      activeTurnId: turnId,
    });
  }

  private findTurn(turnId: string): TurnRecord | undefined {
    return this.store.getState().turns.find((entry) => entry.id === turnId);
  }

  private findTurnByCodexTurnId(codexTurnId: string): TurnRecord | undefined {
    return this.store.getState().turns.find((entry) => entry.codexTurnId === codexTurnId);
  }

  private findAcceptanceRecordForTurn(
    turnId: string,
    codexTurnId: string | null,
  ): AcceptanceRecord | undefined {
    const records = this.store.getAcceptanceRecords();
    return (
      records.find((record) => record.turnId === turnId) ??
      (codexTurnId ? records.find((record) => record.codexTurnId === codexTurnId) : undefined)
    );
  }

  private async failSessionStart(
    sessionId: string,
    turnId: string,
    threadId: string | null,
    error: unknown,
  ): Promise<void> {
    const message = errorMessage(error);
    await this.store.mutate((draft) => {
      const session = draft.sessions.find((entry) => entry.id === sessionId);
      if (session) {
        session.codexThreadId = threadId ?? session.codexThreadId;
        session.status = "failed";
        session.updatedAt = timestamp();
      }

      const turn = draft.turns.find((entry) => entry.id === turnId);
      if (turn) {
        turn.status = "failed";
        turn.errorMessage = message;
        turn.completedAt = timestamp();
        turn.syntheticRecoveryFailure = false;
        clearTurnRecoveryProvenanceOnTerminalEvidence(turn);
      }

      appendEventRecord(draft, {
        sessionId,
        turnId,
        kind: "session.start_failed",
        payload: {
          codexThreadId: threadId,
          message,
        },
      });
    });
  }

  private async failQueuedTurn(sessionId: string, turnId: string, error: unknown): Promise<void> {
    const message = errorMessage(error);
    await this.store.mutate((draft) => {
      const turn = draft.turns.find((entry) => entry.id === turnId);
      if (turn) {
        turn.status = "failed";
        turn.errorMessage = message;
        turn.completedAt = timestamp();
        turn.syntheticRecoveryFailure = false;
        clearTurnRecoveryProvenanceOnTerminalEvidence(turn);
      }

      const session = draft.sessions.find((entry) => entry.id === sessionId);
      if (session) {
        session.status = "active";
        session.updatedAt = timestamp();
      }

      appendEventRecord(draft, {
        sessionId,
        turnId,
        kind: "turn.start_failed",
        payload: {
          message,
        },
      });
    });
  }

}

function ensureSessionCanAcceptTurn(
  state: ReturnType<FileStateStore["getState"]>,
  sessionId: string,
): void {
  if (state.turns.some((entry) => entry.sessionId === sessionId && isActiveTurnStatus(entry.status))) {
    throw new ConflictError(`Session ${sessionId} already has an active turn`);
  }

  if (state.approvals.some((entry) => entry.sessionId === sessionId && entry.status === "pending")) {
    throw new ConflictError(`Session ${sessionId} has a pending approval`);
  }
}

function isDurabilityError(error: unknown): error is ServiceUnavailableError {
  return error instanceof ServiceUnavailableError;
}

function toAcceptanceTerminalTurnStatus(status: TurnRecord["status"]): AcceptanceTerminalTurnStatus {
  if (status === "completed" || status === "failed" || status === "cancelled") {
    return status;
  }

  throw new Error(`Expected terminal turn status, received ${status}`);
}

function requireSession(sessions: SessionRecord[], sessionId: string): SessionRecord {
  const session = sessions.find((entry) => entry.id === sessionId);
  if (!session) {
    throw new NotFoundError(`Unknown session: ${sessionId}`);
  }

  return session;
}

function requireTurn(turns: TurnRecord[], turnId: string): TurnRecord {
  const turn = turns.find((entry) => entry.id === turnId);
  if (!turn) {
    throw new NotFoundError(`Unknown turn: ${turnId}`);
  }

  return turn;
}

function requireApproval(approvals: ApprovalRecord[], approvalId: string): ApprovalRecord {
  const approval = approvals.find((entry) => entry.id === approvalId);
  if (!approval) {
    throw new NotFoundError(`Unknown approval: ${approvalId}`);
  }

  return approval;
}

function mapRequestKind(method: ServerRequestEnvelope["method"]): ApprovalRecord["kind"] {
  switch (method) {
    case "item/commandExecution/requestApproval":
      return "command_execution";
    case "item/fileChange/requestApproval":
      return "file_change";
    case "execCommandApproval":
      return "exec_command";
    case "applyPatchApproval":
      return "apply_patch";
    case "item/permissions/requestApproval":
      return "permissions";
    case "item/tool/requestUserInput":
      return "tool_request_user_input";
    case "mcpServer/elicitation/request":
      return "mcp_elicitation";
    case "item/tool/call":
      return "tool_call";
    case "account/chatgptAuthTokens/refresh":
      return "auth_refresh";
  }
}

function extractThreadId(request: ServerRequestEnvelope): string | null {
  switch (request.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
    case "item/permissions/requestApproval":
    case "item/tool/requestUserInput":
    case "mcpServer/elicitation/request":
    case "item/tool/call":
      return request.params.threadId;
    case "execCommandApproval":
    case "applyPatchApproval":
      return request.params.conversationId;
    default:
      return null;
  }
}

function extractRequestTurnId(request: ServerRequestEnvelope): string | null {
  switch (request.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
    case "item/permissions/requestApproval":
    case "item/tool/requestUserInput":
    case "item/tool/call":
      return request.params.turnId;
    case "mcpServer/elicitation/request":
      return request.params.turnId;
    default:
      return null;
  }
}

function extractRequestReason(request: ServerRequestEnvelope): string | null {
  const params = request.params as { reason?: string | null };
  return params.reason ?? null;
}

function resolutionToStatus(resolution: ResolveApprovalInput["resolution"]): ApprovalStatus {
  switch (resolution) {
    case "approve-once":
      return "approved";
    case "approve-session":
      return "approved_for_session";
    case "deny":
      return "denied";
    case "cancel":
      return "cancelled";
  }
}

function approvalResponseFor(
  approval: ApprovalRecord,
  resolution: ResolveApprovalInput["resolution"],
): ApprovalResponsePayload {
  switch (approval.kind) {
    case "command_execution":
      return {
        decision:
          resolution === "approve-session"
            ? "acceptForSession"
            : resolution === "approve-once"
              ? "accept"
              : resolution === "cancel"
                ? "cancel"
                : "decline",
      };
    case "file_change":
      return {
        decision:
          resolution === "approve-session"
            ? "acceptForSession"
            : resolution === "approve-once"
              ? "accept"
              : resolution === "cancel"
                ? "cancel"
                : "decline",
      };
    case "exec_command":
    case "apply_patch":
      return {
        decision:
          resolution === "approve-session"
            ? "approved_for_session"
            : resolution === "approve-once"
              ? "approved"
              : resolution === "cancel"
                ? "abort"
                : "denied",
      };
    case "permissions":
      return {
        permissions:
          resolution === "approve-once" || resolution === "approve-session"
            ? extractRequestedPermissions(approval.payload)
            : {},
        scope: resolution === "approve-session" ? "session" : "turn",
      };
    case "tool_request_user_input":
      return {
        answers: {},
      };
    case "mcp_elicitation":
      return {
        action: resolution === "cancel" ? "cancel" : "decline",
        content: null,
        _meta: null,
      };
    case "tool_call":
      return {
        contentItems: [],
        success: false,
      };
    case "auth_refresh":
      throw new BadRequestError("ChatGPT auth token refresh requests are not supported by CodexBridge");
    default:
      return {};
  }
}

function extractRequestedPermissions(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || !("permissions" in payload)) {
    return {};
  }

  const permissions = (payload as { permissions?: unknown }).permissions;
  return permissions && typeof permissions === "object"
    ? (permissions as Record<string, unknown>)
    : {};
}

function ensureSupportedApprovalResolution(
  kind: ApprovalRecord["kind"],
  resolution: ResolveApprovalInput["resolution"],
): void {
  if (
    (kind === "tool_request_user_input" || kind === "tool_call" || kind === "auth_refresh") &&
    (resolution === "approve-once" || resolution === "approve-session" || resolution === "cancel")
  ) {
    throw new BadRequestError(`Approval kind ${kind} currently supports deny only in CodexBridge`);
  }

  if (kind === "permissions" && resolution === "cancel") {
    throw new BadRequestError(`Approval kind ${kind} currently supports approve or deny only in CodexBridge`);
  }

  if (
    (kind === "mcp_elicitation" || kind === "tool_request_user_input" || kind === "tool_call" || kind === "auth_refresh") &&
    (resolution === "approve-once" || resolution === "approve-session")
  ) {
    throw new BadRequestError(`Approval kind ${kind} currently supports deny/cancel only in CodexBridge`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logRuntimeError(prefix: string, error: unknown): void {
  process.stderr.write(`${prefix}: ${errorMessage(error)}\n`);
}
