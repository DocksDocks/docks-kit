/**
 * The receiver of the talk tool (#250 E2 to E6) for one factory binding: the
 * transition hold (E2), the synchronous guard (E3), the confirmation watch
 * (E4), the results, queue, wake, busy rules, and `cancel` (E5), and the
 * pending inbound asks (E6). It works on the host interface of `host.ts`,
 * which `extension.ts` fills from omp's `pi` and `ctx`.
 */
import { timingSafeEqual } from "node:crypto";

import { Effect, Schema } from "effect";

import { evictOldest, newId, sameTarget, utf8Bytes } from "../shared";
import { type AskStore, type PendingAsks, makePendingAsks } from "./asks";
import { oneLine } from "./attachments";
import {
  type BodyRange,
  formatDelivery,
  formatReply,
  heldTime,
  memberName,
  withHeldTime,
} from "./format";
import {
  type AfterTransition,
  type BeforeTransition,
  type CancelTimer,
  STAYS_OPEN,
  TALK_DETAILS_VERSION,
  TALK_MESSAGE_TYPE,
  type TalkDetails,
  type TalkClock,
  type TalkHost,
  type TransitionKind,
  talkHandoffId,
  talkMessageId,
} from "./host";
import {
  CANCEL_KIND,
  type CancelBody,
  type CancelResult,
  DELIVER_KIND,
  type DeliverBody,
  type DeliverResult,
  type MessageKind,
  REPLY_KIND,
  type ReplyBody,
  type ReplyResult,
  decodeCancelBody,
  decodeDeliverBody,
  decodeReplyBody,
  encodeCancelResult,
  encodeDeliverResult,
  encodeReplyResult,
} from "./protocol";
import type { RequestHandler, Target } from "../transport/request";

/** The longest time that a before-handler waits for the sends in flight (E2). */
export const SEND_WAIT_MS = 20_000;
/** The longest time that a hold lasts after its handler returned (E2). */
export const HOLD_MS = 30_000;
/** A request answers the outcome of a watch that ends within this time, else `submitted` (E4). */
export const ANSWER_WAIT_MS = 1_000;
/** The watch interval while a watch is younger than `ANSWER_WAIT_MS` (E4). */
export const WATCH_INTERVAL_MS = 10;
export const LATE_WATCH_INTERVAL_MS = 250;
/** A watch that sees neither the entry nor a session id change ends `unknown` after this time (E4). */
export const WATCH_LIMIT_MS = 10 * 60 * 1_000;
/**
 * The microtask turns after a send in which the watch reads `getEntries()`.
 * An idle send appends after two turns (F10). The count is finite because
 * each check queues the next turn, so an endless loop would starve the task.
 */
const MICROTASK_CHECKS = 8;
/** A try of the queue that sent nothing plans the next one after this time (E5). */
export const QUEUE_RETRY_MS = 100;
/** The most messages of the queue of one registration, and of the reservations (E5). */
export const MAX_QUEUED_MESSAGES = 64;
/** The most UTF-8 bytes of text of that queue, and of the reservations (E5). */
export const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
/** The finished outcomes that a receiver keeps for `cancel` answers; older ones read `not-found`. */
const KEPT_OUTCOMES = 1_024;

type MessageState = "queued" | "submitted" | "delivered" | "not-live" | "unknown" | "cancelled";
type WatchEnd = "delivered" | "not-live" | "unknown";

const FINAL: Record<MessageState, boolean> = {
  queued: false,
  submitted: false,
  delivered: true,
  "not-live": true,
  unknown: true,
  cancelled: true,
};

/** A message that this receiver accepted: its outcome for `cancel`. */
interface MessageRecord {
  readonly messageId: string;
  readonly cancelKey: string | undefined;
  readonly instanceId: string;
  /** The reply key of an ask, under which it is pending. */
  readonly askKey: string | undefined;
  state: MessageState;
}

interface Formatted {
  readonly content: string;
  readonly details: TalkDetails;
}

/** A message on its way out: a record does not keep the text, so kept outcomes stay small. */
interface Outgoing extends Formatted {
  readonly record: MessageRecord;
  readonly triggerTurn: boolean;
}

