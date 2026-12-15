/**
 * Asks and replies of the talk tool (#250 E6): the process store of ask
 * waiters and reply addresses, which Step 4 keeps in the process singleton
 * (E12), and the pending inbound asks of one session.
 */
import { oneLine } from "./attachments";
import type { CancelTimer, TalkClock } from "./host";
import {
  type AskRoute as AskRouteSchema,
  type DeliverBody,
  type DeliverResult,
  type ReplyBody,
  type Sender as SenderSchema,
  acceptsDelivery,
} from "./protocol";
import { holdsUnlessThrows } from "../shared";
import type { Target } from "../transport/request";

type AskRoute = typeof AskRouteSchema.Type;
type Sender = typeof SenderSchema.Type;

/** The default ask timeout (#248 D2 Frames). */
export const ASK_TIMEOUT_MS = 10 * 60 * 1_000;

export const ASK_PROBE_INTERVAL_MS = 5_000;

/** The characters of text that `pending` shows for each ask (F1). */
export const PREVIEW_LENGTH = 80;

/**
 * The sweeps in a row without a beat or note that prove a binding closed. A
 * binding beats once per sweep interval, and a stall of the event loop
 * delays the sweep as much as the beat, so one missed sweep proves nothing.
 */
export const CLOSED_AFTER_SWEEPS = 3;

/** One agent session: `ctx.agent.id`, `ctx.agent.parentId`, and whether `ctx.agent.kind` is `main`. */
export interface AgentRef {
  readonly id: string;
  readonly parentId: string | undefined;
  readonly main: boolean;
}

/**
 * The registration of a main session and the check of its owning binding:
 * true while the registration is still the binding's current one. A check
 * that throws counts as false.
 */
export interface LiveRegistration {
  readonly registration: Target;
  readonly isCurrent: () => boolean;
}

/** How a waiter ended. */
type WaitResult =
  | { readonly _tag: "Replied"; readonly reply: ReplyBody }
  | { readonly _tag: "TimedOut" }
  | { readonly _tag: "NotLive" }
  | { readonly _tag: "Aborted" };

/** One ask of the `ask` action. */
interface AskRequest {
  readonly agent: AgentRef;
  readonly wait: boolean;
  /** The message id of the ask. */
  readonly askId: string;
  /** The registration that the ask goes to; only its reply completes the waiter. */
  readonly target: Target;
  /** Default `ASK_TIMEOUT_MS`. */
  readonly timeoutMs?: number | undefined;
  /** The tool `signal`: an abort ends the wait. */
  readonly signal?: AbortSignal | undefined;
  /** Sends the ask with its route; a rejection means that the request failed. */
  readonly deliver: (
    route: AskRoute,
    mayWriteBody: () => boolean,
    endsBeforeWrite: AbortSignal,
  ) => Promise<DeliverResult>;
  readonly ended: () => Promise<boolean>;
}

/**
 * The end of one ask. `result` is the receiver's acknowledgement; it is
 * undefined when the waiter ended before the acknowledgement came.
 */
export type AskOutcome =
  /** No live registration of the session or of an ancestor: nothing was sent. */
  | { readonly _tag: "NoReplyAddress" }
  /** The session already waits for a reply: nothing was sent. */
  | { readonly _tag: "WaiterBusy" }
  /** The receiver did not accept the ask: `busy`, `not-live`, or `no-reply-route`. */
  | { readonly _tag: "Refused"; readonly result: DeliverResult }
  | { readonly _tag: "Asked"; readonly result: DeliverResult }
  | {
      readonly _tag: "Replied";
      readonly result: DeliverResult | undefined;
      readonly reply: ReplyBody;
    }
  | {
      readonly _tag: "TimedOut";
      readonly result: DeliverResult | undefined;
      readonly sent: boolean;
    }
  | { readonly _tag: "NotLive"; readonly result: DeliverResult | undefined; readonly sent: boolean }
  | { readonly _tag: "AbortedBeforeSend" }
  | {
      readonly _tag: "Aborted";
      readonly result: DeliverResult | undefined;
      readonly sent: boolean;
    };

