import { Effect, Result, type Schema } from "effect";

import { isInstanceId, newId, targetKey } from "../shared";
import { type RequestTrace, type Target, newRequestTrace } from "../transport/request";
import { folderText, literal } from "./attachments";
import {
  ASK_ABORTED_BEFORE_SEND,
  type GroupWord,
  type ListedPeer,
  NOTHING_DELIVERED,
  NOTHING_SENT,
  OUTCOME_TEXT,
  TalkAskRequestFailed,
  TalkToolFailed,
  type TalkToolOutcome,
  type ToolContext,
  cancelStep,
  fail,
  failedCase,
  isOwn,
  knowing,
  requestFailure,
  requireMessage,
  sender,
  transportCall,
} from "./context";
import type { ResolvedTarget } from "./contracts";
import { memberName } from "./format";
import {
  type AskRoute,
  DELIVER_KIND,
  type DeliverOutcome,
  type DeliverResult,
  MAX_GROUP_MEMBERS,
  type TalkBodyInvalid,
  acceptsDelivery,
  decodeDeliverResult,
  encodeDeliverBody,
} from "./protocol";
import { checkInstanceProbe, decideToCandidates, listSessions, probeAll } from "./resolve";
import { ASK_MINUTES, type TalkParams } from "./schema";
import { ASK_TAKES_NO_NO_WAKE, NO_REPLY_ADDRESS, deliverAsk, targetEnded } from "./send";
import {
  type Candidate,
  type ProbeResult,
  type Selector,
  describePeers,
  matchTo,
  probeState,
  resolveInstance,
  sessionName,
} from "./targets";

type GroupSelector = Extract<Selector, { readonly _tag: "Group" | "Folder" }>;

type GroupMember = ResolvedTarget & { readonly name: string };

const ACKNOWLEDGED_WORD: Record<DeliverOutcome, GroupWord> = {
  delivered: "Delivered",
  queued: "Queued",
  submitted: "Submitted",
  busy: "Busy",
  "not-live": "Not live",
  "no-reply-route": "No reply route",
};

const GROUP_WORD_TEXT: Record<GroupWord, string> = {
  Delivered: OUTCOME_TEXT.delivered,
  Queued: OUTCOME_TEXT.queued,
  Submitted: OUTCOME_TEXT.submitted,
  Busy: OUTCOME_TEXT.busy,
  "Not live": OUTCOME_TEXT["not-live"],
  "No reply route": OUTCOME_TEXT["no-reply-route"],
  "Not sent": `Not sent: the request failed before the message went out. ${NOTHING_SENT}`,
  "Not delivered": `Not delivered: the message did not reach the session, or the session has no handler for it. ${NOTHING_DELIVERED}`,
  Unknown:
    "Unknown: the message went out, and no acknowledgement came. The session can still hold the message.",
};

interface GroupRow {
  readonly member: GroupMember;
  readonly messageId: string;
  readonly word: GroupWord;
  readonly accepted: boolean;
}

const NO_GROUP_REGISTRATION =
  "talk: this session has no talk registration, so it cannot send to a group: no member could answer the group. Nothing was sent. Send to each session with its own call, with to or instance.";

const GROUP_ASK_TAKES_NO_WAIT =
  "talk: a group ask does not wait, so it takes no wait: true. Nothing was sent. To wait for one reply, ask one session with to or instance.";

const GROUP_ASK_NEEDS_LATER_REPLY =
  'talk: this session runs one task and exits, so it cannot take the later replies of a group ask. Nothing was sent. Send to the group with the action "send", or ask each session with its own call.';

const entryFailure = (entry: string, error: TalkToolFailed): TalkToolFailed => {
  const reason = error.message.replace(/^talk: /u, "");
  const sent = reason.includes(NOTHING_SENT) ? "" : `${NOTHING_SENT} `;
  return new TalkToolFailed({
    message: `talk: the group entry ${literal(entry)} does not name one live session. ${sent}${reason}`,
    ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
  });
};

