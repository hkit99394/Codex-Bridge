import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type QueuedPromptRecord = {
  id: string;
  messageId: string;
  authorId: string;
  prompt: string;
  queuedAt: string;
};

export type DiscordOutboundState = "pending_send" | "posted" | "pending_reconcile";

type DiscordOutboundRecordBase = {
  marker: string;
  messageId: string | null;
  state: DiscordOutboundState;
  updatedAt: string;
  legacy?: boolean;
};

export type DiscordTurnMessageRecord = DiscordOutboundRecordBase & {
  turnId: string;
};

export type DiscordApprovalMessageRecord = DiscordOutboundRecordBase & {
  approvalId: string;
};

export type DiscordSessionBinding = {
  threadId: string;
  sessionId: string;
  projectId: string;
  guildId: string;
  channelId: string;
  title: string;
  createdAt: string;
  turnMessages: Record<string, DiscordTurnMessageRecord>;
  approvalMessages: Record<string, DiscordApprovalMessageRecord>;
  queue: QueuedPromptRecord[];
};

export type DiscordProvisionalSession = {
  threadId: string;
  projectId: string;
  guildId: string;
  channelId: string;
  title: string;
  createdAt: string;
  createdByBot: boolean;
  backendSessionId: string | null;
};

type DiscordBotState = {
  bindings: DiscordSessionBinding[];
  provisionals: DiscordProvisionalSession[];
};

const EMPTY_STATE: DiscordBotState = {
  bindings: [],
  provisionals: [],
};