/** The process store of E6. */
export interface AskStore {
  /**
   * Records the parent of an agent session; each binding calls it at
   * `session_start` and at each `talk` call. Only an agent with a parent gets
   * a row of the agent map, because the walk of `replyAddress` reads only
   * those rows. A note also counts as a beat.
   */
  readonly noteAgent: (agent: AgentRef) => void;
  /**
   * A managed timer of the agent's binding ran. omp keeps the managed timers
   * of a suspended extension running (F13) and clears those of a closed
   * binding (F16), so the beats show that the binding is not closed. A beat
   * of an agent without a row, or of an ended one, does nothing.
   */
  readonly beat: (agentId: string) => void;
  /**
   * The binding of an agent session ended. Its row of the agent map goes
   * once no row names it as parent, and so on up the map.
   */
  readonly forgetAgent: (agentId: string) => void;
  /**
   * Forgets each agent whose binding gave no beat or note in
   * `CLOSED_AFTER_SWEEPS` sweeps in a row: omp closed that binding without a
   * `session_shutdown`, for example while the extension was suspended. A
   * binding that omp only suspended keeps its beats, so it keeps its row,
   * and a later subagent of it still finds its ancestors. The process sweep
   * calls it.
   */
  readonly sweepAgents: () => void;
  /** The number of rows of the agent map. */
  readonly ancestryRows: number;
  /** Sets the live registration of a main session. */
  readonly setRegistration: (agentId: string, live: LiveRegistration) => void;
  /** Clears the registration of a main session when it is the given one. */
  readonly clearRegistration: (agentId: string, registration: Target) => void;
  /**
   * The reply address of an ask: the session's own registration for a main
   * session, else the registration of the nearest ancestor that has one.
   * Undefined when none is kept, or when the kept one is no longer the
   * current registration of its binding.
   */
  readonly replyAddress: (agent: AgentRef) => AskRoute | undefined;
  /**
   * Sends an ask; with `wait`, waits for its reply, its timeout, or the
   * abort of its signal. A reply or an abort ends the wait also before the
   * acknowledgement; a refusal or a failed request ends it only while no
   * reply came.
   */
  readonly ask: (request: AskRequest) => Promise<AskOutcome>;
  /**
   * Completes the waiter of a reply that matches it by ask id and by the
   * registration that received the ask. False when no waiter matches.
   */
  readonly complete: (reply: ReplyBody) => boolean;
}

interface Waiter {
  readonly expected: Target;
  readonly settled: Promise<WaitResult>;
  readonly waiting: () => boolean;
  /** Ends the wait; false when it ended before. */
  readonly settle: (result: WaitResult) => boolean;
}

type Acknowledgement =
  | { readonly _tag: "Acknowledged"; readonly result: DeliverResult }
  | { readonly _tag: "RequestFailed"; readonly error: unknown };

type FirstEnd = Acknowledgement | { readonly _tag: "Waited"; readonly ended: WaitResult };

const waited = (ended: WaitResult, result: DeliverResult | undefined, sent: boolean): AskOutcome =>
  ended._tag === "Replied"
    ? { _tag: "Replied", result, reply: ended.reply }
    : { _tag: ended._tag, result, sent };

/** One row of the agent map: an agent session that has a parent. */
interface AncestryRow {
  readonly parentId: string;
  /** Missed sweeps while the binding lives; an ended row only connects its descendants to their parent. */
  missedSweeps: number | "ended";
}

