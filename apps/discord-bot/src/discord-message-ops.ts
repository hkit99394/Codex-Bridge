import {
  ActionRowBuilder,
  ButtonBuilder,
  type AnyThreadChannel,
  type Message,
} from "discord.js";

import type {
  DiscordApprovalMessageRecord,
  DiscordTurnMessageRecord,
} from "./binding-store.js";

const MESSAGE_MARKER_SCAN_PAGE_SIZE = 100;
const MESSAGE_MARKER_SCAN_MAX_MESSAGES = 500;

type MessageLookupResult =
  | { kind: "found"; message: Message }
  | { kind: "missing" }
  | { kind: "inconclusive" }
  | { kind: "error"; error: unknown };

type MessageEditResult = "edited" | "missing" | "error";

export async function locateOutboundMessage(
  thread: AnyThreadChannel,
  record: DiscordTurnMessageRecord | DiscordApprovalMessageRecord,
): Promise<MessageLookupResult> {
  if (record.messageId) {
    const byId = await fetchThreadMessage(thread, record.messageId);
    if (byId.kind === "found" || byId.kind === "error") {
      return byId;
    }
  }

  return findThreadMessageByMarker(thread, record.marker);
}

export async function safeEditMessage(
  message: Message,
  input: {
    content: string;
    components: ActionRowBuilder<ButtonBuilder>[];
  },
): Promise<MessageEditResult> {
  try {
    await message.edit(input);
    return "edited";
  } catch (error) {
    if (isUnknownDiscordMessageError(error)) {
      return "missing";
    }

    process.stderr.write(
      `Failed to edit Discord message ${message.id}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return "error";
  }
}

export async function safeThreadSend(
  thread: AnyThreadChannel,
  content: string,
): Promise<void> {
  try {
    await thread.send(content);
  } catch (error) {
    process.stderr.write(
      `Failed to send Discord recovery message in thread ${thread.id}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  }
}

export async function safeDeleteThread(
  thread: AnyThreadChannel,
  reason: string,
): Promise<void> {
  try {
    await thread.delete(reason);
  } catch (error) {
    process.stderr.write(
      `Failed to delete provisional Discord thread ${thread.id}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  }
}

async function fetchThreadMessage(
  thread: AnyThreadChannel,
  messageId: string,
): Promise<MessageLookupResult> {
  try {
    const message = await thread.messages.fetch(messageId);
    return {
      kind: "found",
      message,
    };
  } catch (error) {
    if (isUnknownDiscordMessageError(error)) {
      return {
        kind: "missing",
      };
    }

    process.stderr.write(
      `Failed to fetch Discord message ${messageId}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return {
      kind: "error",
      error,
    };
  }
}

async function findThreadMessageByMarker(
  thread: AnyThreadChannel,
  marker: string,
): Promise<MessageLookupResult> {
  try {
    let before: string | undefined;
    let scanned = 0;

    while (scanned < MESSAGE_MARKER_SCAN_MAX_MESSAGES) {
      const batchSize = Math.min(
        MESSAGE_MARKER_SCAN_PAGE_SIZE,
        MESSAGE_MARKER_SCAN_MAX_MESSAGES - scanned,
      );
      const messages = await thread.messages.fetch({
        limit: batchSize,
        ...(before ? { before } : {}),
      });
      const match = messages.find((message) => message.content.includes(marker));
      if (match) {
        return {
          kind: "found",
          message: match,
        };
      }

      scanned += messages.size;
      const oldestMessage = messages.last();
      if (messages.size < batchSize || !oldestMessage) {
        return {
          kind: "missing",
        };
      }

      before = oldestMessage.id;
    }

    return {
      kind: "inconclusive",
    };
  } catch (error) {
    process.stderr.write(
      `Failed to scan Discord thread ${thread.id} for outbound marker ${marker}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return {
      kind: "error",
      error,
    };
  }
}

function isUnknownDiscordMessageError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 10008
  );
}