/** A queued message keeps no body: its held text comes from the text without the held time. */
interface QueuedMessage extends Outgoing {
  /** The UTF-8 bytes of the text, which the queue counts. */
  readonly textBytes: number;
  readonly bodyBytes: number;
  readonly acceptedAt: number;
}

export interface QueuedRow {
  readonly sender: string;
  readonly sentAt: number;
  readonly heldMs: number;
}

interface Reservation {
  readonly messageId: string;
  readonly bytes: number;
}

interface Watch {
  readonly record: MessageRecord;
  readonly sessionId: string;
  readonly startedAt: number;
  readonly handoffId: string | undefined;
  readonly ended: Promise<WatchEnd>;
  readonly end: (outcome: WatchEnd) => void;
}

/** What a before-handler left: its event kind and, where present, its `reason` and session file. */
interface Hold {
  readonly kind: TransitionKind;
  readonly reason: string | undefined;
  readonly sessionFile: string | undefined;
}

/** The list of the last read and its length then, where the next read of it starts. */
interface EntryCursor {
  readonly entries: ReadonlyArray<unknown>;
  offset: number;
}

interface WeakCursor {
  readonly entries: WeakRef<ReadonlyArray<unknown>>;
  offset: number;
}

/** Another list, or a shorter one, is read from its start. */
const cursorFor = (last: EntryCursor | undefined, entries: ReadonlyArray<unknown>): EntryCursor =>
  last !== undefined && last.entries === entries && entries.length >= last.offset
    ? last
    : { entries, offset: 0 };

const sameCancelKey = (held: string | undefined, given: string | undefined): boolean =>
  held !== undefined &&
  given !== undefined &&
  held.length === given.length &&
  timingSafeEqual(Buffer.from(held, "hex"), Buffer.from(given, "hex"));

/** A planned try of the queue: when it runs, and how to cancel it. */
interface PlannedFlush {
  readonly at: number;
  readonly cancel: CancelTimer;
}

/** One message on its way into the session. */
interface Incoming {
  readonly body: DeliverBody | ReplyBody;
  readonly formatted: Formatted;
  readonly triggerTurn: boolean;
  /** An ask: its reply key, and what makes it pending when the receiver accepts it. */
  readonly ask: { readonly key: string; readonly accept: () => boolean } | undefined;
}

/** The details that the receiver writes for a message (#251 G5). */
const talkDetails = (
  kind: MessageKind,
  body: DeliverBody | ReplyBody,
  range: BodyRange,
  askId: string | undefined,
): TalkDetails => ({
  v: TALK_DETAILS_VERSION,
  messageId: body.messageId,
  kind,
  from: {
    name: oneLine(body.from.name),
    cwd: oneLine(body.from.cwd),
    sessionId: body.from.sessionId,
  },
  sentAt: body.sentAt,
  ...(askId === undefined ? {} : { askId }),
  attachments: body.attachments.map((attachment) => ({
    kind: attachment.type,
    name: oneLine(attachment.name),
  })),
  body: range,
  ...("thread" in body && body.thread !== undefined
    ? {
        thread: {
          id: body.thread.id,
          members: body.thread.members.map(({ instanceId, name }) => ({
            instanceId,
            name: memberName(name),
          })),
        },
      }
    : {}),
});

type AcceptOutcome = "delivered" | "queued" | "submitted" | "busy" | "not-live";

export interface DeliveryOptions {
  readonly host: TalkHost;
  readonly clock: TalkClock;
  /**
   * The transport's `retain` of a reply address (E6, Step 2): true when the
   * route is kept, false when the registry has no entry for the pair.
   */
  readonly retain: (pair: Target) => Promise<boolean>;
}

