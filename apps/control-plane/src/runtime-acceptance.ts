import type {
  ControlPlaneState,
  SessionRecord,
  TurnRecord,
} from "@codex-bridge/domain";

import type { AcceptanceRecord } from "./store.js";

export type KeyedAttemptResolution<T> =
  | {
      status: "reusable";
      value: T;
    }
  | {
      status: "retryable";
      value: T | null;
    }
  | {
      status: "blocked_pending_recovery";
    };

type AcceptanceLedgerAttemptDisposition =
  | {
      status: "terminal_reusable";
      record: AcceptanceRecord;
    }
  | {
      status: "terminal_non_reusable";
      record: AcceptanceRecord;
    }
  | {
      status: "accepted_terminal_state_unknown_blocked";
      record: AcceptanceRecord;
    }
  | {
      status: "accepted_terminal_state_unknown_retryable";
      record: AcceptanceRecord;
    };

export function resolveSessionCreationAttempt(
  state: ControlPlaneState,
  acceptanceRecords: AcceptanceRecord[],
  creationKey: string,
): KeyedAttemptResolution<{ session: SessionRecord; turn: TurnRecord }> {
  if (hasBlockedPendingRecoverySessionStartAcceptance(state, acceptanceRecords, creationKey)) {
    return {
      status: "blocked_pending_recovery",
    };
  }

  const attempts = [...state.sessions]
    .filter((entry) => (entry.creationKey ?? null) === creationKey)
    .map((session) => ({
      session,
      turn: findInitialTurn(state.turns, session.id),
    }))
    .sort((left, right) =>
      (right.turn?.createdAt ?? right.session.createdAt).localeCompare(
        left.turn?.createdAt ?? left.session.createdAt,
      ),
    );

  for (const attempt of attempts) {
    if (!attempt.turn) {
      if (isAmbiguousSessionStartAttempt(attempt.session, null)) {
        return {
          status: "blocked_pending_recovery",
        };
      }
      continue;
    }

    if (isAmbiguousSessionStartAttempt(attempt.session, attempt.turn)) {
      return {
        status: "blocked_pending_recovery",
      };
    }

    if (!isDurablyAcceptedTurnForReuseBoundary(attempt.session, attempt.turn)) {
      continue;
    }

    if (acceptedTurnDisposition(attempt.turn) === "accepted_reusable") {
      return {
        status: "reusable",
        value: {
          session: attempt.session,
          turn: attempt.turn,
        },
      };
    }

    return {
      status: "retryable",
      value: {
        session: attempt.session,
        turn: attempt.turn,
      },
    };
  }

  return {
    status: "retryable",
    value: null,
  };
}

export function resolveTurnIdempotencyAttempt(
  state: ControlPlaneState,
  acceptanceRecords: AcceptanceRecord[],
  sessionId: string,
  idempotencyKey: string,
): KeyedAttemptResolution<{ turn: TurnRecord }> {
  if (hasBlockedPendingRecoveryTurnStartAcceptance(state, acceptanceRecords, sessionId, idempotencyKey)) {
    return {
      status: "blocked_pending_recovery",
    };
  }

  const turns = [...state.turns]
    .filter(
      (entry) =>
        entry.sessionId === sessionId &&
        (entry.idempotencyKey ?? null) === idempotencyKey,
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));

  for (const turn of turns) {
    const session = state.sessions.find((entry) => entry.id === turn.sessionId);
    if (!session) {
      continue;
    }

    if (isAmbiguousTurnStartAttempt(turn)) {
      return {
        status: "blocked_pending_recovery",
      };
    }

    if (!isDurablyAcceptedTurnForReuseBoundary(session, turn)) {
      continue;
    }

    if (acceptedTurnDisposition(turn) === "accepted_reusable") {
      return {
        status: "reusable",
        value: {
          turn,
        },
      };
    }

    return {
      status: "retryable",
      value: {
        turn,
      },
    };
  }

  return {
    status: "retryable",
    value: null,
  };
}

