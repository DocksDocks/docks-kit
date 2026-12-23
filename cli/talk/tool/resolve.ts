import { Effect } from "effect";

import type { Target } from "../transport/request";
import { literal } from "./attachments";
import {
  type ListedPeer,
  type PeerTransport,
  type SessionRow,
  type TalkToolFailed,
  type ToolContext,
  fail,
  isOwn,
  knowing,
  transportCall,
} from "./context";
import type { ResolvedTarget } from "./contracts";
import {
  type Candidate,
  type ProbeResult,
  type Selector,
  decideTo,
  describeCandidates,
  describePeers,
  matchTo,
  probeState,
  resolveInstance,
} from "./targets";

export const listPeers = (
  transport: PeerTransport,
  signal?: AbortSignal,
): Effect.Effect<ReadonlyArray<ListedPeer>, TalkToolFailed> =>
  transportCall("the listing", () => transport.list(signal)).pipe(
    Effect.flatMap((answer) => {
      if (answer._tag === "Listed") return Effect.succeed(answer.peers);
      const diagnostic = `the registry could not be listed: ${answer.reason}`;
      return fail(`talk: ${diagnostic}`, { diagnostic });
    }),
  );

export const probeAll = (
  context: ToolContext,
  peers: ReadonlyArray<ListedPeer>,
  signal?: AbortSignal,
  hostErrors?: Array<string>,
): Effect.Effect<ReadonlyArray<Candidate<ListedPeer>>, TalkToolFailed> =>
  transportCall("the probes", () =>
    context.transport.probeAll(
      peers.map(({ instanceId, sessionId }) => ({ instanceId, sessionId })),
      signal,
      (_target, reason) => {
        hostErrors?.push(reason);
      },
    ),
  ).pipe(
    Effect.flatMap((results) =>
      results.length === peers.length
        ? Effect.succeed(
            peers.flatMap((peer, index): ReadonlyArray<Candidate<ListedPeer>> => {
              const probe = results[index];
              return probe === undefined ? [] : [{ peer, probe }];
            }),
          )
        : fail(`talk: the probes gave ${results.length} results for ${peers.length} sessions.`),
    ),
  );

export const listSessions = Effect.fnUntraced(function* (
  context: ToolContext,
  signal?: AbortSignal,
): Effect.fn.Return<ReadonlyArray<SessionRow>, TalkToolFailed> {
  const publish = context.snapshot?.();
  const candidates = yield* probeAll(context, yield* listPeers(context.transport, signal), signal);
  const rows = candidates
    .filter((candidate) => probeState(candidate.probe) !== "ended")
    .map(({ peer, probe }) => ({
      instanceId: peer.instanceId,
      sessionId: peer.sessionId,
      name: peer.name,
      cwd: peer.cwd,
      own: isOwn(context.self, peer),
      probe,
    }));
  publish?.(rows);
  return rows;
});

const NO_TARGET = "talk: the action needs a target.";

export const checkInstanceProbe = (
  instanceId: string,
  target: Target,
  listed: ListedPeer | undefined,
  probe: ProbeResult | undefined,
  host: { readonly diagnostic?: string },
): Effect.Effect<ResolvedTarget, TalkToolFailed> => {
  if (probe === "not-live")
    return fail(`talk: the instance ${instanceId} is not live (not-live). Nothing was sent.`, {
      instanceId,
      outcome: "not-live",
      cleanMessage: true,
      ...host,
    });
  if (probe !== "ok")
    return fail(
      `talk: the instance ${instanceId} did not answer a probe (${probe ?? "no result"}). Nothing was sent. Check that session, then run the action list again.`,
      {
        instanceId,
        ...(probe === undefined ? {} : { outcome: probe }),
        cleanMessage: true,
        ...host,
      },
    );
  return Effect.succeed({ target, name: listed?.name, cwd: listed?.cwd });
};