/** The receiver of one factory binding. */
export interface TalkDelivery {
  /** The registration of the binding; its queue and its pending asks belong to it. */
  readonly registration: Target | undefined;
  /** Sets the registration of the binding; another previous one ends as in `detach`. */
  readonly attach: (registration: Target) => void;
  /**
   * Ends the registration: its queue is dropped, each dropped message reads
   * `not-live`, and its pending asks end.
   */
  readonly detach: () => void;
  readonly dispose: () => void;
  /** Open while no before-handler runs and no hold remains (E2). */
  readonly gateOpen: boolean;
  readonly queued: ReadonlyArray<QueuedRow>;
  readonly reservationCount: number;
  readonly pending: PendingAsks;
  /**
   * The handler of `session_before_switch`, `session_before_branch`, and
   * `session_before_tree`: it closes the gate, waits up to `SEND_WAIT_MS`
   * for the sends in flight, and leaves a hold. It never cancels.
   */
  readonly beforeTransition: (event: BeforeTransition) => Promise<void>;
  /** The handler of `session_switch`, `session_branch`, and `session_tree`. */
  readonly afterTransition: (event: AfterTransition) => void;
  readonly deliver: (registration: Target, body: DeliverBody) => Promise<DeliverResult>;
  /** A reply that completed no waiter (E6): a `main` reply becomes a message, a `sub` reply is dropped. */
  readonly receiveReply: (registration: Target, body: ReplyBody) => Promise<ReplyResult>;
  readonly cancel: (registration: Target, body: CancelBody) => CancelResult;
}

