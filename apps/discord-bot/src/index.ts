import type {
  ApprovalRecord,
  TurnRecord,
} from "@codex-bridge/domain";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  GatewayIntentBits,
  MessageFlags,
  type AnyThreadChannel,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Message,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";

import {
  DiscordBindingStore,
  type DiscordProvisionalSession,
  type DiscordSessionBinding,
  type DiscordTurnMessageRecord,
  type QueuedPromptRecord,
} from "./binding-store.js";
import { loadConfig } from "./config.js";
import {
  ControlPlaneClient,
  type ControlPlaneOperationOutcome,
  type CreateSessionResult,
  type SessionDetail,
} from "./control-plane-client.js";
import {
  locateOutboundMessage,
  safeDeleteThread,
  safeEditMessage,
  safeThreadSend,
} from "./discord-message-ops.js";
import {
  approvalMessageMarker,
  approvalSupportsPositiveResolution,
  approvalSupportsCancelResolution,
  approvalCustomId,
  parseApprovalCustomId,
  renderApprovalRequest,
  renderApprovalResolution,
  renderApprovalState,
  renderProjectList,
  renderQueuedTurn,
  renderSessionStarted,
  renderSessionStatus,
  renderTurnResult,
  turnMessageMarker,
} from "./render.js";
import {
  buildBindingRecord,
  ensureSessionThread,
  isRetrySameCreationKeyError,
  recoverProvisionalSession,
  requireBoundThread,
  shouldPreserveSessionThreadOnCreateFailure,
} from "./session-flow.js";