export class DiscordBindingStore {
  private state: DiscordBotState = EMPTY_STATE;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly statePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      this.state = normalizeState(JSON.parse(raw));
    } catch (error) {
      if (isMissingFile(error)) {
        this.state = structuredClone(EMPTY_STATE);
        await this.persist(this.state);
        return;
      }

      throw error;
    }
  }

  listBindings(): DiscordSessionBinding[] {
    return structuredClone(this.state.bindings);
  }

  getBinding(threadId: string): DiscordSessionBinding | undefined {
    const binding = this.state.bindings.find((entry) => entry.threadId === threadId);
    return binding ? structuredClone(binding) : undefined;
  }

  getProvisionalSession(threadId: string): DiscordProvisionalSession | undefined {
    const provisional = this.state.provisionals.find((entry) => entry.threadId === threadId);
    return provisional ? structuredClone(provisional) : undefined;
  }

  async upsertBinding(binding: DiscordSessionBinding): Promise<DiscordSessionBinding> {
    return this.mutate((state) => {
      const nextBindings = state.bindings.filter((entry) => entry.threadId !== binding.threadId);
      nextBindings.push(binding);
      state.bindings = nextBindings;
      return structuredClone(binding);
    });
  }

  async upsertProvisionalSession(
    provisional: DiscordProvisionalSession,
  ): Promise<DiscordProvisionalSession> {
    return this.mutate((state) => {
      const nextProvisionals = state.provisionals.filter((entry) => entry.threadId !== provisional.threadId);
      nextProvisionals.push(provisional);
      state.provisionals = nextProvisionals;
      return structuredClone(provisional);
    });
  }

  async markProvisionalBackendSession(
    threadId: string,
    backendSessionId: string,
  ): Promise<DiscordProvisionalSession> {
    return this.mutate((state) => {
      const provisional = state.provisionals.find((entry) => entry.threadId === threadId);
      if (!provisional) {
        throw new Error(`Unknown provisional Discord thread session: ${threadId}`);
      }

      provisional.backendSessionId = backendSessionId;
      return structuredClone(provisional);
    });
  }

  async clearProvisionalSession(threadId: string): Promise<void> {
    await this.mutate((state) => {
      state.provisionals = state.provisionals.filter((entry) => entry.threadId !== threadId);
    });
  }

  async enqueuePrompt(threadId: string, prompt: QueuedPromptRecord): Promise<DiscordSessionBinding> {
    return this.updateBinding(threadId, (binding) => ({
      ...binding,
      queue: [...binding.queue, prompt],
    }));
  }

  async removeQueuedPrompt(threadId: string, queuedPromptId: string): Promise<DiscordSessionBinding> {
    return this.updateBinding(threadId, (binding) => ({
      ...binding,
      queue: binding.queue.filter((entry) => entry.id !== queuedPromptId),
    }));
  }

  async ensureTurnMessage(
    threadId: string,
    turnId: string,
    marker: string,
  ): Promise<DiscordTurnMessageRecord> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const existing = binding.turnMessages[turnId];
      if (existing) {
        return structuredClone(existing);
      }

      const record: DiscordTurnMessageRecord = {
        turnId,
        marker,
        messageId: null,
        state: "pending_send",
        updatedAt: timestamp(),
      };
      binding.turnMessages[turnId] = record;
      return structuredClone(record);
    });
  }

  async markTurnMessagePosted(
    threadId: string,
    turnId: string,
    marker: string,
    messageId: string,
  ): Promise<DiscordTurnMessageRecord> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const next = {
        turnId,
        marker,
        messageId,
        state: "posted" as const,
        updatedAt: timestamp(),
      };
      binding.turnMessages[turnId] = next;
      return structuredClone(next);
    });
  }

  async markTurnMessagePendingSend(
    threadId: string,
    turnId: string,
    marker: string,
  ): Promise<DiscordTurnMessageRecord> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const next = {
        ...(binding.turnMessages[turnId] ?? {
          turnId,
          messageId: null,
          legacy: false,
        }),
        marker,
        state: "pending_send" as const,
        updatedAt: timestamp(),
      };
      binding.turnMessages[turnId] = next;
      return structuredClone(next);
    });
  }

  async ensureApprovalMessage(
    threadId: string,
    approvalId: string,
    marker: string,
  ): Promise<DiscordApprovalMessageRecord> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const existing = binding.approvalMessages[approvalId];
      if (existing) {
        return structuredClone(existing);
      }

      const record: DiscordApprovalMessageRecord = {
        approvalId,
        marker,
        messageId: null,
        state: "pending_send",
        updatedAt: timestamp(),
      };
      binding.approvalMessages[approvalId] = record;
      return structuredClone(record);
    });
  }

  async markApprovalMessagePosted(
    threadId: string,
    approvalId: string,
    marker: string,
    messageId: string,
  ): Promise<DiscordApprovalMessageRecord> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const next = {
        approvalId,
        marker,
        messageId,
        state: "posted" as const,
        updatedAt: timestamp(),
      };
      binding.approvalMessages[approvalId] = next;
      return structuredClone(next);
    });
  }

  async markApprovalMessagePendingSend(
    threadId: string,
    approvalId: string,
    marker: string,
  ): Promise<DiscordApprovalMessageRecord> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const next = {
        ...(binding.approvalMessages[approvalId] ?? {
          approvalId,
          messageId: null,
          legacy: false,
        }),
        marker,
        state: "pending_send" as const,
        updatedAt: timestamp(),
      };
      binding.approvalMessages[approvalId] = next;
      return structuredClone(next);
    });
  }

  async markApprovalMessagePendingReconcile(
    threadId: string,
    approvalId: string,
    marker: string,
  ): Promise<DiscordApprovalMessageRecord> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const next = {
        ...(binding.approvalMessages[approvalId] ?? {
          approvalId,
          messageId: null,
          legacy: false,
        }),
        marker,
        state: "pending_reconcile" as const,
        updatedAt: timestamp(),
      };
      binding.approvalMessages[approvalId] = next;
      return structuredClone(next);
    });
  }

  async clearApprovalMessage(
    threadId: string,
    approvalId: string,
  ): Promise<DiscordApprovalMessageRecord | null> {
    return this.mutate((state) => {
      const binding = state.bindings.find((entry) => entry.threadId === threadId);
      if (!binding) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const record = binding.approvalMessages[approvalId] ?? null;
      if (record) {
        delete binding.approvalMessages[approvalId];
      }

      return record ? structuredClone(record) : null;
    });
  }

  async updateBinding(
    threadId: string,
    updater: (binding: DiscordSessionBinding) => DiscordSessionBinding,
  ): Promise<DiscordSessionBinding> {
    return this.mutate((state) => {
      const current = state.bindings.find((entry) => entry.threadId === threadId);
      if (!current) {
        throw new Error(`Unknown Discord thread binding: ${threadId}`);
      }

      const updated = updater(structuredClone(current));
      state.bindings = state.bindings.filter((entry) => entry.threadId !== threadId);
      state.bindings.push(updated);
      return structuredClone(updated);
    });
  }

  private async mutate<T>(mutator: (state: DiscordBotState) => T | Promise<T>): Promise<T> {
    const operation = async () => {
      const draft = structuredClone(this.state);
      const result = await mutator(draft);
      await this.persist(draft);
      this.state = draft;
      return result;
    };

    const pending = this.writeChain.then(operation, operation);
    this.writeChain = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async persist(state: DiscordBotState): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true });
    const tempPath = `${this.statePath}.tmp`;
    await writeFile(tempPath, JSON.stringify(state, null, 2), "utf8");
    await rename(tempPath, this.statePath);
  }
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function normalizeState(value: unknown): DiscordBotState {
  if (!value || typeof value !== "object") {
    return structuredClone(EMPTY_STATE);
  }

  const candidate = value as Partial<DiscordBotState>;
  return {
    bindings: Array.isArray(candidate.bindings) ? candidate.bindings.map(normalizeBinding) : [],
    provisionals: Array.isArray(candidate.provisionals) ? candidate.provisionals : [],
  };
}

