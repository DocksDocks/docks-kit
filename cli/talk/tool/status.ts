import { Effect } from "effect";

import { folderText, literal, oneLine } from "./attachments";
import {
  type SessionRow,
  type TalkToolOutcome,
  type ToolContext,
  askReceiver,
  askRows,
  isOwn,
} from "./context";
import { NO_LIVE_SESSIONS } from "./contracts";
import { formatDuration } from "./format";
import { listPeers, listSessions, probeAll } from "./resolve";
import { SHORT_SESSION_ID_LENGTH, probeState } from "./targets";

const INSTANCE_DISPLAY_LENGTH = 4;

const peerLine = (row: SessionRow): string => {
  const own = row.own ? " (this session)" : "";
  const unresolved = probeState(row.probe) === "unresolved" ? `; unresolved: ${row.probe}` : "";
  return (
    `- ${literal(row.name)} [${row.instanceId.slice(0, INSTANCE_DISPLAY_LENGTH)}]${own}: ` +
    `session ${literal(row.sessionId.slice(0, SHORT_SESSION_ID_LENGTH))}, folder ${folderText(row.cwd)}` +
    `${row.cwd === "" ? ", which a folder call cannot take; use its instance id" : ""}, ` +
    `instance ${row.instanceId}${unresolved}`
  );
};

export const runList = Effect.fnUntraced(function* (context: ToolContext) {
  const rows = yield* listSessions(context);
  const text =
    rows.length === 0
      ? NO_LIVE_SESSIONS
      : `Talk sessions (${rows.length}); use the full instance id as instance:\n` +
        rows.map(peerLine).join("\n");
  return { ok: true, text, details: { action: "list" } } satisfies TalkToolOutcome;
});

export const runPending = (context: ToolContext): TalkToolOutcome => {
  const asks = context.self.pending.list(askReceiver(context.self));
  return {
    ok: true,
    text:
      asks.length === 0
        ? "No ask waits for a reply from this session."
        : `Asks that wait for a reply (${asks.length}):\n${askRows(asks)}`,
    details: { action: "pending" },
  };
};

export const runStatus = Effect.fnUntraced(function* (context: ToolContext) {
  const { self } = context;
  const head = `This session: ${oneLine(self.name)} (session ${self.sessionId.slice(0, SHORT_SESSION_ID_LENGTH)}), folder ${folderText(self.cwd)}`;
  const registration =
    self.registration === undefined
      ? self.agent.main
        ? "Registration: none at the moment; talk registers this session again when it can."
        : "Registration: none; a subagent session is no talk target."
      : `Registration: instance ${self.registration.instanceId}`;
  const peers = yield* listPeers(context.transport).pipe(
    Effect.flatMap((listed) =>
      probeAll(
        context,
        listed.filter((peer) => !isOwn(self, peer)),
      ),
    ),
    Effect.map(
      (candidates) =>
        `Live peers: ${candidates.filter((candidate) => probeState(candidate.probe) === "answered").length}`,
    ),
    Effect.catchTag("TalkToolFailed", (error) =>
      Effect.succeed(`Live peers: unknown (${error.message})`),
    ),
  );
  const asks = self.pending.list(askReceiver(self));
  const pending =
    asks.length === 0 ? "Pending asks: none" : `Pending asks (${asks.length}):\n${askRows(asks)}`;
  const rows = self.queued;
  const queued = [
    `Queued messages: ${rows.length}`,
    ...rows.map(
      (row) =>
        `- from ${literal(row.sender)}, sent ${new Date(row.sentAt).toISOString()}, held for ${formatDuration(row.heldMs)}`,
    ),
    `Handed to omp and not yet seen in the session: ${self.reservationCount}`,
  ];
  return {
    ok: true,
    text: [head, registration, peers, ...queued, pending].join("\n"),
    details: { action: "status" },
  } satisfies TalkToolOutcome;
});