type MatchedGroupEntry =
  | {
      readonly kind: "Instance";
      readonly entry: string;
      readonly target: Target;
      readonly listed: ListedPeer | undefined;
    }
  | {
      readonly kind: "To";
      readonly entry: string;
      readonly peers: ReadonlyArray<ListedPeer>;
    }
  | {
      readonly kind: "Failed";
      readonly error: TalkToolFailed;
    };

const memberUnanswered = (
  member: { readonly name: string; readonly instanceId: string },
  probe: ProbeResult,
  of: string,
): Effect.Effect<never, TalkToolFailed> =>
  fail(
    `talk: the session ${literal(member.name)} (instance ${member.instanceId}) of ${of} did not answer its probe (${probe}). ${NOTHING_SENT}`,
    { instanceId: member.instanceId, outcome: probe },
  );

const groupMembers = Effect.fnUntraced(function* (
  context: ToolContext,
  selector: GroupSelector,
): Effect.fn.Return<ReadonlyArray<GroupMember>, TalkToolFailed> {
  const distinct = (members: ReadonlyArray<GroupMember>): ReadonlyArray<GroupMember> => {
    const seen = new Set<string>();
    return members.filter(({ target }) => {
      if (isOwn(context.self, target) || seen.has(target.instanceId)) return false;
      seen.add(target.instanceId);
      return true;
    });
  };
  if (selector._tag === "Group") {
    const answer = yield* transportCall("the listing", () =>
      context.transport.list(context.signal),
    );
    const listing = answer._tag === "Listed" ? answer.peers : [];
    const matched: Array<MatchedGroupEntry> = [];
    const probeTargets: Array<Target> = [];
    const seenTargets = new Set<string>();
    const queueTarget = (target: Target): void => {
      const key = targetKey(target);
      if (seenTargets.has(key)) return;
      seenTargets.add(key);
      probeTargets.push(target);
    };
    const recordFailure = (entry: string, error: TalkToolFailed): void => {
      matched.push({ kind: "Failed", error: entryFailure(entry, error) });
    };
    for (const entry of selector.entries) {
      if (isInstanceId(entry)) {
        const knownResult = yield* Effect.result(
          transportCall("the instance lookup", () =>
            context.transport.known(entry, context.signal),
          ),
        );
        if (Result.isFailure(knownResult)) {
          recordFailure(entry, knowing(entry)(knownResult.failure));
          break;
        }
        const kept = knownResult.success;
        const resolution = resolveInstance(entry, listing, kept === undefined ? [] : [kept]);
        if (resolution._tag === "NotFound") {
          recordFailure(
            entry,
            new TalkToolFailed(
              answer._tag === "ListFailed"
                ? {
                    message: `talk: the registry could not be listed (${answer.reason}), and this process kept no entry of the instance ${entry}. Nothing was sent.`,
                    instanceId: entry,
                    diagnostic: `the registry could not be listed: ${answer.reason}`,
                  }
                : {
                    message: `talk: this process never saw the instance ${entry} (not-found). Run the action list.`,
                    instanceId: entry,
                    outcome: "not-found",
                  },
            ),
          );
          break;
        }
        const listed = listing.find((peer) => peer.instanceId === entry);
        matched.push({ kind: "Instance", entry, target: resolution.target, listed });
        queueTarget(resolution.target);
        continue;
      }
      if (answer._tag === "ListFailed") {
        const diagnostic = `the registry could not be listed: ${answer.reason}`;
        recordFailure(entry, new TalkToolFailed({ message: `talk: ${diagnostic}`, diagnostic }));
        break;
      }
      const match = matchTo(listing, entry);
      if (match._tag === "NoMatch") {
        recordFailure(
          entry,
          new TalkToolFailed({
            message: `talk: no listed session matches ${literal(entry)} (not-found). Run the action list.`,
            outcome: "not-found",
          }),
        );
        break;
      }
      if (match._tag === "AmbiguousPrefix") {
        recordFailure(
          entry,
          new TalkToolFailed({
            message: `talk: ${literal(entry)} starts more than one session id. Nothing was sent. Candidates:\n${describePeers(match.peers)}`,
            ambiguous: true,
          }),
        );
        break;
      }
      matched.push({ kind: "To", entry, peers: match.peers });
      for (const peer of match.peers) {
        queueTarget({ instanceId: peer.instanceId, sessionId: peer.sessionId });
      }
    }
    const hostErrorsByKey = new Map<string, Array<string>>();
    const probeByKey = new Map<string, ProbeResult>();
    if (probeTargets.length > 0) {
      const probeResults = yield* transportCall("the probes", () =>
        context.transport.probeAll(probeTargets, context.signal, (pair, reason) => {
          const key = targetKey(pair);
          const list = hostErrorsByKey.get(key);
          if (list === undefined) hostErrorsByKey.set(key, [reason]);
          else list.push(reason);
        }),
      );
      if (probeResults.length !== probeTargets.length) {
        return yield* fail(
          `talk: the probes gave ${probeResults.length} results for ${probeTargets.length} sessions.`,
        );
      }
      for (let index = 0; index < probeTargets.length; index += 1) {
        const target = probeTargets[index];
        const probe = probeResults[index];
        if (target !== undefined && probe !== undefined) probeByKey.set(targetKey(target), probe);
      }
    }
    const resolvedMembers: Array<GroupMember> = [];
    for (const item of matched) {
      if (item.kind === "Failed") return yield* item.error;
      if (item.kind === "Instance") {
        const key = targetKey(item.target);
        const errors = hostErrorsByKey.get(key);
        const host = errors === undefined ? {} : { diagnostic: errors.join("; ") };
        const resolved = yield* checkInstanceProbe(
          item.entry,
          item.target,
          item.listed,
          probeByKey.get(key),
          host,
        ).pipe(Effect.mapError((error) => entryFailure(item.entry, error)));
        resolvedMembers.push({
          ...resolved,
          name: resolved.name ?? sessionName(undefined, resolved.target.sessionId),
        });
      } else {
        const errors: Array<string> = [];
        const candidates: Array<Candidate<ListedPeer>> = [];
        for (const peer of item.peers) {
          const key = targetKey(peer);
          const peerErrors = hostErrorsByKey.get(key);
          if (peerErrors !== undefined) errors.push(...peerErrors);
          const probe = probeByKey.get(key);
          if (probe !== undefined) candidates.push({ peer, probe });
        }
        const sole = item.peers.length === 1 ? item.peers[0]?.instanceId : undefined;
        const host = errors.length === 0 ? {} : { diagnostic: errors.join("; ") };
        const resolved = yield* decideToCandidates(item.entry, candidates, sole, host).pipe(
          Effect.mapError((error) => entryFailure(item.entry, error)),
        );
        resolvedMembers.push({
          ...resolved,
          name: resolved.name ?? sessionName(undefined, resolved.target.sessionId),
        });
      }
    }
    const members = distinct(resolvedMembers);
    if (members.length === 0)
      return yield* fail(
        `talk: the group names no session other than this session. ${NOTHING_SENT}`,
      );
    const candidates = yield* probeAll(
      context,
      members.map(({ target, name, cwd }) => ({ ...target, name, cwd: cwd ?? "" })),
      context.signal,
    );
    const silent = candidates.find(({ probe }) => probeState(probe) !== "answered");
    if (silent !== undefined)
      return yield* memberUnanswered(silent.peer, silent.probe, "the group");
    return members;
  }
  const { folder } = selector;
  const isWindowsPath = /^[A-Za-z]:[\\/]|^\\\\/u.test(folder);
  const path =
    folder.length > 1 &&
    (folder.endsWith("/") || (isWindowsPath && folder.endsWith("\\"))) &&
    !/^[A-Za-z]:[\\/]$/u.test(folder)
      ? folder.slice(0, -1)
      : folder;
  const shown = `the folder ${folderText(folder)}`;
  const listed = yield* listSessions(context, context.signal);
  const matched = listed.some((row) => row.cwd === folder) ? folder : path;
  const rows = listed.filter((row) => !row.own && row.cwd === matched);
  const silent = rows.find((row) => probeState(row.probe) !== "answered");
  const members = distinct(
    rows
      .filter((row) => probeState(row.probe) === "answered")
      .map(({ instanceId, sessionId, name, cwd }) => ({
        target: { instanceId, sessionId },
        name,
        cwd,
      })),
  );
  if (members.length > MAX_GROUP_MEMBERS)
    return yield* fail(
      `talk: the registry lists ${members.length} other live sessions for ${shown}, and a group call reaches at most ${MAX_GROUP_MEMBERS} sessions. ${NOTHING_SENT} Use group with lists of at most ${MAX_GROUP_MEMBERS} sessions.` +
        (silent === undefined
          ? ""
          : ` The session ${literal(silent.name)} (instance ${silent.instanceId}) of ${shown} also did not answer its probe (${silent.probe}).`),
    );
  if (silent !== undefined) return yield* memberUnanswered(silent, silent.probe, shown);
  if (members.length === 0)
    return yield* fail(
      `talk: the registry lists no other live session for ${shown}. ${NOTHING_SENT}`,
    );
  return members;
});