function normalizeBinding(value: unknown): DiscordSessionBinding {
  const candidate = (value && typeof value === "object" ? value : {}) as Partial<DiscordSessionBinding> & {
    renderedTurnIds?: unknown;
    approvalMessageIds?: unknown;
  };

  const turnMessages = normalizeTurnMessages(candidate.turnMessages, candidate.renderedTurnIds);
  const approvalMessages = normalizeApprovalMessages(
    candidate.approvalMessages,
    candidate.approvalMessageIds,
  );

  return {
    threadId: typeof candidate.threadId === "string" ? candidate.threadId : "",
    sessionId: typeof candidate.sessionId === "string" ? candidate.sessionId : "",
    projectId: typeof candidate.projectId === "string" ? candidate.projectId : "",
    guildId: typeof candidate.guildId === "string" ? candidate.guildId : "",
    channelId: typeof candidate.channelId === "string" ? candidate.channelId : "",
    title: typeof candidate.title === "string" ? candidate.title : "CodexBridge session",
    createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : timestamp(),
    turnMessages,
    approvalMessages,
    queue: Array.isArray(candidate.queue) ? candidate.queue : [],
  };
}

function normalizeTurnMessages(
  value: unknown,
  renderedTurnIds: unknown,
): Record<string, DiscordTurnMessageRecord> {
  const records: Record<string, DiscordTurnMessageRecord> = {};

  if (value && typeof value === "object") {
    for (const [turnId, recordValue] of Object.entries(value as Record<string, unknown>)) {
      const record = recordValue as Partial<DiscordTurnMessageRecord>;
      records[turnId] = {
        turnId,
        marker: typeof record.marker === "string" ? record.marker : buildTurnMarker(turnId),
        messageId: typeof record.messageId === "string" ? record.messageId : null,
        state: normalizeOutboundState(record.state),
        updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : timestamp(),
        legacy: Boolean(record.legacy),
      };
    }
  }

  if (Array.isArray(renderedTurnIds)) {
    for (const turnId of renderedTurnIds) {
      if (typeof turnId !== "string" || records[turnId]) {
        continue;
      }

      records[turnId] = {
        turnId,
        marker: buildTurnMarker(turnId),
        messageId: null,
        state: "posted",
        updatedAt: timestamp(),
        legacy: true,
      };
    }
  }

  return records;
}

function normalizeApprovalMessages(
  value: unknown,
  approvalMessageIds: unknown,
): Record<string, DiscordApprovalMessageRecord> {
  const records: Record<string, DiscordApprovalMessageRecord> = {};

  if (value && typeof value === "object") {
    for (const [approvalId, recordValue] of Object.entries(value as Record<string, unknown>)) {
      const record = recordValue as Partial<DiscordApprovalMessageRecord>;
      records[approvalId] = {
        approvalId,
        marker: typeof record.marker === "string" ? record.marker : buildApprovalMarker(approvalId),
        messageId: typeof record.messageId === "string" ? record.messageId : null,
        state: normalizeOutboundState(record.state),
        updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : timestamp(),
        legacy: Boolean(record.legacy),
      };
    }
  }

  if (approvalMessageIds && typeof approvalMessageIds === "object") {
    for (const [approvalId, messageId] of Object.entries(approvalMessageIds as Record<string, unknown>)) {
      if (typeof messageId !== "string" || records[approvalId]) {
        continue;
      }

      records[approvalId] = {
        approvalId,
        marker: buildApprovalMarker(approvalId),
        messageId,
        state: "posted",
        updatedAt: timestamp(),
      };
    }
  }

  return records;
}

function normalizeOutboundState(value: unknown): DiscordOutboundState {
  return value === "pending_send" || value === "posted" || value === "pending_reconcile"
    ? value
    : "posted";
}

function buildTurnMarker(turnId: string): string {
  return `||codexbridge:turn:${turnId}||`;
}

function buildApprovalMarker(approvalId: string): string {
  return `||codexbridge:approval:${approvalId}||`;
}

function timestamp(): string {
  return new Date().toISOString();
}