export const makeDelivery = ({ host, clock, retain }: DeliveryOptions): TalkDelivery => {
  const pending = makePendingAsks(clock, {
    asks: MAX_QUEUED_MESSAGES,
    bytes: MAX_QUEUED_BYTES,
  });
  const records = new Map<string, MessageRecord>();
  const watches = new Map<string, Watch>();
  const asideWatches = new Map<string, Watch>();
  const drainWaiters = new Set<{ readonly settled: () => boolean; readonly done: () => void }>();
  const holds = new Map<Hold, CancelTimer>();
  let queue: Array<QueuedMessage> = [];
  let queuedBytes = 0;
  const reservations = new Map<string, Reservation>();
  let reservedBytes = 0;
  /**
   * The watch cursor exists only while a watch runs, and the reservation
   * cursor holds its list weakly, so neither keeps a list that omp replaced.
   */
  let cursor: EntryCursor | undefined;
  let reservationCursor: WeakCursor | undefined;
  let handlersRunning = 0;
  let shutdownGeneration = 0;
  let registration: Target | undefined;
  let plannedFlush: PlannedFlush | undefined;
  let cancelTick: CancelTimer | undefined;
  let tickInterval = WATCH_INTERVAL_MS;

  const gateOpen = (): boolean => handlersRunning === 0 && holds.size === 0;

  const isCurrent = (target: Target): boolean => sameTarget(registration, target);

  /** E3: a throw of the activity check counts as inactive. */
  const active = (): boolean => {
    try {
      return host.isActive();
    } catch {
      return false;
    }
  };

  const settle = (record: MessageRecord, state: MessageState): void => {
    record.state = state;
    if (record.askKey !== undefined && (state === "not-live" || state === "cancelled"))
      pending.remove(record.askKey);
  };

  const keep = (record: MessageRecord): void => {
    records.set(record.messageId, record);
    evictOldest(records, KEPT_OUTCOMES, (kept) => FINAL[kept.state]);
  };

  /** A failed read ends no reservation, and neither does an outcome of a watch (E3). */
  const endReservation = (handoffId: string | undefined): void => {
    const reservation = handoffId === undefined ? undefined : reservations.get(handoffId);
    if (handoffId === undefined || reservation === undefined) return;
    reservations.delete(handoffId);
    reservedBytes -= reservation.bytes;
    if (reservations.size === 0) reservationCursor = undefined;
  };

  // ── Confirmation watch (E4) ──

  /** An aside is confirmed by its handoff id, any other send by its message id. */
  const watchesOf = (watch: Watch): Map<string, Watch> =>
    watch.handoffId === undefined ? watches : asideWatches;
  const isLive = (watch: Watch): boolean =>
    watchesOf(watch).get(watch.handoffId ?? watch.record.messageId) === watch;
  const noWatches = (): boolean => watches.size === 0 && asideWatches.size === 0;

  const endWatch = (watch: Watch, outcome: WatchEnd): void => {
    if (!isLive(watch)) return;
    watchesOf(watch).delete(watch.handoffId ?? watch.record.messageId);
    settle(watch.record, outcome);
    watch.end(outcome);
    for (const waiter of Array.from(drainWaiters)) if (waiter.settled()) waiter.done();
    if (!noWatches()) return;
    cancelTick?.();
    cancelTick = undefined;
    cursor = undefined;
  };

  const checkWatchMap = (
    map: Map<string, Watch>,
    sessionId: string,
    now: number,
    found: Set<Watch> | undefined,
  ): void => {
    for (const watch of map.values()) {
      if (sessionId !== watch.sessionId) endWatch(watch, "not-live");
      else if (found?.has(watch) === true) endWatch(watch, "delivered");
      else if (now - watch.startedAt >= WATCH_LIMIT_MS) endWatch(watch, "unknown");
    }
  };

  /**
   * One read of the session for every watch: the entries appended since the
   * last read end their watches `delivered`. A failed read ends them `unknown`.
   */
  const check = (): void => {
    try {
      const sessionId = host.sessionId();
      const entries = host.entries();
      const read = cursorFor(cursor, entries);
      cursor = read;
      let found: Set<Watch> | undefined;
      if (read.offset < entries.length) {
        for (let index = read.offset; index < entries.length; index += 1) {
          const entry = entries[index];
          const handoffId = talkHandoffId(entry);
          endReservation(handoffId);
          const messageId = handoffId === undefined ? talkMessageId(entry) : undefined;
          const watch =
            handoffId === undefined
              ? messageId === undefined
                ? undefined
                : watches.get(messageId)
              : asideWatches.get(handoffId);
          if (watch !== undefined) (found ??= new Set()).add(watch);
        }
        read.offset = entries.length;
      }
      const now = clock.elapsed();
      checkWatchMap(watches, sessionId, now, found);
      checkWatchMap(asideWatches, sessionId, now, found);
    } catch {
      cursor = undefined;
      for (const watch of watches.values()) endWatch(watch, "unknown");
      for (const watch of asideWatches.values()) endWatch(watch, "unknown");
    }
  };

  const planTick = (interval: number): void => {
    tickInterval = interval;
    cancelTick = clock.schedule(interval, tick);
  };

  const hasYoungWatch = (now: number): boolean => {
    for (const watch of watches.values()) if (now - watch.startedAt < ANSWER_WAIT_MS) return true;
    for (const watch of asideWatches.values())
      if (now - watch.startedAt < ANSWER_WAIT_MS) return true;
    return false;
  };

  const tick = (): void => {
    cancelTick = undefined;
    check();
    if (noWatches()) return;
    planTick(hasYoungWatch(clock.elapsed()) ? WATCH_INTERVAL_MS : LATE_WATCH_INTERVAL_MS);
  };

  const checkMicrotasks = async (watch: Watch): Promise<void> => {
    for (let turn = 0; turn < MICROTASK_CHECKS; turn += 1) {
      await Promise.resolve();
      if (!isLive(watch)) return;
      check();
    }
  };

  /**
   * No older entry holds a new message, so the first read after a send skips
   * the transcript. A copy of `getEntries()` is a new array at each read, so
   * it gives no cursor.
   */
  const endOfList = (): EntryCursor | undefined => {
    try {
      if (!host.liveEntries()) return undefined;
      const entries = host.entries();
      return { entries, offset: entries.length };
    } catch {
      return undefined;
    }
  };

  const reservationFree = (bytes: number): boolean =>
    reservations.size < MAX_QUEUED_MESSAGES && reservedBytes + bytes <= MAX_QUEUED_BYTES;

  const clearReservations = (): void => {
    reservations.clear();
    reservedBytes = 0;
    reservationCursor = undefined;
  };

  const weakEndOfList = (): WeakCursor | undefined => {
    const end = endOfList();
    return end === undefined
      ? undefined
      : { entries: new WeakRef(end.entries), offset: end.offset };
  };

  const readReservations = (): void => {
    if (reservations.size === 0) return;
    try {
      const entries = host.entries();
      const last = reservationCursor;
      const same =
        last !== undefined && last.entries.deref() === entries && entries.length >= last.offset;
      for (let index = same ? last.offset : 0; index < entries.length; index += 1)
        endReservation(talkHandoffId(entries[index]));
      if (reservations.size === 0) return;
      if (same) last.offset = entries.length;
      else reservationCursor = { entries: new WeakRef(entries), offset: entries.length };
    } catch {
      reservationCursor = undefined;
    }
  };

  /** Hands a message to omp and starts its watch. Call only in the tick of a passed guard. */
  const send = (message: Outgoing, target: Target, asideBytes?: number): Watch => {
    const { record } = message;
    if (noWatches()) cursor = endOfList();
    const handoff = asideBytes === undefined ? undefined : { id: newId(), bytes: asideBytes };
    if (handoff !== undefined && reservations.size === 0) reservationCursor = weakEndOfList();
    try {
      host.sendMessage(
        {
          customType: TALK_MESSAGE_TYPE,
          content: message.content,
          display: true,
          details:
            handoff === undefined ? message.details : { ...message.details, handoffId: handoff.id },
        },
        handoff === undefined
          ? { triggerTurn: message.triggerTurn }
          : { triggerTurn: true, deliverAs: "aside" },
      );
    } catch (error) {
      settle(record, "unknown");
      // A batch that never started keeps no list.
      if (noWatches()) cursor = undefined;
      if (reservations.size === 0) reservationCursor = undefined;
      throw error;
    }
    if (handoff !== undefined) {
      reservations.set(handoff.id, { messageId: record.messageId, bytes: handoff.bytes });
      reservedBytes += handoff.bytes;
    }
    settle(record, "submitted");
    const { promise, resolve } = Promise.withResolvers<WatchEnd>();
    const watch: Watch = {
      record,
      sessionId: target.sessionId,
      startedAt: clock.elapsed(),
      handoffId: handoff?.id,
      ended: promise,
      end: resolve,
    };
    watchesOf(watch).set(handoff?.id ?? record.messageId, watch);
    void checkMicrotasks(watch);
    if (cancelTick === undefined || tickInterval !== WATCH_INTERVAL_MS) {
      cancelTick?.();
      planTick(WATCH_INTERVAL_MS);
    }
    return watch;
  };

  /** The outcome of a watch that ends within `ANSWER_WAIT_MS`, else `submitted`. */
  const answer = async (watch: Watch): Promise<"delivered" | "not-live" | "submitted"> => {
    const { promise: deadline, resolve } = Promise.withResolvers<"submitted">();
    const cancel = clock.schedule(ANSWER_WAIT_MS, () => {
      resolve("submitted");
    });
    const outcome = await Promise.race([watch.ended, deadline]);
    cancel();
    return outcome === "unknown" ? "submitted" : outcome;
  };

  /** True while the target works: a turn runs or a message waits (E5). */
  const busy = (): boolean => !host.isIdle() || host.hasPendingMessages();

  // ── Queue (E5) ──

  const cancelPlannedFlush = (): void => {
    plannedFlush?.cancel();
    plannedFlush = undefined;
  };

  /** Plans the next try of the queue from a fresh task; an earlier plan wins. */
  const scheduleFlush = (delayMs: number): void => {
    if (queue.length === 0) {
      cancelPlannedFlush();
      return;
    }
    const at = clock.elapsed() + delayMs;
    if (plannedFlush !== undefined) {
      if (plannedFlush.at <= at) return;
      plannedFlush.cancel();
    }
    plannedFlush = { at, cancel: clock.schedule(delayMs, flush) };
  };

  /** Sends one queued message when the guard passes; the gate opening plans the next try. */
  const flush = (): void => {
    plannedFlush = undefined;
    if (queue.length === 0 || registration === undefined || !gateOpen()) return;
    // Planned first, so a host call that throws below does not stop the queue.
    scheduleFlush(QUEUE_RETRY_MS);
    if (!active()) return;
    if (host.sessionId() !== registration.sessionId) {
      host.unseenSessionChange(registration);
      return;
    }
    readReservations();
    const working = busy();
    if (working && !STAYS_OPEN[host.mode()]) return;
    const index = working ? queue.findIndex((message) => message.triggerTurn) : 0;
    const next = queue[index];
    if (next === undefined) return;
    const heldMs = Math.floor(clock.elapsed() - next.acceptedAt);
    const asideBytes = working
      ? Math.max(next.textBytes + utf8Bytes(heldTime(heldMs)), next.bodyBytes)
      : undefined;
    if (asideBytes !== undefined && !reservationFree(asideBytes)) return;
    queue.splice(index, 1);
    queuedBytes -= next.textBytes;
    if (queue.length === 0) cancelPlannedFlush();
    const held = withHeldTime({ content: next.content, body: next.details.body }, heldMs);
    send(
      {
        record: next.record,
        triggerTurn: next.triggerTurn,
        content: held.content,
        details: { ...next.details, body: held.body, heldMs },
      },
      registration,
      asideBytes,
    );
    scheduleFlush(0);
  };

  // ── Guard (E3) and acceptance ──

  type Admission = "not-live" | "busy" | "queued" | "send" | "aside";

  /** The synchronous guard of E3 and the rules of E5, in the tick of the send. */
  const admit = (target: Target, incoming: Incoming): Admission => {
    if (!isCurrent(target) || !active()) return "not-live";
    readReservations();
    const { messageId } = incoming.body;
    if (
      queue.some((message) => message.record.messageId === messageId) ||
      Array.from(reservations.values()).some((reservation) => reservation.messageId === messageId)
    )
      return "busy";
    if (!gateOpen()) return "queued";
    if (host.sessionId() !== target.sessionId) {
      // No transition is pending, so the extension did not see this change (E7).
      host.unseenSessionChange(target);
      return "not-live";
    }
    if (busy()) {
      if (!STAYS_OPEN[host.mode()]) return "busy";
      return incoming.triggerTurn && !queue.some((message) => message.triggerTurn)
        ? "aside"
        : "queued";
    }
    return queue.length > 0 ? "queued" : "send";
  };

  const accept = async (target: Target, incoming: Incoming): Promise<AcceptOutcome> => {
    const admission = admit(target, incoming);
    if (admission === "not-live" || admission === "busy") return admission;
    const { formatted } = incoming;
    let textBytes: number | undefined;
    let bodyBytes: number | undefined;
    const measureText = (): number => (textBytes ??= utf8Bytes(formatted.content));
    const measureBody = (): number => (bodyBytes ??= utf8Bytes(JSON.stringify(incoming.body)));
    const asideBytes = admission === "aside" ? Math.max(measureText(), measureBody()) : undefined;
    const route = asideBytes !== undefined && !reservationFree(asideBytes) ? "queued" : admission;
    const { body } = incoming;
    // A full queue refuses before a record or a pending ask exists (E5), and
    // measures no text that its count refuses.
    if (route === "queued") {
      if (queue.length >= MAX_QUEUED_MESSAGES) return "busy";
      if (queuedBytes + measureText() > MAX_QUEUED_BYTES) return "busy";
    }
    if (incoming.ask?.accept() === false) return "busy";
    const record: MessageRecord = {
      messageId: body.messageId,
      cancelKey: body.cancelKey,
      instanceId: target.instanceId,
      askKey: incoming.ask?.key,
      state: "queued",
    };
    keep(record);
    if (route === "queued") {
      queue.push({
        record,
        ...formatted,
        triggerTurn: incoming.triggerTurn,
        textBytes: measureText(),
        bodyBytes: incoming.triggerTurn ? measureBody() : 0,
        acceptedAt: clock.elapsed(),
      });
      queuedBytes += measureText();
      // A closed gate plans the next try when it opens.
      if (gateOpen()) scheduleFlush(QUEUE_RETRY_MS);
      return "queued";
    }
    return answer(
      send(
        { record, triggerTurn: incoming.triggerTurn, ...formatted },
        target,
        route === "aside" ? asideBytes : undefined,
      ),
    );
  };

  // ── Transition hold (E2) ──

  const removeHold = (hold: Hold): void => {
    const cancel = holds.get(hold);
    if (cancel === undefined) return;
    holds.delete(hold);
    cancel();
    // Held messages go out from a fresh task, never in the task of an after-event.
    if (gateOpen()) scheduleFlush(0);
  };

  const addHold = (event: BeforeTransition): void => {
    const hold: Hold = {
      kind: event.kind,
      reason: event.reason,
      sessionFile: host.sessionFile(),
    };
    holds.set(
      hold,
      clock.schedule(HOLD_MS, () => {
        removeHold(hold);
      }),
    );
  };

  /** Resolves when no send is in flight, or after `SEND_WAIT_MS`. */
  const sendsSettled = ({ kind, reason }: BeforeTransition): Promise<void> => {
    const every =
      kind === "branch" || (kind === "switch" && reason !== "new" && reason !== "resume");
    const settled = (): boolean => (every ? noWatches() : watches.size === 0);
    if (settled()) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    let cancel: CancelTimer = () => {};
    const waiter = {
      settled,
      done: (): void => {
        drainWaiters.delete(waiter);
        cancel();
        resolve();
      },
    };
    drainWaiters.add(waiter);
    cancel = clock.schedule(SEND_WAIT_MS, waiter.done);
    return promise;
  };

  /** Fields compare only where both events carry them. */
  const matches = (hold: Hold, event: AfterTransition): boolean =>
    hold.kind === event.kind &&
    (hold.reason === undefined || event.reason === undefined || hold.reason === event.reason) &&
    (hold.sessionFile === undefined ||
      event.previousSessionFile === undefined ||
      hold.sessionFile === event.previousSessionFile);

  /** Ends the registration: its queue reads `not-live`, and its pending asks end (E6). */
  const detach = (): void => {
    registration = undefined;
    for (const { record } of queue) settle(record, "not-live");
    queue = [];
    queuedBytes = 0;
    pending.clear();
    cancelPlannedFlush();
    for (const watch of watches.values()) endWatch(watch, "unknown");
    for (const watch of asideWatches.values()) endWatch(watch, "unknown");
    cancelTick?.();
    cancelTick = undefined;
    cursor = undefined;
  };

  const dispose = (): void => {
    shutdownGeneration += 1;
    detach();
    for (const cancel of holds.values()) cancel();
    holds.clear();
  };

  return {
    get registration() {
      return registration;
    },
    attach: (target) => {
      if (registration !== undefined && !isCurrent(target)) detach();
      registration = target;
    },
    detach,
    dispose,
    get gateOpen() {
      return gateOpen();
    },
    get queued() {
      const now = clock.elapsed();
      return queue.map((message): QueuedRow => ({
        sender: message.details.from.name,
        sentAt: message.details.sentAt,
        heldMs: Math.floor(now - message.acceptedAt),
      }));
    },
    get reservationCount() {
      readReservations();
      return reservations.size;
    },
    pending,
    beforeTransition: async (event) => {
      readReservations();
      const generation = shutdownGeneration;
      handlersRunning += 1;
      try {
        await sendsSettled(event);
      } finally {
        handlersRunning -= 1;
        if (generation === shutdownGeneration) addHold(event);
      }
    },
    afterTransition: (event) => {
      const matching = [...holds.keys()].filter((hold) => matches(hold, event));
      // Events do not name their transition: remove a hold only when exactly one matches.
      const [only] = matching;
      if (only === undefined || matching.length !== 1) return;
      removeHold(only);
      if (event.kind === "switch" && event.reason === "new") clearReservations();
    },
    deliver: async (target, body) => {
      const result = (outcome: DeliverResult["outcome"]): DeliverResult => ({
        outcome,
        messageId: body.messageId,
        instanceId: target.instanceId,
      });
      if (!isCurrent(target) || !active()) return result("not-live");
      const { ask } = body;
      // E6: an ask is accepted only after its reply route is retained.
      if (ask !== undefined && !(await retain(ask.replyTo))) return result("no-reply-route");
      if (ask === undefined) {
        const formatted = formatDelivery(body);
        return result(
          await accept(target, {
            body,
            formatted: {
              content: formatted.content,
              details: talkDetails(body.kind ?? "message", body, formatted.body, undefined),
            },
            triggerTurn: !body.noWake,
            ask: undefined,
          }),
        );
      }
      // The reply key is the receiver's own, so no peer can choose or reuse one.
      const key = newId();
      const formatted = formatDelivery({ ...body, messageId: key });
      return result(
        await accept(target, {
          body,
          formatted: {
            content: formatted.content,
            details: talkDetails("ask", body, formatted.body, key),
          },
          triggerTurn: !body.noWake,
          ask: {
            key,
            accept: () => pending.add({ ...body, ask }, target, key),
          },
        }),
      );
    },
    receiveReply: async (target, body) => {
      const result = (outcome: ReplyResult["outcome"]): ReplyResult => ({
        outcome,
        messageId: body.messageId,
        instanceId: target.instanceId,
      });
      // A reply from a subagent's ask never enters a main session (E6).
      if (body.origin === "sub") return result("not-found");
      const formatted = formatReply(body);
      return result(
        await accept(target, {
          body,
          formatted: {
            content: formatted.content,
            details: talkDetails("reply", body, formatted.body, body.askId),
          },
          triggerTurn: !body.noWake,
          ask: undefined,
        }),
      );
    },
    cancel: (target, body) => {
      const result = (outcome: CancelResult["outcome"]): CancelResult => ({
        outcome,
        messageId: body.messageId,
        instanceId: target.instanceId,
      });
      if (!isCurrent(target)) return result("not-live");
      const record = records.get(body.messageId);
      if (
        record === undefined ||
        record.instanceId !== target.instanceId ||
        !sameCancelKey(record.cancelKey, body.cancelKey)
      )
        return result("not-found");
      if (record.state !== "queued") return result(record.state);
      const index = queue.findIndex((message) => message.record === record);
      const [removed] = index === -1 ? [] : queue.splice(index, 1);
      if (removed !== undefined) queuedBytes -= removed.textBytes;
      if (queue.length === 0) cancelPlannedFlush();
      settle(record, "cancelled");
      return result("cancelled");
    },
  };
};