const acknowledgedRow = (
  member: GroupMember,
  messageId: string,
  outcome: DeliverOutcome,
): GroupRow => ({
  member,
  messageId,
  word: ACKNOWLEDGED_WORD[outcome],
  accepted: acceptsDelivery(outcome),
});

const failedRow = (
  member: GroupMember,
  messageId: string,
  trace: RequestTrace,
  outcome: string | undefined,
): GroupRow => ({ member, messageId, word: failedCase(trace, outcome), accepted: false });

const sendCopy = (
  context: ToolContext,
  member: GroupMember,
  messageId: string,
  json: Schema.Json,
): Effect.Effect<GroupRow> => {
  const trace = newRequestTrace();
  return transportCall("the send", () =>
    context.transport.request(member.target, DELIVER_KIND, json, undefined, undefined, trace),
  ).pipe(
    Effect.flatMap((answer): Effect.Effect<DeliverResult, TalkToolFailed | TalkBodyInvalid> =>
      answer._tag === "Failed"
        ? Effect.fail(requestFailure("the send", answer))
        : decodeDeliverResult(answer.body),
    ),
    Effect.match({
      onFailure: (error) =>
        failedRow(
          member,
          messageId,
          trace,
          error._tag === "TalkToolFailed" ? error.outcome : undefined,
        ),
      onSuccess: ({ outcome }) => acknowledgedRow(member, messageId, outcome),
    }),
  );
};