const commands = [
  new SlashCommandBuilder()
    .setName("project-list")
    .setDescription("List projects registered in the CodexBridge control-plane"),
  new SlashCommandBuilder()
    .setName("session-new")
    .setDescription("Create a new CodexBridge session in a Discord thread")
    .addStringOption((option) =>
      option
        .setName("project")
        .setDescription("Registered project id")
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("prompt")
        .setDescription("Initial instruction for Codex")
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("title")
        .setDescription("Optional session title override")
        .setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName("session-status")
    .setDescription("Show the status of the session bound to this Discord thread"),
  new SlashCommandBuilder()
    .setName("approvals")
    .setDescription("Refresh and show pending approvals for the current session thread"),
].map((command) => command.toJSON());

const config = loadConfig();
const controlPlane = new ControlPlaneClient(config.controlPlaneBaseUrl);
const bindingStore = new DiscordBindingStore(config.statePath);
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const syncLocks = new Set<string>();
const drainLocks = new Set<string>();

let syncTimer: NodeJS.Timeout | null = null;
const UNAUTHORIZED_MESSAGE =
  "You are not authorized to use CodexBridge here. Ask the operator to add your Discord user ID to DISCORD_ALLOWED_USER_IDS.";

async function main(): Promise<void> {
  await bindingStore.load();

  client.once("ready", () => {
    void onReady();
  });

  client.on("interactionCreate", (interaction) => {
    if (interaction.isChatInputCommand()) {
      void handleChatInputCommand(interaction);
      return;
    }

    if (interaction.isButton()) {
      void handleApprovalButton(interaction);
    }
  });

  client.on("messageCreate", (message) => {
    void handleThreadReply(message);
  });

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await client.login(config.token);
}

async function onReady(): Promise<void> {
  await registerCommands();

  try {
    await controlPlane.health();
    process.stdout.write(`CodexBridge Discord bot connected to ${config.controlPlaneBaseUrl}\n`);
  } catch (error) {
    process.stderr.write(
      `Control-plane health check failed on startup: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  }

  if (!syncTimer) {
    syncTimer = setInterval(() => {
      void syncAllBindings();
    }, config.pollIntervalMs);
  }

  await syncAllBindings();

  process.stdout.write(
    `Discord bot ready as ${client.user?.tag ?? "unknown"} for guild ${config.guildId} with ${config.allowedUserIds.size} authorized user(s)\n`,
  );
}

async function registerCommands(): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(config.token);
  await rest.put(Routes.applicationGuildCommands(config.applicationId, config.guildId), {
    body: commands,
  });
}

async function handleChatInputCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  try {
    if (!(await ensureAuthorizedInteraction(interaction))) {
      return;
    }

    switch (interaction.commandName) {
      case "project-list":
        await handleProjectList(interaction);
        return;
      case "session-new":
        await handleSessionNew(interaction);
        return;
      case "session-status":
        await handleSessionStatus(interaction);
        return;
      case "approvals":
        await handleApprovals(interaction);
        return;
      default:
        return;
    }
  } catch (error) {
    await respondWithError(interaction, error);
  }
}

async function handleProjectList(interaction: ChatInputCommandInteraction): Promise<void> {
  const projects = await controlPlane.listProjects();
  await interaction.reply({
    content: renderProjectList(projects),
    flags: MessageFlags.Ephemeral,
  });
}

async function handleSessionNew(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({
    flags: MessageFlags.Ephemeral,
  });

  const projectId = interaction.options.getString("project", true);
  const prompt = interaction.options.getString("prompt", true);
  const title = interaction.options.getString("title") ?? undefined;
  const provisionalTitle = title ?? prompt;
  const threadSetup = await ensureSessionThread(bindingStore, interaction, {
    id: "pending",
    projectId,
    codexThreadId: null,
    creationKey: null,
    title: provisionalTitle,
    status: "starting",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const { thread } = threadSetup;

  let created: CreateSessionResult | null = null;
  let provisional: DiscordProvisionalSession | null = null;

  try {
    const recovered = await recoverProvisionalSession({
      interaction,
      thread,
      bindingStore,
      controlPlane,
      syncBinding,
      safeThreadSend,
    });
    if (recovered) {
      return;
    }

    const existingProvisional = bindingStore.getProvisionalSession(thread.id);
    provisional = await bindingStore.upsertProvisionalSession({
      threadId: thread.id,
      projectId,
      guildId: interaction.guildId ?? config.guildId,
      channelId: thread.parentId ?? thread.id,
      title: provisionalTitle,
      createdAt: existingProvisional?.createdAt ?? new Date().toISOString(),
      createdByBot: existingProvisional?.createdByBot ?? threadSetup.createdByBot,
      backendSessionId: null,
    });

    created = await controlPlane.createSession({
      projectId,
      prompt,
      title,
      idempotencyKey: thread.id,
    });

    await bindingStore.markProvisionalBackendSession(thread.id, created.session.id);

    if (!provisional) {
      throw new Error("CodexBridge provisional session state was not initialized.");
    }

    await bindingStore.upsertBinding(
      buildBindingRecord(bindingStore, thread, created.session, provisional),
    );
    await bindingStore.clearProvisionalSession(thread.id);

    await thread.send(renderSessionStarted({
      session: created.session,
      projectId,
      prompt,
    }));
    await syncBinding(thread.id);

    await interaction.editReply(`Created session \`${created.session.id}\` in <#${thread.id}>.`);
  } catch (error) {
    if (shouldPreserveSessionThreadOnCreateFailure(error)) {
      await safeThreadSend(
        thread,
        isRetrySameCreationKeyError(error)
          ? "CodexBridge accepted the initial work, but local recovery is still catching up. Run `/session-new` again in this same thread to recover the existing session safely."
          : "CodexBridge could not confirm whether session creation finished cleanly. Run `/session-new` again in this same thread so it can recover safely without losing the session key.",
      );
      await interaction.editReply(
        isRetrySameCreationKeyError(error)
          ? `CodexBridge is still recovering the initial session state in <#${thread.id}>. Run \`/session-new\` again in that same thread to finish binding safely.`
          : `CodexBridge could not confirm the create result for <#${thread.id}>. Run \`/session-new\` again in that same thread to recover safely without creating a duplicate session.`,
      );
      return;
    }

    if (!created) {
      await bindingStore.clearProvisionalSession(thread.id);
      if (threadSetup.createdByBot) {
        await safeDeleteThread(
          thread,
          "CodexBridge session creation failed before the backend session was bound",
        );
      }
    } else {
      await safeThreadSend(
        thread,
        `CodexBridge created backend session \`${created.session.id}\`, but Discord setup did not finish cleanly. Run \`/session-new\` in this thread again to recover the binding instead of creating a new session.`,
      );
      await interaction.editReply(
        `Backend session \`${created.session.id}\` was created, but Discord setup did not finish cleanly in <#${thread.id}>. Check the thread for recovery details.`,
      );
      return;
    }

    throw error;
  }
}

async function handleSessionStatus(interaction: ChatInputCommandInteraction): Promise<void> {
  const binding = requireBoundThread(bindingStore, interaction.channelId);
  const detail = await controlPlane.getSession(binding.sessionId);

  await interaction.reply({
    content: renderSessionStatus(detail),
    flags: MessageFlags.Ephemeral,
  });
}

async function handleApprovals(interaction: ChatInputCommandInteraction): Promise<void> {
  const binding = requireBoundThread(bindingStore, interaction.channelId);
  const detail = await controlPlane.getSession(binding.sessionId);
  await syncBinding(binding.threadId);

  const pendingApprovals = detail.approvals.filter((approval) => approval.status === "pending").length;
  await interaction.reply({
    content:
      pendingApprovals > 0
        ? `Found ${pendingApprovals} pending approval request(s) for this session.`
        : "There are no pending approvals for this session right now.",
    flags: MessageFlags.Ephemeral,
  });
}

async function handleThreadReply(message: Message): Promise<void> {
  if (message.author.bot || !message.inGuild()) {
    return;
  }

  const binding = bindingStore.getBinding(message.channelId);
  if (!binding) {
    return;
  }

  if (!isAuthorizedUser(message.author.id)) {
    await message.reply(UNAUTHORIZED_MESSAGE);
    return;
  }

  const prompt = message.content.trim();
  if (!prompt) {
    await message.reply("Text follow-ups only for now. Attachments are not wired into CodexBridge yet.");
    return;
  }

  const queuedPrompt: QueuedPromptRecord = {
    id: message.id,
    messageId: message.id,
    authorId: message.author.id,
    prompt,
    queuedAt: new Date().toISOString(),
  };

  await bindingStore.enqueuePrompt(binding.threadId, queuedPrompt);

  const submittedImmediately = await drainBindingQueue(binding.threadId);
  await message.reply(renderQueuedTurn(submittedImmediately));
}

async function handleApprovalButton(interaction: ButtonInteraction): Promise<void> {
  const parsed = parseApprovalCustomId(interaction.customId);
  if (!parsed) {
    return;
  }

  if (!(await ensureAuthorizedButtonInteraction(interaction))) {
    return;
  }

  try {
    await interaction.deferUpdate();
    const binding = bindingStore.getBinding(interaction.channelId);
    if (!binding) {
      await interaction.editReply({
        content: "This Discord thread is no longer bound to a CodexBridge session.",
        components: [],
      });
      return;
    }

    const detail = await controlPlane.getSession(binding.sessionId);
    const latestApproval = detail.approvals.find((approval) => approval.id === parsed.approvalId);
    const approvalRecord = binding.approvalMessages[parsed.approvalId] ?? null;
    const marker = approvalRecord?.marker ?? approvalMessageMarker(parsed.approvalId);
    if (!latestApproval || latestApproval.status !== "pending") {
      await interaction.editReply({
        content: latestApproval
          ? renderApprovalState({
              approval: latestApproval,
              marker,
            })
          : `Approval ${parsed.approvalId} is no longer available in the control-plane.\n\n${marker}`,
        components: [],
      });
      await bindingStore.clearApprovalMessage(binding.threadId, parsed.approvalId);
      await syncBinding(binding.threadId);
      return;
    }

    const approval = await controlPlane.resolveApproval(parsed.approvalId, parsed.resolution);
    await interaction.editReply({
      content: renderApprovalResolution({
        approval,
        resolution: parsed.resolution,
        resolverId: interaction.user.id,
        marker,
      }),
      components: [],
    });
    await bindingStore.clearApprovalMessage(binding.threadId, approval.id);

    await syncBinding(interaction.channelId);
  } catch (error) {
    process.stderr.write(
      `Failed to resolve approval ${parsed.approvalId}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({
        content: `Could not resolve approval: ${
          error instanceof Error ? error.message : String(error)
        }`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply({
      content: `Could not resolve approval: ${
        error instanceof Error ? error.message : String(error)
      }`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function syncAllBindings(): Promise<void> {
  for (const binding of bindingStore.listBindings()) {
    await syncBinding(binding.threadId);
  }
}

async function syncBinding(threadId: string): Promise<void> {
  if (syncLocks.has(threadId)) {
    return;
  }

  syncLocks.add(threadId);
  try {
    const binding = bindingStore.getBinding(threadId);
    if (!binding) {
      return;
    }

    const detail = await controlPlane.getSession(binding.sessionId);
    const channel = await client.channels.fetch(threadId);
    if (!isThreadChannel(channel)) {
      process.stderr.write(`Bound Discord channel ${threadId} is no longer a thread channel\n`);
      return;
    }

    await reconcileTurnMessages(channel, binding, detail);
    const turnReconciledBinding = bindingStore.getBinding(threadId);
    if (!turnReconciledBinding) {
      return;
    }

    await reconcileApprovalMessages(channel, turnReconciledBinding, detail);
    const approvalReconciledBinding = bindingStore.getBinding(threadId);
    if (!approvalReconciledBinding) {
      return;
    }

    await postCompletedTurns(channel, approvalReconciledBinding, detail);
    const turnPostedBinding = bindingStore.getBinding(threadId);
    if (!turnPostedBinding) {
      return;
    }

    await postPendingApprovals(channel, turnPostedBinding, detail.approvals);
    await drainBindingQueue(threadId);
  } catch (error) {
    process.stderr.write(
      `Discord sync failed for thread ${threadId}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  } finally {
    syncLocks.delete(threadId);
  }
}

async function postCompletedTurns(
  thread: AnyThreadChannel,
  binding: DiscordSessionBinding,
  detail: SessionDetail,
): Promise<void> {
  const terminalTurns = [...detail.turns]
    .sort(compareTurnOrder)
    .filter((turn) => isTerminalTurn(turn));

  for (const turn of terminalTurns) {
    const currentBinding = bindingStore.getBinding(binding.threadId);
    const existing = currentBinding?.turnMessages[turn.id];
    if (existing?.state === "posted") {
      continue;
    }

    const marker = existing?.marker ?? turnMessageMarker(turn.id);
    if (existing) {
      const lookup = await locateOutboundMessage(thread, existing);
      if (lookup.kind === "found") {
        await bindingStore.markTurnMessagePosted(binding.threadId, turn.id, marker, lookup.message.id);
        continue;
      }

      if (lookup.kind === "error" || lookup.kind === "inconclusive") {
        continue;
      }
    } else {
      await bindingStore.ensureTurnMessage(binding.threadId, turn.id, marker);
    }

    const message = await thread.send(renderTurnResult({
      session: detail.session,
      turn,
      marker,
    }));

    await bindingStore.markTurnMessagePosted(binding.threadId, turn.id, marker, message.id);
  }
}

async function postPendingApprovals(
  thread: AnyThreadChannel,
  binding: DiscordSessionBinding,
  approvals: ApprovalRecord[],
): Promise<void> {
  const pendingApprovals = approvals
    .filter((approval) => approval.status === "pending")
    .sort(compareApprovalOrder);

  for (const approval of pendingApprovals) {
    const currentBinding = bindingStore.getBinding(binding.threadId);
    const existing = currentBinding?.approvalMessages[approval.id];
    if (existing?.state === "posted") {
      continue;
    }

    const marker = existing?.marker ?? approvalMessageMarker(approval.id);
    if (existing) {
      const lookup = await locateOutboundMessage(thread, existing);
      if (lookup.kind === "found") {
        await bindingStore.markApprovalMessagePosted(
          binding.threadId,
          approval.id,
          marker,
          lookup.message.id,
        );
        continue;
      }

      if (lookup.kind === "error" || lookup.kind === "inconclusive") {
        continue;
      }
    } else {
      await bindingStore.ensureApprovalMessage(binding.threadId, approval.id, marker);
    }

    const message = await thread.send({
      content: renderApprovalRequest({
        session: {
          id: binding.sessionId,
          projectId: binding.projectId,
          codexThreadId: null,
          creationKey: null,
          title: binding.title,
          status: "waiting_for_approval",
          createdAt: binding.createdAt,
          updatedAt: binding.createdAt,
        },
        approval,
        marker,
      }),
      components: [buildApprovalRow(approval.id, approval.kind)],
    });

    await bindingStore.markApprovalMessagePosted(binding.threadId, approval.id, marker, message.id);
  }
}

async function reconcileApprovalMessages(
  thread: AnyThreadChannel,
  binding: DiscordSessionBinding,
  detail: SessionDetail,
): Promise<void> {
  const approvalsById = new Map(detail.approvals.map((approval) => [approval.id, approval]));

  for (const [approvalId, record] of Object.entries(binding.approvalMessages)) {
    const approval = approvalsById.get(approvalId);
    const lookup = await locateOutboundMessage(thread, record);
    if (approval?.status === "pending") {
      if (lookup.kind === "found") {
        if (record.state !== "posted" || record.messageId !== lookup.message.id) {
          await bindingStore.markApprovalMessagePosted(
            binding.threadId,
            approvalId,
            record.marker,
            lookup.message.id,
          );
        }
      } else if (lookup.kind === "missing") {
        await bindingStore.markApprovalMessagePendingSend(
          binding.threadId,
          approvalId,
          record.marker,
        );
      } else if (lookup.kind === "inconclusive") {
        await bindingStore.markApprovalMessagePendingReconcile(
          binding.threadId,
          approvalId,
          record.marker,
        );
      }

      continue;
    }

    if (lookup.kind === "error" || lookup.kind === "inconclusive") {
      await bindingStore.markApprovalMessagePendingReconcile(
        binding.threadId,
        approvalId,
        record.marker,
      );
      continue;
    }

    if (lookup.kind === "missing") {
      await bindingStore.clearApprovalMessage(binding.threadId, approvalId);
      continue;
    }

    await bindingStore.markApprovalMessagePendingReconcile(
      binding.threadId,
      approvalId,
      record.marker,
    );
    const editResult = await safeEditMessage(lookup.message, {
      content: approval
        ? renderApprovalState({
            approval,
            marker: record.marker,
          })
        : `Approval ${approvalId} is no longer available in the control-plane.\n\n${record.marker}`,
      components: [],
    });
    if (editResult === "edited" || editResult === "missing") {
      await bindingStore.clearApprovalMessage(binding.threadId, approvalId);
    }
  }
}

async function drainBindingQueue(threadId: string): Promise<boolean> {
  if (drainLocks.has(threadId)) {
    return false;
  }

  drainLocks.add(threadId);
  try {
    const binding = bindingStore.getBinding(threadId);
    if (!binding) {
      return false;
    }

    if (binding.queue.length === 0) {
      return false;
    }

    const detail = await controlPlane.getSession(binding.sessionId);
    if (detail.turns.some(isActiveTurn) || detail.approvals.some((approval) => approval.status === "pending")) {
      return false;
    }

    const nextPrompt = binding.queue[0];
    if (!nextPrompt) {
      return false;
    }

    const submission = await controlPlane.appendTurn(
      binding.sessionId,
      nextPrompt.prompt,
      nextPrompt.messageId,
    );
    if (submission.durable && isSafeQueuedPromptOutcome(submission.outcome)) {
      await bindingStore.removeQueuedPrompt(threadId, nextPrompt.id);
      return true;
    }

    return false;
  } catch (error) {
    process.stderr.write(
      `Failed to drain queued prompts for thread ${threadId}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return false;
  } finally {
    drainLocks.delete(threadId);
  }
}

async function reconcileTurnMessages(
  thread: AnyThreadChannel,
  binding: DiscordSessionBinding,
  detail: SessionDetail,
): Promise<void> {
  const turnsById = new Map(detail.turns.map((turn) => [turn.id, turn]));

  for (const [turnId, record] of Object.entries(binding.turnMessages)) {
    if (record.legacy) {
      continue;
    }

    const turn = turnsById.get(turnId);
    if (!turn || !isTerminalTurn(turn)) {
      continue;
    }

    const lookup = await locateOutboundMessage(thread, record);
    if (lookup.kind === "found") {
      if (record.state !== "posted" || record.messageId !== lookup.message.id) {
        await bindingStore.markTurnMessagePosted(
          binding.threadId,
          turnId,
          record.marker,
          lookup.message.id,
        );
      }
      continue;
    }

    if (lookup.kind === "inconclusive") {
      continue;
    }

    if (lookup.kind === "missing" && record.state === "posted") {
      await bindingStore.markTurnMessagePendingSend(binding.threadId, turnId, record.marker);
    }
  }
}

function buildApprovalRow(approvalId: string, kind: ApprovalRecord["kind"]) {
  const components: ButtonBuilder[] = [];

  if (approvalSupportsPositiveResolution(kind)) {
    components.push(
      new ButtonBuilder()
        .setCustomId(approvalCustomId(approvalId, "approve-once"))
        .setLabel("Approve once")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(approvalCustomId(approvalId, "approve-session"))
        .setLabel("Approve for session")
        .setStyle(ButtonStyle.Primary),
    );
  }

  components.push(
    new ButtonBuilder()
      .setCustomId(approvalCustomId(approvalId, "deny"))
      .setLabel("Deny")
      .setStyle(ButtonStyle.Danger),
  );

  if (approvalSupportsCancelResolution(kind)) {
    components.push(
      new ButtonBuilder()
        .setCustomId(approvalCustomId(approvalId, "cancel"))
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    );
  }

  return new ActionRowBuilder<ButtonBuilder>().addComponents(...components);
}

async function respondWithError(
  interaction: ChatInputCommandInteraction,
  error: unknown,
): Promise<void> {
  const content = `CodexBridge error: ${error instanceof Error ? error.message : String(error)}`;

  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(content);
    return;
  }

  await interaction.reply({
    content,
    flags: MessageFlags.Ephemeral,
  });
}

async function ensureAuthorizedInteraction(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (isAuthorizedUser(interaction.user.id)) {
    return true;
  }

  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(UNAUTHORIZED_MESSAGE);
    return false;
  }

  await interaction.reply({
    content: UNAUTHORIZED_MESSAGE,
    flags: MessageFlags.Ephemeral,
  });
  return false;
}

async function ensureAuthorizedButtonInteraction(
  interaction: ButtonInteraction,
): Promise<boolean> {
  if (isAuthorizedUser(interaction.user.id)) {
    return true;
  }

  if (interaction.deferred || interaction.replied) {
    await interaction.followUp({
      content: UNAUTHORIZED_MESSAGE,
      flags: MessageFlags.Ephemeral,
    });
    return false;
  }

  await interaction.reply({
    content: UNAUTHORIZED_MESSAGE,
    flags: MessageFlags.Ephemeral,
  });
  return false;
}

function isAuthorizedUser(userId: string): boolean {
  return config.allowedUserIds.has(userId);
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

function isTerminalTurn(turn: TurnRecord): boolean {
  return turn.status === "completed" || turn.status === "failed" || turn.status === "cancelled";
}

function isActiveTurn(turn: TurnRecord): boolean {
  return turn.status === "queued" || turn.status === "running" || turn.status === "waiting_for_approval";
}

function isSafeQueuedPromptOutcome(outcome: ControlPlaneOperationOutcome): boolean {
  return outcome === "accepted_new" || outcome === "reused_existing";
}

function compareTurnOrder(left: TurnRecord, right: TurnRecord): number {
  return left.createdAt.localeCompare(right.createdAt);
}

function compareApprovalOrder(left: ApprovalRecord, right: ApprovalRecord): number {
  return left.createdAt.localeCompare(right.createdAt);
}

async function shutdown(signal: string): Promise<void> {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }

  process.stdout.write(`Shutting down Discord bot on ${signal}\n`);
  client.destroy();
  process.exit(0);
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