/** How the request handlers find the receiver of a registration and the ask waiters. */
export interface ReceiverRoutes {
  /** The receiver whose binding owns the registration; undefined after it ended. */
  readonly receiverFor: (registration: Target) => TalkDelivery | undefined;
  /** The process store of ask waiters (E6, E12). */
  readonly asks: AskStore;
}

/** A receiver call that rejected: a host call threw. */
class TalkReceiverFailed extends Schema.TaggedError<
  TalkReceiverFailed,
  { readonly brand: unique symbol }
>()("TalkReceiverFailed", {
  cause: Schema.Defect(),
}) {}

/** A failed receiver call is a defect: the listener logs it and the request gets no answer. */
const fromPromise = <A>(run: () => Promise<A>): Effect.Effect<A> =>
  Effect.tryPromise({ try: run, catch: (cause) => new TalkReceiverFailed({ cause }) }).pipe(
    Effect.orDie,
  );

/**
 * The transport handlers of `deliver`, `reply`, and `cancel` (Step 1 bodies
 * and results). A body that does not decode is a defect, as above.
 */
export const talkRequestHandlers = ({
  receiverFor,
  asks,
}: ReceiverRoutes): ReadonlyArray<readonly [kind: string, handler: RequestHandler]> => [
  [
    DELIVER_KIND,
    (json, { registration }) =>
      decodeDeliverBody(json).pipe(
        Effect.flatMap((body) => {
          const receiver = receiverFor(registration);
          return receiver === undefined
            ? Effect.succeed<DeliverResult>({
                outcome: "not-live",
                messageId: body.messageId,
                instanceId: registration.instanceId,
              })
            : fromPromise(() => receiver.deliver(registration, body));
        }),
        Effect.flatMap(encodeDeliverResult),
        Effect.orDie,
      ),
  ],
  [
    REPLY_KIND,
    (json, { registration }) =>
      decodeReplyBody(json).pipe(
        Effect.flatMap((body) => {
          const result = (outcome: ReplyResult["outcome"]): ReplyResult => ({
            outcome,
            messageId: body.messageId,
            instanceId: registration.instanceId,
          });
          // A reply that matches a waiter completes it before the busy rules, without an append.
          if (asks.complete(body)) return Effect.succeed(result("delivered"));
          const receiver = receiverFor(registration);
          if (receiver !== undefined)
            return fromPromise(() => receiver.receiveReply(registration, body));
          return Effect.succeed(result(body.origin === "sub" ? "not-found" : "not-live"));
        }),
        Effect.flatMap(encodeReplyResult),
        Effect.orDie,
      ),
  ],
  [
    CANCEL_KIND,
    (json, { registration }) =>
      decodeCancelBody(json).pipe(
        Effect.map((body): CancelResult => {
          const receiver = receiverFor(registration);
          return receiver === undefined
            ? {
                outcome: "not-live",
                messageId: body.messageId,
                instanceId: registration.instanceId,
              }
            : receiver.cancel(registration, body);
        }),
        Effect.flatMap(encodeCancelResult),
        Effect.orDie,
      ),
  ],
];