const askCopy = (
  context: ToolContext,
  member: GroupMember,
  askId: string,
  json: Schema.Json,
  route: typeof AskRoute.Type,
): Effect.Effect<GroupRow> => {
  const trace = newRequestTrace();
  return Effect.tryPromise({
    try: () =>
      context.asks.ask({
        agent: context.self.agent,
        wait: false,
        askId,
        target: member.target,
        timeoutMs: context.askTimeoutMs,
        signal: context.signal,
        deliver: deliverAsk(context, member.target, json, route, trace),
        ended: () => targetEnded(context, member.target),
      }),
    catch: (cause) => (cause instanceof TalkAskRequestFailed ? cause.outcome : undefined),
  }).pipe(
    Effect.match({
      onFailure: (outcome) => failedRow(member, askId, trace, outcome),
      onSuccess: (outcome) =>
        outcome._tag === "Asked" || outcome._tag === "Refused"
          ? acknowledgedRow(member, askId, outcome.result.outcome)
          : failedRow(member, askId, trace, undefined),
    }),
  );
};

const groupReport = (
  kind: "send" | "ask",
  threadId: string,
  rows: ReadonlyArray<GroupRow>,
): Effect.Effect<TalkToolOutcome, TalkToolFailed> => {
  const accepted = rows.filter((row) => row.accepted).length;
  const text = [
    `Group thread ${threadId}: ${accepted} of ${rows.length} sessions acknowledged the ${kind === "ask" ? "ask" : "message"} as accepted.`,
    ...rows.map(
      ({ member, word, messageId }) =>
        `- ${literal(member.name)} (instance ${member.target.instanceId}): ${word}, message id ${messageId}`,
    ),
    ...[...new Set(rows.map((row) => row.word))].map((word) => GROUP_WORD_TEXT[word]),
    ...rows
      .filter((row) => row.word === "Unknown")
      .map((row) => cancelStep(row.messageId, row.member)),
    ...(kind === "ask" && accepted > 0
      ? [
          `This call does not wait for the replies. For each row that reads Delivered, Queued, or Submitted, the reply comes later as a talk message with the line "Reply to ask <message id of its row>.", and only this session gets it. ` +
            `Do not send the ask again to these sessions, and go on with your work. Each of them can reply for ${ASK_MINUTES}.`,
        ]
      : []),
    ...(kind === "ask" && accepted < rows.length
      ? [
          "A session whose row does not read Delivered, Queued, or Submitted did not get the ask, or for an Unknown row talk does not know. You can ask each such session again with its own call; for an Unknown row, follow its cancel step first.",
        ]
      : []),
    `To continue this thread, use thread "${threadId}" with group, the instance ids of the rows.`,
  ].join("\n");
  if (accepted === 0) return fail(`talk: ${text}`);
  return Effect.succeed({
    ok: true,
    text,
    details: {
      action: kind,
      thread: threadId,
      members: rows.map(({ member, messageId, word }) => ({
        instanceId: member.target.instanceId,
        messageId,
        outcome: word,
      })),
    },
  });
};