export function findInitialTurn(turns: TurnRecord[], sessionId: string): TurnRecord | null {
  return (
    [...turns]
      .filter((entry) => entry.sessionId === sessionId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .at(0) ?? null
  );
}

export function isAcceptedRecordDurable(state: ControlPlaneState, record: AcceptanceRecord): boolean {
  const session = state.sessions.find((entry) => entry.id === record.sessionId);
  const turn = state.turns.find((entry) => entry.id === record.turnId);
  if (!session || !turn) {
    return false;
  }

  if (!isAcceptedTurn(turn)) {
    return false;
  }

  return (
    session.codexThreadId === record.codexThreadId &&
    turn.codexTurnId === record.codexTurnId
  );
}

export function isDurablyAcceptedTurnForReuseBoundary(session: SessionRecord, turn: TurnRecord): boolean {
  return session.codexThreadId !== null && turn.codexTurnId !== null;
}

function hasBlockedPendingRecoverySessionStartAcceptance(
  state: ControlPlaneState,
  records: AcceptanceRecord[],
  creationKey: string,
): boolean {
  return matchingSessionStartAcceptances(records, creationKey).some(
    (record) =>
      classifyAcceptanceLedgerAttempt(record, findLedgerBackedTurn(state.turns, record)).status ===
      "accepted_terminal_state_unknown_blocked",
  );
}

function hasBlockedPendingRecoveryTurnStartAcceptance(
  state: ControlPlaneState,
  records: AcceptanceRecord[],
  sessionId: string,
  idempotencyKey: string,
): boolean {
  return matchingTurnStartAcceptances(records, sessionId, idempotencyKey).some(
    (record) =>
      classifyAcceptanceLedgerAttempt(record, findLedgerBackedTurn(state.turns, record)).status ===
      "accepted_terminal_state_unknown_blocked",
  );
}

function matchingSessionStartAcceptances(
  records: AcceptanceRecord[],
  creationKey: string,
): AcceptanceRecord[] {
  return records.filter(
    (record) =>
      record.kind === "session_start" &&
      record.creationKey === creationKey,
  );
}

function matchingTurnStartAcceptances(
  records: AcceptanceRecord[],
  sessionId: string,
  idempotencyKey: string,
): AcceptanceRecord[] {
  return records.filter(
    (record) =>
      record.kind === "turn_start" &&
      record.sessionId === sessionId &&
      record.idempotencyKey === idempotencyKey,
  );
}

function classifyAcceptanceLedgerAttempt(
  record: AcceptanceRecord,
  turn: TurnRecord | null,
): AcceptanceLedgerAttemptDisposition {
  if (record.finalTurnStatus === null) {
    if (turn?.recoveryProvenance === "main_state_active_at_restart") {
      return {
        status: "accepted_terminal_state_unknown_retryable",
        record,
      };
    }

    return {
      status: "accepted_terminal_state_unknown_blocked",
      record,
    };
  }

  if (record.finalTurnStatus === "failed" || record.finalTurnStatus === "cancelled") {
    return {
      status: "terminal_non_reusable",
      record,
    };
  }

  return {
    status: "terminal_reusable",
    record,
  };
}

function findLedgerBackedTurn(turns: TurnRecord[], record: AcceptanceRecord): TurnRecord | null {
  return (
    turns.find((entry) => entry.id === record.turnId) ??
    (record.codexTurnId ? turns.find((entry) => entry.codexTurnId === record.codexTurnId) : null) ??
    null
  );
}

function isAmbiguousSessionStartAttempt(
  session: SessionRecord,
  turn: TurnRecord | null,
): boolean {
  if (!turn) {
    return !isTerminalSessionStatus(session.status);
  }

  return !isDurablyAcceptedTurnForReuseBoundary(session, turn) && !isTerminalTurnStatus(turn.status);
}

function isAmbiguousTurnStartAttempt(turn: TurnRecord): boolean {
  return turn.codexTurnId === null && !isTerminalTurnStatus(turn.status);
}

function isAcceptedTurn(turn: TurnRecord): boolean {
  return turn.codexTurnId !== null || turn.startedAt !== null;
}

function acceptedTurnDisposition(turn: TurnRecord): "not_accepted" | "accepted_reusable" | "accepted_non_reusable" {
  if (!isAcceptedTurn(turn)) {
    return "not_accepted";
  }

  if (turn.status === "failed" || turn.status === "cancelled") {
    return "accepted_non_reusable";
  }

  return "accepted_reusable";
}

function isTerminalSessionStatus(status: SessionRecord["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isTerminalTurnStatus(status: TurnRecord["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
