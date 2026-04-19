import type { SessionRecord } from "@codex-bridge/domain";
import {
  ChannelType,
  ThreadAutoArchiveDuration,
  type AnyThreadChannel,
  type ChatInputCommandInteraction,
  type TextChannel,
} from "discord.js";

import type {
  DiscordBindingStore,
  DiscordProvisionalSession,
  DiscordSessionBinding,
} from "./binding-store.js";
import {
  CREATE_SESSION_OUTCOME_UNKNOWN_CODE,
  ControlPlaneClientError,
  type ControlPlaneClient,
} from "./control-plane-client.js";
import { makeThreadName } from "./render.js";

const RETRY_SAME_CREATION_KEY_CODE = "retry_same_creation_key";

export type SessionThreadSetup = {
  thread: AnyThreadChannel;
  createdByBot: boolean;
};

type RecoverProvisionalSessionOptions = {
  interaction: ChatInputCommandInteraction;
  thread: AnyThreadChannel;
  bindingStore: DiscordBindingStore;
  controlPlane: ControlPlaneClient;
  syncBinding: (threadId: string) => Promise<void>;
  safeThreadSend: (thread: AnyThreadChannel, content: string) => Promise<void>;
};

export async function recoverProvisionalSession(
  options: RecoverProvisionalSessionOptions,
): Promise<boolean> {
  const provisional = options.bindingStore.getProvisionalSession(options.thread.id);
  if (!provisional?.backendSessionId) {
    return false;
  }

  try {
    const detail = await options.controlPlane.getSession(provisional.backendSessionId);
    await options.bindingStore.upsertBinding(
      buildBindingRecord(options.bindingStore, options.thread, detail.session, provisional),
    );
    await options.bindingStore.clearProvisionalSession(options.thread.id);
    await options.safeThreadSend(
      options.thread,
      `Recovered CodexBridge session \`${detail.session.id}\` after an earlier Discord setup interruption.`,
    );
    await options.syncBinding(options.thread.id);
    await options.interaction.editReply(
      `Recovered existing session \`${detail.session.id}\` in <#${options.thread.id}>.`,
    );
    return true;
  } catch (error) {
    if (isUnknownSessionError(error)) {
      await options.bindingStore.clearProvisionalSession(options.thread.id);
      return false;
    }

    throw error;
  }
}

export async function ensureSessionThread(
  bindingStore: DiscordBindingStore,
  interaction: ChatInputCommandInteraction,
  session: SessionRecord,
): Promise<SessionThreadSetup> {
  const channel = interaction.channel;
  if (!channel) {
    throw new Error("Discord channel is unavailable for this interaction");
  }

  if (isThreadChannel(channel)) {
    if (bindingStore.getBinding(channel.id)) {
      throw new Error(
        "This Discord thread is already bound to a session. Reply in the thread to continue it instead.",
      );
    }

    return {
      thread: channel,
      createdByBot: false,
    };
  }

  if (channel.type !== ChannelType.GuildText) {
    throw new Error("Run /session-new in a guild text channel or an unused thread.");
  }

  return {
    thread: await (channel as TextChannel).threads.create({
      name: makeThreadName(session.title),
      autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
      type: ChannelType.PublicThread,
      reason: `CodexBridge session ${session.id}`,
    }),
    createdByBot: true,
  };
}

export function requireBoundThread(
  bindingStore: DiscordBindingStore,
  threadId: string,
): DiscordSessionBinding {
  const binding = bindingStore.getBinding(threadId);
  if (!binding) {
    throw new Error("This Discord thread is not bound to a CodexBridge session.");
  }

  return binding;
}

export function buildBindingRecord(
  bindingStore: DiscordBindingStore,
  thread: AnyThreadChannel,
  session: SessionRecord,
  provisional: DiscordProvisionalSession,
): DiscordSessionBinding {
  const existing = bindingStore.getBinding(thread.id);
  return {
    threadId: thread.id,
    sessionId: session.id,
    projectId: session.projectId,
    guildId: provisional.guildId,
    channelId: provisional.channelId,
    title: session.title,
    createdAt: provisional.createdAt,
    turnMessages: existing?.turnMessages ?? {},
    approvalMessages: existing?.approvalMessages ?? {},
    queue: existing?.queue ?? [],
  };
}

export function isRetrySameCreationKeyError(error: unknown): boolean {
  return (
    error instanceof ControlPlaneClientError &&
    error.status === 503 &&
    error.code === RETRY_SAME_CREATION_KEY_CODE
  );
}

export function shouldPreserveSessionThreadOnCreateFailure(error: unknown): boolean {
  return isRetrySameCreationKeyError(error) || isCreateSessionOutcomeUnknownError(error);
}

function isUnknownSessionError(error: unknown): boolean {
  return (
    (error instanceof ControlPlaneClientError &&
      error.status === 404 &&
      error.message.includes("Unknown session:")) ||
    (error instanceof Error && error.message.includes("Unknown session:"))
  );
}

function isCreateSessionOutcomeUnknownError(error: unknown): boolean {
  return (
    error instanceof ControlPlaneClientError &&
    error.status === 503 &&
    error.code === CREATE_SESSION_OUTCOME_UNKNOWN_CODE
  );
}

function isThreadChannel(
  channel: { type: ChannelType } | null | undefined,
): channel is AnyThreadChannel {
  return (
    channel?.type === ChannelType.PublicThread ||
    channel?.type === ChannelType.PrivateThread ||
    channel?.type === ChannelType.AnnouncementThread
  );
}