export const runGroup = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: GroupSelector,
  kind: "send" | "ask",
) {
  const text = yield* requireMessage(kind, params.message);
  const { self } = context;
  if (self.registration === undefined) return yield* fail(NO_GROUP_REGISTRATION);
  const route = kind === "ask" ? context.asks.replyAddress(self.agent) : undefined;
  if (kind === "ask") {
    if (params.noWake === true) return yield* fail(ASK_TAKES_NO_NO_WAKE);
    if (params.wait === true) return yield* fail(GROUP_ASK_TAKES_NO_WAIT);
    if (!(self.agent.main && self.staysOpen)) return yield* fail(GROUP_ASK_NEEDS_LATER_REPLY);
    if (route === undefined) return yield* fail(NO_REPLY_ADDRESS);
  }
  const members = yield* groupMembers(context, selector).pipe(
    Effect.mapError((error) =>
      kind === "ask" && context.signal?.aborted === true
        ? new TalkToolFailed({ message: ASK_ABORTED_BEFORE_SEND, outcome: "aborted" })
        : error,
    ),
  );
  const thread = {
    id: selector.thread ?? newId(),
    members: [
      { instanceId: self.registration.instanceId, name: memberName(self.name) },
      ...members.map((member) => ({
        instanceId: member.target.instanceId,
        name: memberName(member.name),
      })),
    ],
  };
  const sentAt = context.clock.now();
  const copies = yield* Effect.forEach(members, (member) => {
    const messageId = newId();
    return encodeDeliverBody({
      messageId,
      from: sender(self),
      text,
      attachments: params.attachments ?? [],
      sentAt,
      noWake: kind === "ask" ? false : (params.noWake ?? false),
      cancelKey: self.cancelKey(member.target.instanceId, messageId),
      ...(route === undefined ? {} : { ask: route }),
      thread,
    }).pipe(Effect.map((json) => ({ member, messageId, json })));
  });
  const rows = yield* Effect.forEach(
    copies,
    ({ member, messageId, json }) =>
      route === undefined
        ? sendCopy(context, member, messageId, json)
        : askCopy(context, member, messageId, json, route),
    { concurrency: "unbounded" },
  );
  return yield* groupReport(kind, thread.id, rows);
});
