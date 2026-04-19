import type {
  ApprovalRecord,
  ProjectRecord,
  SessionRecord,
  TurnRecord,
} from "@codex-bridge/domain";

const DISCORD_MESSAGE_LIMIT = 1900;

export function renderProjectList(projects: ProjectRecord[]): string {
  if (projects.length === 0) {
    return "No projects are registered in the control-plane yet.";
  }

  return truncateForDiscord(
    [
      "Available projects:",
      ...projects.map((project) => `- ${project.id}: ${project.name} (${project.rootPath})`),
    ].join("\n"),
  );
}

export function renderSessionStarted(
  input: { session: SessionRecord; projectId: string; prompt: string },
): string {
  return truncateForDiscord(
    [
      "CodexBridge session started.",
      `Session: ${input.session.id}`,
      `Project: ${input.projectId}`,
      `Title: ${input.session.title}`,
      "",
      "Initial prompt:",
      trimInline(input.prompt, 700),
    ].join("\n"),
  );
}

export function renderSessionStatus(input: {
  session: SessionRecord;
  turns: TurnRecord[];
  approvals: ApprovalRecord[];
}): string {
  const latestTurn = [...input.turns].sort(compareByCreatedAt).at(-1) ?? null;
  const pendingApprovals = input.approvals.filter((approval) => approval.status === "pending").length;

  return truncateForDiscord(
    [
      `Session: ${input.session.id}`,
      `Title: ${input.session.title}`,
      `Status: ${input.session.status}`,
      `Turns: ${input.turns.length}`,
      `Pending approvals: ${pendingApprovals}`,
      latestTurn ? `Latest turn: ${latestTurn.status}` : "Latest turn: none",
    ].join("\n"),
  );
}

export function turnMessageMarker(turnId: string): string {
  return `||codexbridge:turn:${turnId}||`;
}

export function approvalMessageMarker(approvalId: string): string {
  return `||codexbridge:approval:${approvalId}||`;
}

export function renderTurnResult(input: {
  session: SessionRecord;
  turn: TurnRecord;
  marker?: string;
}): string {
  const header =
    input.turn.status === "completed"
      ? "Turn completed."
      : input.turn.status === "failed"
        ? "Turn failed."
        : "Turn finished.";

  const body =
    input.turn.assistantText.trim() ||
    input.turn.errorMessage ||
    "(No assistant text was returned for this turn.)";

  return withOutboundMarker(
    [
      header,
      `Session: ${input.session.title}`,
      `Turn: ${input.turn.id}`,
      "",
      body,
    ].join("\n"),
    input.marker,
  );
}

export function renderApprovalRequest(
  input: { session: SessionRecord; approval: ApprovalRecord; marker?: string },
): string {
  const actionHint = approvalSupportsPositiveResolution(input.approval.kind)
    ? "Choose how to continue with the buttons below."
    : approvalSupportsCancelResolution(input.approval.kind)
      ? "This request type needs richer input than Discord currently provides. You can deny or cancel it here."
      : "This request type needs richer input than Discord currently provides. You can deny it here.";

  return withOutboundMarker(
    [
      "Approval required.",
      `Session: ${input.session.title}`,
      `Kind: ${input.approval.kind}`,
      input.approval.reason ? `Reason: ${input.approval.reason}` : "Reason: not provided",
      "",
      actionHint,
    ].join("\n"),
    input.marker,
  );
}

export function renderApprovalResolution(
  input: { approval: ApprovalRecord; resolution: string; resolverId: string; marker?: string },
): string {
  return withOutboundMarker(
    [
      "Approval resolved.",
      `Kind: ${input.approval.kind}`,
      `Resolution: ${input.resolution}`,
      `By: <@${input.resolverId}>`,
    ].join("\n"),
    input.marker,
  );
}

export function renderApprovalState(input: {
  approval: ApprovalRecord;
  heading?: string;
  note?: string;
  marker?: string;
}): string {
  const lines = [
    input.heading ?? "Approval no longer pending.",
    `Kind: ${input.approval.kind}`,
    `Status: ${input.approval.status}`,
  ];

  if (input.approval.reason) {
    lines.push(`Reason: ${input.approval.reason}`);
  }

  if (input.note) {
    lines.push("", input.note);
  }

  return withOutboundMarker(lines.join("\n"), input.marker);
}

export function renderQueuedTurn(submittedImmediately: boolean): string {
  return submittedImmediately
    ? "Submitted this reply to CodexBridge."
    : "Queued this reply. It will be sent after the current turn or approval block finishes.";
}

export function approvalCustomId(
  approvalId: string,
  resolution: "approve-once" | "approve-session" | "deny" | "cancel",
): string {
  return `approval:${approvalId}:${resolution}`;
}

export function parseApprovalCustomId(
  value: string,
): { approvalId: string; resolution: "approve-once" | "approve-session" | "deny" | "cancel" } | null {
  const [prefix, approvalId, resolution] = value.split(":");
  if (
    prefix !== "approval" ||
    !approvalId ||
    (resolution !== "approve-once" &&
      resolution !== "approve-session" &&
      resolution !== "deny" &&
      resolution !== "cancel")
  ) {
    return null;
  }

  return {
    approvalId,
    resolution,
  };
}

export function makeThreadName(title: string): string {
  const sanitized = title.replace(/\s+/g, " ").trim();
  if (sanitized.length === 0) {
    return "codex-session";
  }

  return sanitized.length > 90 ? `${sanitized.slice(0, 87)}...` : sanitized;
}

export function approvalSupportsPositiveResolution(kind: ApprovalRecord["kind"]): boolean {
  return (
    kind === "command_execution" ||
    kind === "file_change" ||
    kind === "exec_command" ||
    kind === "apply_patch" ||
    kind === "permissions"
  );
}

export function approvalSupportsCancelResolution(kind: ApprovalRecord["kind"]): boolean {
  return (
    kind === "command_execution" ||
    kind === "file_change" ||
    kind === "exec_command" ||
    kind === "apply_patch" ||
    kind === "mcp_elicitation"
  );
}

function truncateForDiscord(value: string): string {
  return truncateBodyForDiscord(value, DISCORD_MESSAGE_LIMIT);
}

function truncateBodyForDiscord(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }

  return `${value.slice(0, limit - 15)}\n\n[truncated]`;
}

function withOutboundMarker(value: string, marker?: string): string {
  if (!marker) {
    return truncateForDiscord(value);
  }

  const markerPrefix = `${marker}\n`;
  const availableBodyLength = DISCORD_MESSAGE_LIMIT - markerPrefix.length;
  if (availableBodyLength <= 0) {
    return marker.slice(0, DISCORD_MESSAGE_LIMIT);
  }

  return `${markerPrefix}${truncateBodyForDiscord(value, availableBodyLength)}`;
}

function trimInline(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function compareByCreatedAt<T extends { createdAt: string }>(left: T, right: T): number {
  return left.createdAt.localeCompare(right.createdAt);
}