export const makeAskStore = (clock: TalkClock): AskStore => {
  const rows = new Map<string, AncestryRow>();
  /** For each parent id, the number of rows that name it. A count of 0 has no key. */
  const childCounts = new Map<string, number>();
  const registrations = new Map<string, LiveRegistration>();
  const waitersByAsk = new Map<string, Waiter>();
  const waitingAgents = new Set<string>();

  const replyAddress = (agent: AgentRef): AskRoute | undefined => {
    if (agent.main) {
      const own = registrations.get(agent.id);
      return own === undefined || !holdsUnlessThrows(() => own.isCurrent())
        ? undefined
        : { origin: "main", replyTo: own.registration };
    }
    const seen = new Set<string>([agent.id]);
    let ancestor = agent.parentId;
    while (ancestor !== undefined && !seen.has(ancestor)) {
      const live = registrations.get(ancestor);
      // The nearest registration decides: a stale one gives no address, never a farther one.
      if (live !== undefined)
        return holdsUnlessThrows(() => live.isCurrent())
          ? { origin: "sub", replyTo: live.registration }
          : undefined;
      seen.add(ancestor);
      ancestor = rows.get(ancestor)?.parentId;
    }
    return undefined;
  };

  const countChild = (parentId: string, change: 1 | -1): void => {
    const count = (childCounts.get(parentId) ?? 0) + change;
    if (count > 0) childCounts.set(parentId, count);
    else childCounts.delete(parentId);
  };

  /** Drops the rows of ended agents that no row names as parent, up the map. */
  const release = (agentId: string): void => {
    let next: string | undefined = agentId;
    while (next !== undefined) {
      const row = rows.get(next);
      if (row === undefined || row.missedSweeps !== "ended" || childCounts.has(next)) return;
      rows.delete(next);
      countChild(row.parentId, -1);
      next = row.parentId;
    }
  };

  const forgetAgent = (agentId: string): void => {
    const row = rows.get(agentId);
    if (row === undefined) return;
    row.missedSweeps = "ended";
    release(agentId);
  };

  /** Registers a waiter before the ask goes out, so a fast reply finds it. */
  const begin = (request: AskRequest): Waiter => {
    const { promise: settled, resolve } = Promise.withResolvers<WaitResult>();
    let cancelTimer: CancelTimer = () => {};
    let cancelProbe: CancelTimer = () => {};
    const onAbort = (): void => {
      waiter.settle({ _tag: "Aborted" });
    };
    const waiting = (): boolean => waitersByAsk.get(request.askId) === waiter;
    const probeLater = (): void => {
      cancelProbe = clock.schedule(ASK_PROBE_INTERVAL_MS, () => {
        request.ended().then(
          (ended) => {
            if (ended) waiter.settle({ _tag: "NotLive" });
            else if (waiting()) probeLater();
          },
          () => {
            if (waiting()) probeLater();
          },
        );
      });
    };
    const waiter: Waiter = {
      expected: request.target,
      settled,
      waiting,
      settle: (result) => {
        if (!waiting()) return false;
        waitersByAsk.delete(request.askId);
        waitingAgents.delete(request.agent.id);
        cancelTimer();
        cancelProbe();
        request.signal?.removeEventListener("abort", onAbort);
        resolve(result);
        return true;
      },
    };
    waitersByAsk.set(request.askId, waiter);
    waitingAgents.add(request.agent.id);
    cancelTimer = clock.schedule(request.timeoutMs ?? ASK_TIMEOUT_MS, () => {
      waiter.settle({ _tag: "TimedOut" });
    });
    probeLater();
    request.signal?.addEventListener("abort", onAbort, { once: true });
    return waiter;
  };

  const askWithoutWait = async (request: AskRequest, route: AskRoute): Promise<AskOutcome> => {
    const body: { write: "unwritten" | "written" | "refused" } = { write: "unwritten" };
    const abortedFirst = Promise.withResolvers<{ readonly _tag: "AbortedBeforeSend" }>();
    const unsent = new AbortController();
    const onAbort = (): void => {
      if (body.write !== "unwritten") return;
      body.write = "refused";
      abortedFirst.resolve({ _tag: "AbortedBeforeSend" });
      unsent.abort();
    };
    const mayWriteBody = (): boolean => {
      if (body.write === "unwritten")
        body.write = request.signal?.aborted === true ? "refused" : "written";
      return body.write === "written";
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const acknowledged: Promise<Acknowledgement> = request
      .deliver(route, mayWriteBody, unsent.signal)
      .then(
        (result) => ({ _tag: "Acknowledged", result }),
        (error: unknown) => ({ _tag: "RequestFailed", error }),
      );
    try {
      const first = await Promise.race([acknowledged, abortedFirst.promise]);
      if (first._tag === "AbortedBeforeSend" || body.write === "refused")
        return { _tag: "AbortedBeforeSend" };
      if (first._tag === "RequestFailed") throw first.error;
      const { result } = first;
      return acceptsDelivery(result.outcome)
        ? { _tag: "Asked", result }
        : { _tag: "Refused", result };
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
    }
  };

  const ask = async (request: AskRequest): Promise<AskOutcome> => {
    const route = replyAddress(request.agent);
    if (route === undefined) return { _tag: "NoReplyAddress" };
    if (request.wait && waitingAgents.has(request.agent.id)) return { _tag: "WaiterBusy" };
    if (request.signal?.aborted === true) return { _tag: "AbortedBeforeSend" };
    if (!request.wait) return askWithoutWait(request, route);
    const waiter = begin(request);
    let sent = false;
    const unsent = new AbortController();
    const mayWriteBody = (): boolean => {
      if (!waiter.waiting()) return false;
      sent = true;
      return true;
    };
    const acknowledged: Promise<Acknowledgement> = request
      .deliver(route, mayWriteBody, unsent.signal)
      .then(
        (result) => ({ _tag: "Acknowledged", result }),
        (error: unknown) => ({ _tag: "RequestFailed", error }),
      );
    // A reply or an abort can come before the acknowledgement: it ends the call at once.
    const first: FirstEnd = await Promise.race([
      acknowledged,
      waiter.settled.then((end): FirstEnd => ({ _tag: "Waited", ended: end })),
    ]);
    switch (first._tag) {
      case "Waited":
        if (!sent) unsent.abort();
        return waited(first.ended, undefined, sent);
      case "RequestFailed":
        // A reply that came first wins over the failure of its request.
        if (!waiter.settle({ _tag: "Aborted" }))
          return waited(await waiter.settled, undefined, sent);
        throw first.error;
      case "Acknowledged": {
        const { result } = first;
        if (acceptsDelivery(result.outcome)) return waited(await waiter.settled, result, sent);
        // A refusal ends the call only while no reply came.
        if (!waiter.settle({ _tag: "Aborted" })) return waited(await waiter.settled, result, sent);
        return { _tag: "Refused", result };
      }
    }
  };

  const complete = (reply: ReplyBody): boolean => {
    const waiter = waitersByAsk.get(reply.askId);
    if (
      waiter === undefined ||
      waiter.expected.instanceId !== reply.replier.instanceId ||
      waiter.expected.sessionId !== reply.replier.sessionId
    )
      return false;
    return waiter.settle({ _tag: "Replied", reply });
  };

  return {
    noteAgent: (agent) => {
      const previous = rows.get(agent.id);
      if (agent.parentId === undefined) {
        // An agent without a parent needs no row; a row of an earlier note goes.
        if (previous === undefined) return;
        rows.delete(agent.id);
        countChild(previous.parentId, -1);
        release(previous.parentId);
        return;
      }
      rows.set(agent.id, { parentId: agent.parentId, missedSweeps: 0 });
      if (previous?.parentId === agent.parentId) return;
      countChild(agent.parentId, 1);
      if (previous === undefined) return;
      countChild(previous.parentId, -1);
      release(previous.parentId);
    },
    beat: (agentId) => {
      const row = rows.get(agentId);
      if (row !== undefined && row.missedSweeps !== "ended") row.missedSweeps = 0;
    },
    forgetAgent,
    sweepAgents: () => {
      // A delete during the walk is safe: the walk skips a deleted row that it has not reached.
      for (const [agentId, row] of rows) {
        if (row.missedSweeps === "ended") continue;
        row.missedSweeps += 1;
        if (row.missedSweeps >= CLOSED_AFTER_SWEEPS) forgetAgent(agentId);
      }
    },
    get ancestryRows() {
      return rows.size;
    },
    setRegistration: (agentId, live) => {
      registrations.set(agentId, live);
    },
    clearRegistration: (agentId, registration) => {
      const kept = registrations.get(agentId)?.registration;
      if (kept?.instanceId === registration.instanceId && kept.sessionId === registration.sessionId)
        registrations.delete(agentId);
    },
    replyAddress,
    ask,
    complete,
  };
};

/** One unanswered inbound ask, as `pending` and `reply` read it. */
export interface PendingAsk {
  readonly askId: string;
  readonly messageId: string;
  readonly from: Sender;
  /** The origin flag and the reply address of the ask. */
  readonly route: AskRoute;
  /** The registration that received the ask: the `replier` of the reply. */
  readonly receivedBy: Target;
  readonly ageMs: number;
  /** The first `PREVIEW_LENGTH` characters of the one-line text, in its own copy. */
  readonly preview: string;
}

/** The reply target that `reply` takes from the pending asks (F2). */
type PendingSelection =
  | { readonly _tag: "Found"; readonly ask: PendingAsk }
  /** `replyTo` names no pending ask. */
  | { readonly _tag: "NotFound" }
  /** No `replyTo` and no pending ask. */
  | { readonly _tag: "None" }
  /** No `replyTo` and more than one pending ask. */
  | { readonly _tag: "Ambiguous"; readonly asks: ReadonlyArray<PendingAsk> };

/**
 * The pending inbound asks of one binding (E6). Each ask belongs to the
 * registration that received it: `list` and `select` show only the asks of
 * the registration that the caller names, and none for an undefined one.
 */
export interface PendingAsks {
  /** Keeps an ask under its shown key until reply, timeout, or `clear`. */
  readonly add: (
    body: DeliverBody & { readonly ask: AskRoute },
    receivedBy: Target,
    askId?: string,
  ) => boolean;
  readonly remove: (askId: string) => void;
  /** Ends every pending ask: their registration ended. */
  readonly clear: () => void;
  /** The unexpired asks of the registration, oldest first. */
  readonly list: (receivedBy: Target | undefined) => ReadonlyArray<PendingAsk>;
  readonly select: (
    receivedBy: Target | undefined,
    replyTo: string | undefined,
  ) => PendingSelection;
}

interface StoredAsk {
  readonly askId: string;
  readonly messageId: string;
  readonly from: Sender;
  readonly route: AskRoute;
  readonly receivedBy: Target;
  /** Monotonic time of receipt (`clock.elapsed`). */
  readonly receivedAt: number;
  /** Monotonic expiry: the ask timeout after `receivedAt`. */
  readonly deadline: number;
  readonly preview: string;
}

export interface PendingLimits {
  readonly asks: number;
  readonly bytes: number;
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

const keptBytes = (stored: StoredAsk): number =>
  utf8Bytes(stored.from.name) +
  utf8Bytes(stored.from.cwd) +
  utf8Bytes(stored.from.sessionId) +
  utf8Bytes(JSON.stringify(stored.route)) +
  utf8Bytes(stored.preview);

/**
 * The store keeps the asks in expiry order: a new ask goes last, also under
 * an id that the store already holds. Receipt times and deadlines are
 * monotonic, so a step of the wall clock does not change the order, and the
 * expiry removes only the due asks at the front. Each ask expires from a
 * timer of the store, so an ask that no call reads does not stay; the timer
 * runs only while the store holds an ask.
 */
export const makePendingAsks = (
  clock: TalkClock,
  limits: PendingLimits,
  timeoutMs = ASK_TIMEOUT_MS,
): PendingAsks => {
  const asks = new Map<string, StoredAsk>();
  const bytesOf = new Map<string, number>();
  let heldBytes = 0;
  let cancelExpiry: CancelTimer | undefined;

  const drop = (askId: string): void => {
    heldBytes -= bytesOf.get(askId) ?? 0;
    bytesOf.delete(askId);
    asks.delete(askId);
  };

  const stopExpiry = (): void => {
    cancelExpiry?.();
    cancelExpiry = undefined;
  };

  /** Removes the due asks at the front; gives the first live ask, or none for an empty store. */
  const dropDue = (now: number): StoredAsk | undefined => {
    for (const [askId, stored] of asks) {
      if (now < stored.deadline) return stored;
      drop(askId);
    }
    return undefined;
  };

  const expire = (): void => {
    cancelExpiry = undefined;
    const now = clock.elapsed();
    const next = dropDue(now);
    if (next !== undefined) cancelExpiry = clock.schedule(next.deadline - now, expire);
  };

  const list = (receivedBy: Target | undefined): ReadonlyArray<PendingAsk> => {
    if (receivedBy === undefined) return [];
    const now = clock.elapsed();
    const live: Array<PendingAsk> = [];
    for (const { receivedAt, deadline, ...stored } of asks.values()) {
      if (
        now < deadline &&
        stored.receivedBy.instanceId === receivedBy.instanceId &&
        stored.receivedBy.sessionId === receivedBy.sessionId
      )
        live.push({ ...stored, ageMs: now - receivedAt });
    }
    return live;
  };

  return {
    add: (body, receivedBy, askId = body.messageId) => {
      const now = clock.elapsed();
      const stored: StoredAsk = {
        askId,
        messageId: body.messageId,
        from: {
          name: oneLine(body.from.name),
          cwd: oneLine(body.from.cwd),
          sessionId: body.from.sessionId,
        },
        route: body.ask,
        receivedBy,
        receivedAt: now,
        deadline: now + timeoutMs,
        preview: Buffer.from(oneLine(body.text).slice(0, PREVIEW_LENGTH), "utf16le").toString(
          "utf16le",
        ),
      };
      const bytes = keptBytes(stored);
      dropDue(now);
      const replaced = bytesOf.get(askId);
      const count = asks.size - (replaced === undefined ? 0 : 1);
      if (count >= limits.asks || heldBytes - (replaced ?? 0) + bytes > limits.bytes) return false;
      drop(askId);
      asks.set(askId, stored);
      bytesOf.set(askId, bytes);
      heldBytes += bytes;
      cancelExpiry ??= clock.schedule(timeoutMs, expire);
      return true;
    },
    remove: (askId) => {
      drop(askId);
      if (asks.size === 0) stopExpiry();
    },
    clear: () => {
      asks.clear();
      bytesOf.clear();
      heldBytes = 0;
      stopExpiry();
    },
    list,
    select: (receivedBy, replyTo) => {
      const live = list(receivedBy);
      if (replyTo !== undefined) {
        const found = live.find((entry) => entry.askId === replyTo);
        return found === undefined ? { _tag: "NotFound" } : { _tag: "Found", ask: found };
      }
      const [only, ...rest] = live;
      if (only === undefined) return { _tag: "None" };
      return rest.length === 0 ? { _tag: "Found", ask: only } : { _tag: "Ambiguous", asks: live };
    },
  };
};