export const decideToCandidates = (
  to: string,
  candidates: ReadonlyArray<Candidate<ListedPeer>>,
  sole: string | undefined,
  host: { readonly diagnostic?: string },
): Effect.Effect<ResolvedTarget, TalkToolFailed> => {
  const decision = decideTo(candidates);
  let result: Effect.Effect<ResolvedTarget, TalkToolFailed>;
  switch (decision._tag) {
    case "Target":
      result = Effect.succeed({
        target: { instanceId: decision.peer.instanceId, sessionId: decision.peer.sessionId },
        name: decision.peer.name,
        cwd: decision.peer.cwd,
      });
      break;
    case "NotFound":
      result = fail(`talk: no listed session matches ${literal(to)} (not-found).`, {
        outcome: "not-found",
      });
      break;
    case "NotLive":
      result = fail(
        `talk: ${literal(to)} is not live (not-live). Candidates:\n${describeCandidates(candidates)}`,
        { outcome: "not-live", ...(sole === undefined ? {} : { instanceId: sole }) },
      );
      break;
    case "Ambiguous": {
      const rows = describeCandidates(candidates);
      const answered = candidates.filter(({ probe }) => probeState(probe) === "answered");
      const unended = candidates.filter(({ probe }) => probeState(probe) !== "ended");
      const [only] = unended;
      const classified =
        answered.length >= 2
          ? { ambiguous: true as const }
          : unended.length === 1 && only !== undefined
            ? { unanswered: rows, instanceId: only.peer.instanceId, outcome: only.probe }
            : { unanswered: rows };
      const advice =
        answered.length === 0
          ? "None of them answered a probe: check these sessions, then run the action list again:"
          : "Use instance with one full instance id:";
      result = fail(
        `talk: ${literal(to)} does not name exactly one live session. Nothing was sent. ${advice}\n${rows}`,
        { ...classified, ...host },
      );
      break;
    }
  }
  return result;
};

export const resolveTarget = Effect.fnUntraced(function* (
  context: ToolContext,
  selector: Selector,
  signal: AbortSignal | undefined = context.signal,
): Effect.fn.Return<ResolvedTarget, TalkToolFailed> {
  let resolved: ResolvedTarget;
  switch (selector._tag) {
    case "None":
    case "Group":
    case "Folder":
      return yield* fail(NO_TARGET);
    case "Instance": {
      const { instanceId } = selector;
      const answer = yield* transportCall("the listing", () => context.transport.list(signal)).pipe(
        Effect.mapError(knowing(instanceId)),
      );
      const listing = answer._tag === "Listed" ? answer.peers : [];
      const kept = yield* transportCall("the instance lookup", () =>
        context.transport.known(instanceId, signal),
      ).pipe(Effect.mapError(knowing(instanceId)));
      const resolution = resolveInstance(instanceId, listing, kept === undefined ? [] : [kept]);
      if (resolution._tag === "NotFound")
        return yield* answer._tag === "ListFailed"
          ? fail(
              `talk: the registry could not be listed (${answer.reason}), and this process kept no entry of the instance ${instanceId}. Nothing was sent.`,
              { instanceId, diagnostic: `the registry could not be listed: ${answer.reason}` },
            )
          : fail(
              `talk: this process never saw the instance ${instanceId} (not-found). Run the action list.`,
              { instanceId, outcome: "not-found" },
            );
      const hostErrors: Array<string> = [];
      const [probe] = yield* transportCall("the probe", () =>
        context.transport.probeAll([resolution.target], signal, (_pair, reason) => {
          hostErrors.push(reason);
        }),
      ).pipe(Effect.mapError(knowing(instanceId)));
      const host = hostErrors.length === 0 ? {} : { diagnostic: hostErrors.join("; ") };
      const listed = listing.find((peer) => peer.instanceId === instanceId);
      resolved = yield* checkInstanceProbe(instanceId, resolution.target, listed, probe, host);
      break;
    }
    case "To": {
      const { to } = selector;
      const match = matchTo(yield* listPeers(context.transport, signal), to);
      if (match._tag === "NoMatch")
        return yield* fail(
          `talk: no listed session matches ${literal(to)} (not-found). Run the action list.`,
          { outcome: "not-found" },
        );
      if (match._tag === "AmbiguousPrefix")
        return yield* fail(
          `talk: ${literal(to)} starts more than one session id. Nothing was sent. Candidates:\n${describePeers(match.peers)}`,
          { ambiguous: true },
        );
      const hostErrors: Array<string> = [];
      const sole = match.peers.length === 1 ? match.peers[0]?.instanceId : undefined;
      const candidates = yield* probeAll(context, match.peers, signal, hostErrors).pipe(
        Effect.mapError(knowing(sole)),
      );
      const host = hostErrors.length === 0 ? {} : { diagnostic: hostErrors.join("; ") };
      resolved = yield* decideToCandidates(to, candidates, sole, host);
      break;
    }
  }
  return resolved;
});
