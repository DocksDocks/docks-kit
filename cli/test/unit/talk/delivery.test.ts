import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { Effect, Predicate, type Schema, Struct } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeAskStore } from "../../../talk/tool/asks";
import { type Attachment, oneLine } from "../../../talk/tool/attachments";
import {
  ANSWER_WAIT_MS,
  HOLD_MS,
  LATE_WATCH_INTERVAL_MS,
  MAX_QUEUED_BYTES,
  MAX_QUEUED_MESSAGES,
  QUEUE_RETRY_MS,
  SEND_WAIT_MS,
  WATCH_INTERVAL_MS,
  WATCH_LIMIT_MS,
  type TalkDelivery,
  makeDelivery,
  talkRequestHandlers,
} from "../../../talk/tool/delivery";
import { formatDelivery, formatReply, replyHint } from "../../../talk/tool/format";
import {
  type SendOptions,
  type SessionMode,
  TALK_MESSAGE_TYPE,
  type TalkClock,
  type TalkHost,
  type TalkMessage,
  decodeTalkMessage,
  systemClock,
  talkMessageId,
} from "../../../talk/tool/host";
import {
  CANCEL_KIND,
  DELIVER_KIND,
  type DeliverBody,
  MAX_MESSAGE_BYTES,
  REPLY_KIND,
  type ReplyBody,
  encodeCancelBody,
  encodeDeliverBody,
  encodeReplyBody,
  messageBytes,
} from "../../../talk/tool/protocol";
import { MAX_SESSION_ID_LENGTH } from "../../../talk/transport/handshake";
import type { Target } from "../../../talk/transport/request";
import { flushMicrotasks, peek } from "../../lib/talk/helpers";
import { exactMaxBody } from "../../lib/talk/wire";

// The receiver of #250 E2 to E6: gate, guard, confirmation, results, queue, and cancel.
const SESSION_A = "session-a";
const SESSION_B = "session-b";
const REG_A: Target = { instanceId: "00000000000000a1", sessionId: SESSION_A };
const REG_A2: Target = { instanceId: "00000000000000a2", sessionId: SESSION_A };
const SENDER = "session-sender";
const SENDER_KEY = "5e".repeat(32);
const OTHER_KEY = "0f".repeat(32);
const ASKER: Target = { instanceId: "00000000000000c1", sessionId: "session-asker" };

interface FakeState {
  readonly id: string;
  readonly file: string;
  readonly entries: Array<unknown>;
}

interface Sent {
  readonly message: TalkMessage;
  readonly options: SendOptions;
  readonly sessionId: string;
}

const stateFor = (id: string): FakeState => ({ id, file: `/sessions/${id}.jsonl`, entries: [] });

/** The controls of the fake session. */
interface FakeSession {
  state: FakeState;
  active: boolean;
  activeThrows: boolean;
  idle: boolean;
  pendingMessages: boolean;
  mode: SessionMode;
  /** Appends wait for `releaseHeld`, as a slow omp. */
  holdAppends: boolean;
  /** A turn-starting send never lands, as one that the usage preflight refuses. */
  refuseTurns: boolean;
  readonly sent: Array<Sent>;
  readonly held: Array<() => void>;
  readonly unseen: Array<Target>;
  /** Replaces the session in place and returns the previous one. */
  readonly reset: (id: string) => FakeState;
  readonly releaseHeld: () => void;
  readonly sentIds: () => Array<string>;
}

/**
 * A fake omp session: an append lands two microtask turns after the send, in
 * the session that was current at the send; a transition replaces the session
 * in place, so `getEntries()` and `getSessionId()` read the new one at once.
 * `getEntries()` gives the live list, as omp's `getEntriesView()` does.
 */
const makeFakeHost = (): { readonly fake: FakeSession; readonly host: TalkHost } => {
  const fake: FakeSession = {
    state: stateFor(SESSION_A),
    active: true,
    activeThrows: false,
    idle: true,
    pendingMessages: false,
    mode: "tui",
    holdAppends: false,
    refuseTurns: false,
    sent: [],
    held: [],
    unseen: [],
    reset: (id) => {
      const previous = fake.state;
      fake.state = stateFor(id);
      return previous;
    },
    releaseHeld: () => {
      for (const land of fake.held.splice(0)) land();
    },
    sentIds: () => fake.sent.map((entry) => entry.message.details.messageId),
  };
  const host: TalkHost = {
    isActive: () => {
      if (fake.activeThrows) throw new Error("getAllTools is missing");
      return fake.active;
    },
    sessionId: () => fake.state.id,
    sessionFile: () => fake.state.file,
    entries: () => fake.state.entries,
    liveEntries: () => true,
    isIdle: () => fake.idle,
    hasPendingMessages: () => fake.pendingMessages,
    mode: () => fake.mode,
    sendMessage: (message, options) => {
      const target = fake.state;
      fake.sent.push({ message, options, sessionId: target.id });
      // A turn-starting send that the usage preflight refuses leaves no entry.
      if (fake.refuseTurns && options.triggerTurn) return;
      const land = (): void => {
        queueMicrotask(() => {
          queueMicrotask(() => {
            target.entries.push({
              type: "custom_message",
              customType: message.customType,
              content: message.content,
              display: message.display,
              details: message.details,
            });
          });
        });
      };
      if (fake.holdAppends) fake.held.push(land);
      else land();
    },
    unseenSessionChange: (registration) => {
      fake.unseen.push(registration);
    },
  };
  return { fake, host };
};

let clockErrors: Array<unknown> = [];
const clock = systemClock((error) => {
  clockErrors.push(error);
});

beforeEach(() => {
  clockErrors = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});

afterEach(() => {
  vi.useRealTimers();
  expect(clockErrors).toEqual([]);
});

/**
 * Runs the fresh task that a timer callback planned with a 0 ms delay: the
 * fake clock runs such a timer 1 ms later, after the task that planned it.
 */
const freshTask = (): Promise<void> => vi.advanceTimersByTimeAsync(1).then(() => undefined);

let messageCounter = 0;
const nextMessageId = (): string => {
  messageCounter += 1;
  return messageCounter.toString(16).padStart(16, "0");
};

setFlagsFromString("--expose-gc");
const gcFunction: unknown = runInNewContext("gc");

/** A full garbage collection, after a fresh task, so that no weak reference of the task stays held. */
const collectGarbage = async (): Promise<void> => {
  if (!Predicate.isFunction(gcFunction)) throw new Error("the V8 gc function is missing");
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
  Reflect.apply(gcFunction, undefined, []);
};

const sendBody = (overrides: Partial<DeliverBody> = {}): DeliverBody => ({
  messageId: nextMessageId(),
  from: { name: "alice", cwd: "/work/alice", sessionId: SENDER },
  text: "Please check the build.",
  attachments: [],
  sentAt: 0,
  noWake: false,
  cancelKey: SENDER_KEY,
  ...overrides,
});

const askBody = (overrides: Partial<DeliverBody> = {}): DeliverBody =>
  sendBody({ ask: { origin: "main", replyTo: ASKER }, ...overrides });

const replyBody = (overrides: Partial<ReplyBody> = {}): ReplyBody => ({
  messageId: nextMessageId(),
  from: { name: "bob", cwd: "/work/bob", sessionId: SENDER },
  text: "The build passes.",
  attachments: [],
  sentAt: 0,
  noWake: false,
  replier: { instanceId: "00000000000000d1", sessionId: SENDER },
  askId: "00000000000000ee",
  origin: "main",
  ...overrides,
});

const setup = (retain: (pair: Target) => Promise<boolean> = async () => true) => {
  const { fake, host } = makeFakeHost();
  const delivery = makeDelivery({ host, clock, retain });
  delivery.attach(REG_A);
  return { fake, host, delivery };
};

const cancelOf = (delivery: TalkDelivery, messageId: string, registration: Target = REG_A) =>
  delivery.cancel(registration, { messageId, senderSessionId: SENDER, cancelKey: SENDER_KEY })
    .outcome;

const measuredBytes = (body: DeliverBody, heldMs?: number): number =>
  Math.max(
    Buffer.byteLength(formatDelivery(body, heldMs).content, "utf8"),
    Buffer.byteLength(JSON.stringify(body), "utf8"),
  );

describe("confirmation and wake (E4)", () => {
  it("sends with triggerTurn and answers delivered once the append lands, without a timer", async () => {
    const { fake, delivery } = setup();
    const body = sendBody();
    const state = peek(delivery.deliver(REG_A, body));
    await flushMicrotasks();
    expect(state.value).toEqual({
      outcome: "delivered",
      messageId: body.messageId,
      instanceId: REG_A.instanceId,
    });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.options).toEqual({ triggerTurn: true });
    expect(fake.sent[0]?.message).toEqual({
      customType: TALK_MESSAGE_TYPE,
      content: formatDelivery(body).content,
      display: true,
      details: {
        v: 1,
        messageId: body.messageId,
        kind: "message",
        from: body.from,
        sentAt: body.sentAt,
        attachments: [],
        body: formatDelivery(body).body,
      },
    });
    expect(fake.state.entries.map(talkMessageId)).toEqual([body.messageId]);
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
  });

  it("sends a noWake message as a plain append", async () => {
    const { fake, delivery } = setup();
    const body = sendBody({ noWake: true });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
    expect(fake.sent[0]?.options).toEqual({ triggerTurn: false });
  });

  it("answers submitted after 1 s and gives the later outcome to cancel", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    const body = sendBody();
    const state = peek(delivery.deliver(REG_A, body));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS - 1);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.value?.outcome).toBe("submitted");
    expect(cancelOf(delivery, body.messageId)).toBe("submitted");
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(LATE_WATCH_INTERVAL_MS - 1);
    expect(cancelOf(delivery, body.messageId)).toBe("submitted");
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
  });

  it("polls each 10 ms again when a new send starts during the late watch interval", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    const late = sendBody();
    void delivery.deliver(REG_A, late);
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    const fresh = sendBody();
    void delivery.deliver(REG_A, fresh);
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS / 2);
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS / 2 - 1);
    expect([cancelOf(delivery, late.messageId), cancelOf(delivery, fresh.messageId)]).toEqual([
      "submitted",
      "submitted",
    ]);
    await vi.advanceTimersByTimeAsync(1);
    expect([cancelOf(delivery, late.messageId), cancelOf(delivery, fresh.messageId)]).toEqual([
      "delivered",
      "delivered",
    ]);
  });

  it("ends a send whose entry never appears as unknown after 10 minutes", async () => {
    const { fake, delivery } = setup();
    fake.refuseTurns = true;
    const body = sendBody();
    const state = peek(delivery.deliver(REG_A, body));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect(state.value?.outcome).toBe("submitted");
    expect(fake.sent[0]?.options.triggerTurn).toBe(true);
    await vi.advanceTimersByTimeAsync(WATCH_LIMIT_MS - ANSWER_WAIT_MS - 20);
    expect(cancelOf(delivery, body.messageId)).toBe("submitted");
    await vi.advanceTimersByTimeAsync(20);
    expect(cancelOf(delivery, body.messageId)).toBe("unknown");
  });

  it("ends a watch after 10 minutes also when the wall clock stepped back (C7)", async () => {
    const { fake, delivery } = setup();
    fake.refuseTurns = true;
    const body = sendBody();
    void delivery.deliver(REG_A, body);
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    vi.setSystemTime(Date.now() - 30 * 60 * 1_000);
    await vi.advanceTimersByTimeAsync(WATCH_LIMIT_MS - ANSWER_WAIT_MS - 20);
    expect(cancelOf(delivery, body.messageId)).toBe("submitted");
    await vi.advanceTimersByTimeAsync(20);
    expect(cancelOf(delivery, body.messageId)).toBe("unknown");
  });

  /** A list of `length` plain entries that counts the reads of its items. */
  const countedEntries = (length: number) => {
    const counter = { reads: 0 };
    const backing: Array<unknown> = Array.from({ length }, () => ({ type: "message" }));
    const entries = new Proxy(backing, {
      get: (target, key, receiver) => {
        if (typeof key === "string" && /^\d+$/u.test(key)) counter.reads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    return { counter, entries };
  };

  it("reads no old entry over many checks: a new watch starts at the end of the list (C6)", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    const { counter, entries } = countedEntries(5_000);
    fake.state = { ...fake.state, entries };
    const body = sendBody();
    const state = peek(delivery.deliver(REG_A, body));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    // About a hundred checks ran; none read an entry from before the send.
    expect(state.value?.outcome).toBe("submitted");
    expect(counter.reads).toBe(0);
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(LATE_WATCH_INTERVAL_MS - 1);
    expect(cancelOf(delivery, body.messageId)).toBe("submitted");
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
    expect(counter.reads).toBe(1);
  });

  it("reads only the new entry of each isolated delivery to an idle session (C6)", async () => {
    const { fake, delivery } = setup();
    const { counter, entries } = countedEntries(5_000);
    fake.state = { ...fake.state, entries };
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("delivered");
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("delivered");
    expect(counter.reads).toBe(2);
  });

  it("reads a list that became shorter again from its start (C6)", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    fake.state.entries.push({ type: "message" }, { type: "message" }, { type: "message" });
    const body = sendBody();
    const state = peek(delivery.deliver(REG_A, body));
    await flushMicrotasks();
    // omp empties the same list, then the message lands as its first entry.
    fake.state.entries.length = 0;
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(10);
    expect(state.value?.outcome).toBe("delivered");
  });

  it("reads a replaced entry list of the same session again from its start (C6)", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    fake.state.entries.push({ type: "message" }, { type: "message" }, { type: "message" });
    const body = sendBody();
    const state = peek(delivery.deliver(REG_A, body));
    await flushMicrotasks();
    // omp rebuilds the list of the same session: a new, longer array whose first entry is the message.
    fake.state = {
      ...fake.state,
      entries: [
        {
          type: "custom_message",
          customType: TALK_MESSAGE_TYPE,
          content: "",
          display: true,
          details: { messageId: body.messageId },
        },
        { type: "message" },
        { type: "message" },
        { type: "message" },
      ],
    };
    await vi.advanceTimersByTimeAsync(10);
    expect(state.value?.outcome).toBe("delivered");
  });

  it("drops its read of the entry list when the last watch ends, so a list that omp replaced goes (C6)", async () => {
    const { fake, delivery } = setup();
    const watched = ((): WeakRef<Array<unknown>> => {
      const entries: Array<unknown> = Array.from({ length: 1_000 }, () => ({ type: "message" }));
      fake.state = { ...fake.state, entries };
      return new WeakRef(entries);
    })();
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("delivered");
    // omp replaces the live list, and no other talk message comes.
    fake.state = stateFor(SESSION_A);
    await collectGarbage();
    expect(watched.deref()).toBeUndefined();
  });

  it("reads no copy of getEntries() before a send, because the first check would discard it (R7)", async () => {
    const { fake, host } = makeFakeHost();
    let reads = 0;
    const readsAtSend: Array<number> = [];
    const delivery = makeDelivery({
      host: {
        ...host,
        // The getEntries() fallback: a new copy on each read.
        liveEntries: () => false,
        entries: () => {
          reads += 1;
          return [...fake.state.entries];
        },
        sendMessage: (message, options) => {
          readsAtSend.push(reads);
          host.sendMessage(message, options);
        },
      },
      clock,
      retain: async () => true,
    });
    delivery.attach(REG_A);
    fake.state.entries.push({ type: "message" }, { type: "message" });
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("delivered");
    const afterFirst = reads;
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("delivered");
    expect(readsAtSend).toEqual([0, afterFirst]);
  });

  it("keeps no entry list after a send that omp refused with a throw (C6)", async () => {
    const { fake, host } = makeFakeHost();
    const failure = new Error("sendMessage failed");
    const delivery = makeDelivery({
      host: {
        ...host,
        sendMessage: () => {
          throw failure;
        },
      },
      clock,
      retain: async () => true,
    });
    delivery.attach(REG_A);
    const watched = ((): WeakRef<Array<unknown>> => {
      const entries: Array<unknown> = Array.from({ length: 1_000 }, () => ({ type: "message" }));
      fake.state = { ...fake.state, entries };
      return new WeakRef(entries);
    })();
    await expect(delivery.deliver(REG_A, sendBody())).rejects.toBe(failure);
    fake.state = stateFor(SESSION_A);
    await collectGarbage();
    expect(watched.deref()).toBeUndefined();
  });

  it("ends every active watch unknown on one failed read, and a later delivery still confirms", async () => {
    const { fake, host } = makeFakeHost();
    const failure = new Error("getEntries failed");
    let failReads = false;
    let failedReads = 0;
    const delivery = makeDelivery({
      host: {
        ...host,
        entries: () => {
          if (!failReads) return host.entries();
          failedReads += 1;
          throw failure;
        },
      },
      clock,
      retain: async () => true,
    });
    delivery.attach(REG_A);
    fake.holdAppends = true;
    const first = sendBody();
    const second = sendBody();
    const firstState = peek(delivery.deliver(REG_A, first));
    const secondState = peek(delivery.deliver(REG_A, second));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect(fake.sentIds()).toEqual([first.messageId, second.messageId]);
    expect(firstState.value?.outcome).toBe("submitted");
    expect(secondState.value?.outcome).toBe("submitted");
    expect(cancelOf(delivery, first.messageId)).toBe("submitted");
    expect(cancelOf(delivery, second.messageId)).toBe("submitted");
    // The transcript read fails in the next check, long before the 10 minute limit.
    failReads = true;
    await vi.advanceTimersByTimeAsync(LATE_WATCH_INTERVAL_MS);
    expect(failedReads).toBe(1);
    expect(cancelOf(delivery, first.messageId)).toBe("unknown");
    expect(cancelOf(delivery, second.messageId)).toBe("unknown");
    // No watch is left to read again, and a late append does not change a finished outcome.
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS * 3);
    expect(failedReads).toBe(1);
    expect(cancelOf(delivery, first.messageId)).toBe("unknown");
    expect(cancelOf(delivery, second.messageId)).toBe("unknown");
    // Reads work again: a fresh delivery confirms from its own append.
    failReads = false;
    fake.holdAppends = false;
    const fresh = sendBody();
    expect(await delivery.deliver(REG_A, fresh)).toEqual({
      outcome: "delivered",
      messageId: fresh.messageId,
      instanceId: REG_A.instanceId,
    });
    expect(fake.state.entries.map(talkMessageId)).toEqual([
      first.messageId,
      second.messageId,
      fresh.messageId,
    ]);
    expect(cancelOf(delivery, fresh.messageId)).toBe("delivered");
  });
});

describe("guard (E3)", () => {
  it("answers not-live while the extension is inactive, also when the check throws", async () => {
    const { fake, delivery } = setup();
    fake.active = false;
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("not-live");
    fake.active = true;
    fake.activeThrows = true;
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("not-live");
    expect(fake.sent).toEqual([]);
  });

  it("answers not-live for a registration that is not the current one", async () => {
    const { fake, delivery } = setup();
    expect((await delivery.deliver(REG_A2, sendBody())).outcome).toBe("not-live");
    delivery.detach();
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("not-live");
    expect(fake.sent).toEqual([]);
  });

  it("reports a session id change that no hook announced and answers not-live", async () => {
    const { fake, delivery } = setup();
    fake.reset(SESSION_B);
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("not-live");
    expect(fake.unseen).toEqual([REG_A]);
    expect(fake.sent).toEqual([]);
  });
});

describe("transition hold (E2)", () => {
  it("lets a delivery that a transition overlaps land in the old session", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    const body = sendBody();
    const delivered = peek(delivery.deliver(REG_A, body));
    // omp starts the transition in the same tick; the before-handler waits for the append.
    const before = peek(delivery.beforeTransition({ kind: "switch", reason: "new" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(before.done).toBe(false);
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(10);
    expect(before.done).toBe(true);
    expect(delivered.value?.outcome).toBe("delivered");
    // omp resets the session in place after the handler returned.
    const old = fake.reset(SESSION_B);
    delivery.afterTransition({ kind: "switch", reason: "new", previousSessionFile: old.file });
    expect(old.entries.map(talkMessageId)).toEqual([body.messageId]);
    expect(fake.state.entries).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
  });

  it("reads not-live when the append lands after the before-handler stopped waiting", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    const body = sendBody();
    const state = peek(delivery.deliver(REG_A, body));
    const before = peek(delivery.beforeTransition({ kind: "switch", reason: "new" }));
    await vi.advanceTimersByTimeAsync(SEND_WAIT_MS - 1);
    expect(before.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // The handler returns without a cancel.
    expect(before.done).toBe(true);
    expect(before.value).toBeUndefined();
    expect(state.value?.outcome).toBe("submitted");
    const old = fake.reset(SESSION_B);
    delivery.afterTransition({ kind: "switch", reason: "new", previousSessionFile: old.file });
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(LATE_WATCH_INTERVAL_MS);
    expect(cancelOf(delivery, body.messageId)).toBe("not-live");
    expect(old.entries.map(talkMessageId)).toEqual([body.messageId]);
    expect(fake.state.entries).toEqual([]);
  });

  it("keeps the gate closed while a before-handler runs, past another hold's deadline", async () => {
    const { fake, delivery } = setup();
    fake.holdAppends = true;
    void delivery.deliver(REG_A, sendBody());
    // t = 0: the first handler waits 20 s for the send in flight and leaves a hold until t = 50 s.
    void delivery.beforeTransition({ kind: "tree" });
    await vi.advanceTimersByTimeAsync(45_000);
    // t = 45 s: a second handler starts and waits until t = 65 s.
    const second = peek(delivery.beforeTransition({ kind: "branch", reason: "branch" }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(delivery.gateOpen).toBe(false);
    const held = sendBody();
    expect((await delivery.deliver(REG_A, held)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(9_000);
    expect(second.done).toBe(false);
    expect(fake.sentIds()).not.toContain(held.messageId);
    await vi.advanceTimersByTimeAsync(1_000);
    // t = 65 s: the second handler returned; its hold lasts until t = 95 s.
    expect(second.done).toBe(true);
    expect(delivery.gateOpen).toBe(false);
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
    expect(fake.sentIds()).not.toContain(held.messageId);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivery.gateOpen).toBe(true);
    expect(fake.sentIds()).not.toContain(held.messageId);
    await freshTask();
    expect(fake.sentIds()).toContain(held.messageId);
  });

  it("removes a hold when exactly one hold matches the after-event", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: "new" });
    const body = sendBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    delivery.afterTransition({
      kind: "switch",
      reason: "new",
      previousSessionFile: fake.state.file,
    });
    expect(delivery.gateOpen).toBe(true);
    // The held message never goes out in the task of the after-event.
    await flushMicrotasks();
    expect(fake.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.sentIds()).toEqual([body.messageId]);
    await flushMicrotasks();
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
  });

  it("removes no hold when two holds match, and ends each 30 s after its own handler returned", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: "new" });
    await vi.advanceTimersByTimeAsync(10_000);
    await delivery.beforeTransition({ kind: "switch", reason: "new" });
    const body = sendBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    delivery.afterTransition({
      kind: "switch",
      reason: "new",
      previousSessionFile: fake.state.file,
    });
    await vi.advanceTimersByTimeAsync(HOLD_MS - 10_000);
    // The first hold ended at 30 s; the second lasts until 40 s.
    expect(delivery.gateOpen).toBe(false);
    expect(fake.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(delivery.gateOpen).toBe(true);
    await freshTask();
    expect(fake.sentIds()).toEqual([body.messageId]);
  });

  it.each([
    ["another kind", { kind: "branch", reason: "new" }],
    ["another reason", { kind: "switch", reason: "fork" }],
    [
      "another session file",
      { kind: "switch", reason: "new", previousSessionFile: "/other.jsonl" },
    ],
  ] as const)("removes no hold for an after-event of %s", async (_name, event) => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: "new" });
    delivery.afterTransition(event);
    expect(delivery.gateOpen).toBe(false);
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(delivery.gateOpen).toBe(true);
    expect(fake.sent).toEqual([]);
  });

  it("matches by kind alone when the events carry no reason or file", async () => {
    const { delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: undefined });
    delivery.afterTransition({ kind: "switch", reason: "new", previousSessionFile: undefined });
    expect(delivery.gateOpen).toBe(true);
  });

  it("lets an after-event whose before-event was missed end the one hold that it matches (E1 limit)", async () => {
    const { fake, delivery } = setup();
    // The outer transition: a tree navigation. The nested one ran while the extension was suspended.
    await delivery.beforeTransition({ kind: "tree" });
    delivery.afterTransition({
      kind: "branch",
      reason: "branch",
      previousSessionFile: fake.state.file,
    });
    expect(delivery.gateOpen).toBe(false);
    // Tree events carry no data, so the nested tree's after-event matches the outer hold.
    delivery.afterTransition({ kind: "tree" });
    expect(delivery.gateOpen).toBe(true);
  });

  it("releases a held message from a fresh task 30 s after a cancelled transition", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: "new" });
    const body = sendBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
    expect(fake.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.sent).toEqual([]);
    await freshTask();
    expect(fake.sentIds()).toEqual([body.messageId]);
    await flushMicrotasks();
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
  });

  it("sends a held message from a fresh task after the after-event also when the wall clock jumped ahead (C7)", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const body = sendBody({ noWake: true });
    // A busy session queues the message and plans a try in 100 ms.
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    fake.idle = true;
    await delivery.beforeTransition({ kind: "switch", reason: "resume" });
    vi.setSystemTime(Date.now() + 60 * 60 * 1_000);
    delivery.afterTransition({
      kind: "switch",
      reason: "resume",
      previousSessionFile: fake.state.file,
    });
    await freshTask();
    expect(fake.sentIds()).toEqual([body.messageId]);
  });

  it("keeps the queue across a session_switch that keeps the session id", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: "resume" });
    const body = sendBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    // A resume of the current session file: the id stays.
    delivery.afterTransition({
      kind: "switch",
      reason: "resume",
      previousSessionFile: fake.state.file,
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
    expect(fake.state.entries.map(talkMessageId)).toEqual([body.messageId]);
  });

  it("holds and then delivers when the session id changes and returns while a transition is pending", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: "resume" });
    // The resume loaded the target session, then rolled back before its session_switch.
    const original = fake.reset(SESSION_B);
    const body = sendBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    fake.state = original;
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await freshTask();
    await flushMicrotasks();
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
    expect(original.entries.map(talkMessageId)).toEqual([body.messageId]);
    expect(fake.unseen).toEqual([]);
  });
});

describe("results, queue, and busy rules (E5)", () => {
  it.each(["tui", "rpc"] as const)(
    "queues for a busy %s session and delivers when idle",
    async (mode) => {
      const { fake, delivery } = setup();
      fake.mode = mode;
      fake.idle = false;
      const first = sendBody({ noWake: true });
      const second = sendBody({ noWake: true });
      expect((await delivery.deliver(REG_A, first)).outcome).toBe("queued");
      expect((await delivery.deliver(REG_A, second)).outcome).toBe("queued");
      expect(delivery.queued).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake.sent).toEqual([]);
      fake.idle = true;
      await vi.advanceTimersByTimeAsync(1_000);
      // First in, first out, each from its own task.
      expect(fake.sentIds()).toEqual([first.messageId, second.messageId]);
      expect(cancelOf(delivery, first.messageId)).toBe("delivered");
      expect(cancelOf(delivery, second.messageId)).toBe("delivered");
      expect(delivery.queued).toEqual([]);
    },
  );

  it("queues for an idle session with pending messages", async () => {
    const { fake, delivery } = setup();
    fake.mode = "rpc";
    fake.pendingMessages = true;
    const body = sendBody({ noWake: true });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    fake.pendingMessages = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
  });

  it.each(["print", "json"] as const)("answers busy for a busy %s session", async (mode) => {
    const { fake, delivery } = setup();
    fake.mode = mode;
    fake.idle = false;
    const body = sendBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("busy");
    expect(cancelOf(delivery, body.messageId)).toBe("not-found");
    fake.idle = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.sent).toEqual([]);
  });

  it("puts a message behind queued ones even when the session is idle", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const first = sendBody({ noWake: true });
    expect((await delivery.deliver(REG_A, first)).outcome).toBe("queued");
    fake.idle = true;
    const second = sendBody();
    expect((await delivery.deliver(REG_A, second)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.sentIds()).toEqual([first.messageId, second.messageId]);
  });

  it("cancels a queued message, which then never goes out", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const body = sendBody({ noWake: true });
    const result = await delivery.deliver(REG_A, body);
    expect(result).toEqual({
      outcome: "queued",
      messageId: body.messageId,
      instanceId: REG_A.instanceId,
    });
    expect(cancelOf(delivery, body.messageId)).toBe("cancelled");
    expect(delivery.queued).toEqual([]);
    fake.idle = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.sent).toEqual([]);
    expect(cancelOf(delivery, body.messageId)).toBe("cancelled");
    expect(cancelOf(delivery, "00000000000000ff")).toBe("not-found");
  });

  it("withdraws a queued message only for the cancel key of its sender, not for its sender session id alone", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const body = sendBody({ noWake: true, cancelKey: SENDER_KEY });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    const cancel = (messageId: string, key: Partial<{ cancelKey: string }>) =>
      delivery.cancel(REG_A, { messageId, senderSessionId: SENDER, ...key }).outcome;
    expect(cancel(body.messageId, {})).toBe("not-found");
    expect(cancel(body.messageId, { cancelKey: OTHER_KEY })).toBe("not-found");
    expect(delivery.queued).toHaveLength(1);
    expect(cancel(body.messageId, { cancelKey: SENDER_KEY })).toBe("cancelled");
    expect(delivery.queued).toEqual([]);
    const keyless = Struct.omit(sendBody({ noWake: true }), ["cancelKey"]);
    expect((await delivery.deliver(REG_A, keyless)).outcome).toBe("queued");
    expect(cancel(keyless.messageId, {})).toBe("not-found");
    expect(cancel(keyless.messageId, { cancelKey: SENDER_KEY })).toBe("not-found");
    expect(delivery.queued).toHaveLength(1);
  });

  it("drops the queue with the registration, which then reads not-live", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const body = sendBody({ noWake: true });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    delivery.detach();
    expect(delivery.queued).toEqual([]);
    expect(cancelOf(delivery, body.messageId)).toBe("not-live");
    delivery.attach(REG_A2);
    // The new registration does not own the message of the old one.
    expect(cancelOf(delivery, body.messageId, REG_A2)).toBe("not-found");
    fake.idle = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.sent).toEqual([]);
  });

  it.each<[string, (delivery: TalkDelivery) => void]>([
    [
      "a detach and a new attach",
      (delivery) => {
        delivery.detach();
        delivery.attach(REG_A2);
      },
    ],
    [
      "an attach of another registration",
      (delivery) => {
        delivery.attach(REG_A2);
      },
    ],
  ])(
    "drops the planned try of the old queue at %s, so a new queue waits for its own",
    async (_name, reattach) => {
      const { fake, delivery } = setup();
      fake.idle = false;
      const old = sendBody({ noWake: true });
      expect((await delivery.deliver(REG_A, old)).outcome).toBe("queued");
      await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS / 2);
      reattach(delivery);
      const next = sendBody({ noWake: true });
      expect((await delivery.deliver(REG_A2, next)).outcome).toBe("queued");
      fake.idle = true;
      // The try of the old queue was due 100 ms after its message; the new queue plans its own.
      await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS - 1);
      expect(fake.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.sentIds()).toEqual([next.messageId]);
      await flushMicrotasks();
      expect(cancelOf(delivery, next.messageId, REG_A2)).toBe("delivered");
    },
  );

  it("moves a planned try earlier when a hold ends, and a later plan does not postpone it", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const first = sendBody({ noWake: true });
    // A busy session queues the message and plans a try in 100 ms.
    expect((await delivery.deliver(REG_A, first)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS / 2);
    fake.idle = true;
    await delivery.beforeTransition({ kind: "switch", reason: "resume" });
    // The ended hold plans a try from a fresh task, before the one that the busy session planned.
    delivery.afterTransition({
      kind: "switch",
      reason: "resume",
      previousSessionFile: fake.state.file,
    });
    // A message behind the queue plans a try in 100 ms, which is later.
    const second = sendBody();
    expect((await delivery.deliver(REG_A, second)).outcome).toBe("queued");
    await freshTask();
    expect(fake.sentIds()).toEqual([first.messageId, second.messageId]);
  });

  it("answers busy beyond 64 queued messages, before it keeps a record or a pending ask (C8)", async () => {
    const { delivery } = setup();
    await delivery.beforeTransition({ kind: "tree" });
    const first = sendBody();
    expect((await delivery.deliver(REG_A, first)).outcome).toBe("queued");
    for (let count = 1; count < MAX_QUEUED_MESSAGES; count += 1)
      expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("queued");
    const over = askBody();
    expect((await delivery.deliver(REG_A, over)).outcome).toBe("busy");
    expect(delivery.queued).toHaveLength(MAX_QUEUED_MESSAGES);
    expect(cancelOf(delivery, over.messageId)).toBe("not-found");
    expect(delivery.pending.list(REG_A)).toEqual([]);
    // A cancelled message frees its place.
    expect(cancelOf(delivery, first.messageId)).toBe("cancelled");
    expect((await delivery.deliver(REG_A, askBody())).outcome).toBe("queued");
    expect(delivery.pending.list(REG_A)).toHaveLength(1);
  });

  it("answers busy at the first wire-valid message that would pass 4 MiB of queued text, and frees the bytes as messages leave (C8)", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    // The longest text of a body that the 512 KiB wire limit still lets through.
    const overhead = messageBytes(
      await Effect.runPromise(encodeDeliverBody(sendBody({ noWake: true, text: "" }))),
    );
    const largest = (): DeliverBody =>
      sendBody({ noWake: true, text: "x".repeat(MAX_MESSAGE_BYTES - overhead) });
    expect(messageBytes(await Effect.runPromise(encodeDeliverBody(largest())))).toBe(
      MAX_MESSAGE_BYTES,
    );
    const tooLarge = await Effect.runPromise(
      Effect.flip(
        encodeDeliverBody(
          sendBody({ noWake: true, text: "x".repeat(MAX_MESSAGE_BYTES - overhead + 1) }),
        ),
      ),
    );
    expect(tooLarge._tag).toBe("TalkMessageTooLarge");
    const nearLargest = (): DeliverBody =>
      sendBody({ noWake: true, text: "x".repeat(MAX_MESSAGE_BYTES - overhead - 64) });
    const sessionIdBytes = Buffer.byteLength(SENDER, "utf8");
    const contentBytes =
      Buffer.byteLength(formatDelivery(nearLargest()).content, "utf8") + sessionIdBytes;
    const fit = Math.floor(MAX_QUEUED_BYTES / contentBytes);
    // The byte limit, not the count limit, refuses the next one.
    expect(fit).toBeLessThan(MAX_QUEUED_MESSAGES);
    const queued: Array<DeliverBody> = [];
    for (let count = 0; count < fit; count += 1) {
      const body = nearLargest();
      queued.push(body);
      expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    }
    const refused = largest();
    expect((await delivery.deliver(REG_A, refused)).outcome).toBe("busy");
    expect(delivery.queued).toHaveLength(fit);
    expect(cancelOf(delivery, refused.messageId)).toBe("not-found");
    // A small message still fits in the rest.
    const small = sendBody({ noWake: true });
    expect(
      Buffer.byteLength(formatDelivery(small).content, "utf8") + sessionIdBytes,
    ).toBeLessThanOrEqual(MAX_QUEUED_BYTES - fit * contentBytes);
    expect((await delivery.deliver(REG_A, small)).outcome).toBe("queued");
    // A cancelled message frees its bytes.
    expect(cancelOf(delivery, queued[0]?.messageId ?? "")).toBe("cancelled");
    expect((await delivery.deliver(REG_A, largest())).outcome).toBe("queued");
    // Sent messages free theirs: the queue takes as many again.
    fake.idle = true;
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * (fit + 2) * 2);
    expect(delivery.queued).toEqual([]);
    fake.idle = false;
    for (let count = 0; count < fit; count += 1)
      expect((await delivery.deliver(REG_A, nearLargest())).outcome).toBe("queued");
    expect((await delivery.deliver(REG_A, largest())).outcome).toBe("busy");
  });

  it("counts the bytes of a message only when it joins the queue, after the count check", async () => {
    const { fake, delivery } = setup();
    const sizes = vi.spyOn(Buffer, "byteLength");
    const sizedTexts = (): Array<string> =>
      sizes.mock.calls.flatMap(([value]) => (typeof value === "string" ? [value] : []));
    try {
      const immediate = sendBody({ text: "goes out at once" });
      expect((await delivery.deliver(REG_A, immediate)).outcome).toBe("delivered");
      expect(sizedTexts()).not.toContain(formatDelivery(immediate).content);
      fake.idle = false;
      const queued = sendBody({ noWake: true, text: "joins the queue" });
      expect((await delivery.deliver(REG_A, queued)).outcome).toBe("queued");
      expect(sizedTexts()).toContain(formatDelivery(queued).content);
      for (let count = 1; count < MAX_QUEUED_MESSAGES; count += 1)
        expect((await delivery.deliver(REG_A, sendBody({ noWake: true }))).outcome).toBe("queued");
      const refused = sendBody({ noWake: true, text: "the queue is full" });
      expect((await delivery.deliver(REG_A, refused)).outcome).toBe("busy");
      expect(sizedTexts()).not.toContain(formatDelivery(refused).content);
    } finally {
      sizes.mockRestore();
    }
  });
});

describe("asks and replies at the receiver (E6)", () => {
  it("retains the reply route before it accepts an ask and lists the ask as pending", async () => {
    const retained: Array<{ readonly pair: Target; readonly sentBefore: number }> = [];
    const { fake, delivery } = setup(async (pair) => {
      retained.push({ pair, sentBefore: fake.sent.length });
      return true;
    });
    const body = askBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
    expect(retained).toEqual([{ pair: ASKER, sentBefore: 0 }]);
    expect(fake.sent).toHaveLength(1);
    const key = fake.sent[0]?.message.details.askId ?? "";
    expect(fake.sent[0]?.message.content).toBe(formatDelivery({ ...body, messageId: key }).content);
    expect(delivery.pending.list(REG_A).map((entry) => [entry.askId, entry.messageId])).toEqual([
      [key, body.messageId],
    ]);
  });

  it("answers busy to an ask whose pending ask would make the pending asks keep more than 4 MiB, before it keeps a record or a pending ask", async () => {
    const { fake, delivery } = setup();
    const large = () =>
      askBody({ from: { name: "a".repeat(500_000), cwd: "/w", sessionId: SENDER } });
    for (let count = 0; count < 8; count += 1)
      expect((await delivery.deliver(REG_A, large())).outcome).toBe("delivered");
    const over = large();
    expect((await delivery.deliver(REG_A, over)).outcome).toBe("busy");
    expect(delivery.pending.list(REG_A)).toHaveLength(8);
    expect(cancelOf(delivery, over.messageId)).toBe("not-found");
    expect(fake.sent).toHaveLength(8);
    expect((await delivery.deliver(REG_A, sendBody())).outcome).toBe("delivered");
  });

  it("answers no-reply-route and sends nothing when the route cannot be retained", async () => {
    const { fake, delivery } = setup(async () => false);
    expect((await delivery.deliver(REG_A, askBody())).outcome).toBe("no-reply-route");
    expect(fake.sent).toEqual([]);
    expect(delivery.pending.list(REG_A)).toEqual([]);
  });

  it("removes the pending ask of a cancelled or dropped message", async () => {
    const { delivery } = setup();
    await delivery.beforeTransition({ kind: "tree" });
    const cancelled = askBody();
    const dropped = askBody();
    await delivery.deliver(REG_A, cancelled);
    await delivery.deliver(REG_A, dropped);
    expect(delivery.pending.list(REG_A)).toHaveLength(2);
    cancelOf(delivery, cancelled.messageId);
    expect(delivery.pending.list(REG_A).map((entry) => entry.messageId)).toEqual([
      dropped.messageId,
    ]);
    delivery.detach();
    expect(delivery.pending.list(REG_A)).toEqual([]);
    // The asks ended with their registration: a new one of the same session sees none (C1).
    delivery.attach(REG_A);
    expect(delivery.pending.list(REG_A)).toEqual([]);
  });

  it("ends the pending asks when a new registration replaces the old one (C1)", async () => {
    const { delivery } = setup();
    const body = askBody();
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
    expect(delivery.pending.list(REG_A)).toHaveLength(1);
    delivery.attach(REG_A2);
    expect(delivery.pending.list(REG_A)).toEqual([]);
    expect(delivery.pending.list(REG_A2)).toEqual([]);
  });

  it("delivers a main reply without a waiter as a message", async () => {
    const { fake, delivery } = setup();
    const body = replyBody({ origin: "main" });
    expect(await delivery.receiveReply(REG_A, body)).toEqual({
      outcome: "delivered",
      messageId: body.messageId,
      instanceId: REG_A.instanceId,
    });
    expect(fake.sent[0]?.message.content).toBe(formatReply(body).content);
  });

  it("follows the busy rules for a main reply without a waiter", async () => {
    const { fake, delivery } = setup();
    fake.mode = "print";
    fake.idle = false;
    expect((await delivery.receiveReply(REG_A, replyBody())).outcome).toBe("busy");
  });

  it("drops a sub reply without a waiter", async () => {
    const { fake, delivery } = setup();
    expect((await delivery.receiveReply(REG_A, replyBody({ origin: "sub" }))).outcome).toBe(
      "not-found",
    );
    expect(fake.sent).toEqual([]);
  });
});

describe("message details (#251 G5)", () => {
  /** The details of the one landed entry, decoded with its content. */
  const landedDetails = (fake: FakeSession) => {
    expect(fake.state.entries).toHaveLength(1);
    const decoded = decodeTalkMessage(fake.state.entries[0]);
    if (decoded === undefined) throw new Error("the landed entry does not decode");
    return decoded;
  };

  const attachments: ReadonlyArray<Attachment> = [
    { type: "file", name: "a.ts", content: "export {};" },
    { type: "context", name: "notes", content: "**Attachment (file): `x`**" },
  ];

  it("writes versioned details for a send that decode, and the watch confirms it", async () => {
    const { fake, delivery } = setup();
    const body = sendBody({ text: "line 1\nline 2", attachments, sentAt: 1_700_000_000_000 });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
    const { content, details } = landedDetails(fake);
    expect(content).toBe(formatDelivery(body).content);
    expect(details).toEqual({
      v: 1,
      messageId: body.messageId,
      kind: "message",
      from: body.from,
      sentAt: body.sentAt,
      attachments: [
        { kind: "file", name: "a.ts" },
        { kind: "context", name: "notes" },
      ],
      body: formatDelivery(body).body,
    });
    expect(content.slice(details.body.start, details.body.end)).toBe(body.text);
    expect(talkMessageId(fake.state.entries[0])).toBe(body.messageId);
  });

  it("writes the kind ask and the ask id for an ask", async () => {
    const { fake, delivery } = setup();
    const body = askBody({ text: "one\ntwo\nthree" });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
    const { content, details } = landedDetails(fake);
    expect(details.kind).toBe("ask");
    expect(details.askId).toMatch(/^[0-9a-f]{16}$/u);
    expect(details.askId).not.toBe(body.messageId);
    expect(delivery.pending.list(REG_A).map((entry) => entry.askId)).toEqual([details.askId]);
    expect(content.slice(details.body.start, details.body.end)).toBe(body.text);
  });

  it("writes the kind reply and the ask that it answers for a main reply", async () => {
    const { fake, delivery } = setup();
    const body = replyBody({ origin: "main" });
    expect((await delivery.receiveReply(REG_A, body)).outcome).toBe("delivered");
    const { content, details } = landedDetails(fake);
    expect(details.kind).toBe("reply");
    expect(details.askId).toBe(body.askId);
    expect(details.messageId).toBe(body.messageId);
    expect(content.slice(details.body.start, details.body.end)).toBe(body.text);
  });

  it("writes the kind handover with a wake for a handover (#251 G6)", async () => {
    const { fake, delivery } = setup();
    const body = sendBody({ kind: "handover", text: "## Next task\nShip it." });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
    const { content, details } = landedDetails(fake);
    expect(details.kind).toBe("handover");
    expect(details.askId).toBeUndefined();
    expect(content.startsWith("**Handover from ")).toBe(true);
    expect(content.slice(details.body.start, details.body.end)).toBe(body.text);
    expect(fake.sent[0]?.options).toEqual({ triggerTurn: true });
  });

  it("keeps the details of a queued message until it goes out, and the watch confirms it", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "tree" });
    const body = askBody({ attachments });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    delivery.afterTransition({ kind: "tree" });
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS);
    await flushMicrotasks();
    const { details } = landedDetails(fake);
    expect(details.kind).toBe("ask");
    expect(details.attachments.map((attachment) => attachment.kind)).toEqual(["file", "context"]);
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");
  });
});

describe("request handlers", () => {
  const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

  const handlersFor = (delivery: TalkDelivery | undefined) => {
    const asks = makeAskStore(clock);
    asks.noteAgent({ id: "asker", parentId: undefined, main: true });
    asks.setRegistration("asker", { registration: ASKER, isCurrent: () => true });
    const handlers = new Map(
      talkRequestHandlers({
        receiverFor: (registration) =>
          delivery !== undefined && registration.instanceId === delivery.registration?.instanceId
            ? delivery
            : undefined,
        asks,
      }),
    );
    const call = (kind: string, json: Schema.Json, registration: Target = REG_A) => {
      const handler = handlers.get(kind);
      if (handler === undefined) throw new Error(`no handler for ${kind}`);
      return run(handler(json, { registration, kind }));
    };
    return { asks, call, kinds: [...handlers.keys()] };
  };

  it("handles deliver, reply, and cancel with the Step 1 codecs", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const { call, kinds } = handlersFor(delivery);
    expect([...kinds].sort()).toEqual([CANCEL_KIND, DELIVER_KIND, REPLY_KIND].sort());
    const body = sendBody({ noWake: true });
    expect(await call(DELIVER_KIND, await run(encodeDeliverBody(body)))).toEqual({
      outcome: "queued",
      messageId: body.messageId,
      instanceId: REG_A.instanceId,
    });
    expect(
      await call(
        CANCEL_KIND,
        await run(
          encodeCancelBody({
            messageId: body.messageId,
            senderSessionId: SENDER,
            cancelKey: SENDER_KEY,
          }),
        ),
      ),
    ).toEqual({ outcome: "cancelled", messageId: body.messageId, instanceId: REG_A.instanceId });
    expect(
      await call(DELIVER_KIND, await run(encodeDeliverBody(sendBody())), REG_A2),
    ).toMatchObject({
      outcome: "not-live",
    });
  });

  it("completes a matching waiter before the busy rules, without a transcript append", async () => {
    const { fake, delivery } = setup();
    fake.mode = "print";
    fake.idle = false;
    const { asks, call } = handlersFor(delivery);
    const askId = nextMessageId();
    const replier = REG_A;
    const waiting = asks.ask({
      agent: { id: "asker", parentId: undefined, main: true },
      wait: true,
      askId,
      target: replier,
      ended: async () => false,
      deliver: async () => ({
        outcome: "delivered",
        messageId: askId,
        instanceId: replier.instanceId,
      }),
    });
    await flushMicrotasks();
    const reply = replyBody({ askId, replier, origin: "main" });
    expect(await call(REPLY_KIND, await run(encodeReplyBody(reply)))).toEqual({
      outcome: "delivered",
      messageId: reply.messageId,
      instanceId: REG_A.instanceId,
    });
    expect(await waiting).toMatchObject({ _tag: "Replied", reply });
    expect(fake.sent).toEqual([]);
  });

  it("drops a sub reply that matches no waiter, also after the ask timed out", async () => {
    const { fake, delivery } = setup();
    const { asks, call } = handlersFor(delivery);
    const askId = nextMessageId();
    const waiting = asks.ask({
      agent: { id: "asker", parentId: undefined, main: true },
      wait: true,
      askId,
      target: REG_A,
      timeoutMs: 1_000,
      ended: async () => false,
      deliver: async () => ({
        outcome: "delivered",
        messageId: askId,
        instanceId: REG_A.instanceId,
      }),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await waiting)._tag).toBe("TimedOut");
    const reply = replyBody({ askId, replier: REG_A, origin: "sub" });
    expect(await call(REPLY_KIND, await run(encodeReplyBody(reply)))).toMatchObject({
      outcome: "not-found",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.sent).toEqual([]);
    expect(fake.state.entries).toEqual([]);
  });

  it("answers not-live for a registration without a receiver", async () => {
    const { call } = handlersFor(undefined);
    expect(await call(REPLY_KIND, await run(encodeReplyBody(replyBody())))).toMatchObject({
      outcome: "not-live",
    });
    expect(
      await call(
        CANCEL_KIND,
        await run(encodeCancelBody({ messageId: nextMessageId(), senderSessionId: SENDER })),
      ),
    ).toMatchObject({ outcome: "not-live" });
  });
});

describe("delivery to a working session (#571)", () => {
  const ASIDE: SendOptions = { triggerTurn: true, deliverAs: "aside" };

  const landSent = (fake: FakeSession, index: number): void => {
    const sent = fake.sent[index];
    if (sent === undefined) throw new Error(`no send ${index}`);
    fake.state.entries.push({
      type: "custom_message",
      customType: sent.message.customType,
      content: sent.message.content,
      display: sent.message.display,
      details: sent.message.details,
    });
  };

  it("hands a message that asks for a turn to omp as an aside at once and keeps no queue entry", async () => {
    const working: ReadonlyArray<{
      readonly mode: SessionMode;
      readonly idle: boolean;
      readonly pendingMessages: boolean;
    }> = [
      { mode: "tui", idle: false, pendingMessages: false },
      { mode: "rpc", idle: false, pendingMessages: false },
      { mode: "tui", idle: true, pendingMessages: true },
    ];
    for (const session of working) {
      const { fake, delivery } = setup();
      fake.mode = session.mode;
      fake.idle = session.idle;
      fake.pendingMessages = session.pendingMessages;
      const bodies = [sendBody(), askBody()];
      for (const body of bodies)
        expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
      expect(delivery.queued).toEqual([]);
      expect(fake.sent.map((sent) => sent.options)).toEqual([ASIDE, ASIDE]);
      expect(fake.sent[1]?.message.details.askId).not.toBe(bodies[1]?.messageId);
      expect(fake.sent.map((sent) => sent.message.content)).toEqual(
        bodies.map(
          (body, index) =>
            formatDelivery(
              body.ask === undefined
                ? body
                : { ...body, messageId: fake.sent[index]?.message.details.askId ?? "" },
            ).content,
        ),
      );
      const handoffIds = fake.sent.map((sent) => sent.message.details.handoffId);
      for (const handoffId of handoffIds) expect(handoffId).toMatch(/^[0-9a-f]{16}$/u);
      expect(new Set(handoffIds).size).toBe(2);
      expect(fake.sent.map((sent) => sent.message.details.heldMs)).toEqual([undefined, undefined]);
    }
  });

  it("keeps a noWake message for a busy session in the queue until the session is idle", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    const quiet = sendBody({ noWake: true });
    expect((await delivery.deliver(REG_A, quiet)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.sent).toEqual([]);
    const turn = sendBody();
    expect((await delivery.deliver(REG_A, turn)).outcome).toBe("delivered");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.sentIds()).toEqual([turn.messageId]);
    expect(delivery.queued).toHaveLength(1);
    fake.idle = true;
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS);
    expect(fake.sentIds()).toEqual([turn.messageId, quiet.messageId]);
    expect(fake.sent[1]?.options).toEqual({ triggerTurn: false });
    await flushMicrotasks();
    expect(cancelOf(delivery, quiet.messageId)).toBe("delivered");
  });

  it("sends the held messages without the retry delay when the gate opens, each with its held time", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "switch", reason: "resume" });
    const bodies = [sendBody(), sendBody({ noWake: true }), askBody()];
    const waits = [2_000, 3_000, 0];
    const held = [5_000, 3_000, 0];
    for (const [index, body] of bodies.entries()) {
      expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
      await vi.advanceTimersByTimeAsync(waits[index] ?? 0);
    }
    delivery.afterTransition({
      kind: "switch",
      reason: "resume",
      previousSessionFile: fake.state.file,
    });
    await vi.advanceTimersByTimeAsync(bodies.length);
    expect(fake.sentIds()).toEqual(bodies.map((body) => body.messageId));
    expect(fake.sent.map((sent) => sent.options)).toEqual([
      { triggerTurn: true },
      { triggerTurn: false },
      { triggerTurn: true },
    ]);
    for (const [index, body] of bodies.entries()) {
      const sent = fake.sent[index];
      const heldMs = sent?.message.details.heldMs;
      expect(heldMs).toBeGreaterThanOrEqual(held[index] ?? 0);
      expect(heldMs).toBeLessThanOrEqual((held[index] ?? 0) + bodies.length);
      const askId = sent?.message.details.askId ?? "";
      if (body.ask !== undefined) expect(askId).not.toBe(body.messageId);
      expect(sent?.message.content).toBe(
        formatDelivery(body.ask === undefined ? body : { ...body, messageId: askId }, heldMs)
          .content,
      );
    }
  });

  it("keeps the reservation of an aside until an entry with its handoff id appears, also after a fork, after the watch limit, and when an older entry has the same message id", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    const first = sendBody();
    const second = sendBody();
    void delivery.deliver(REG_A, first);
    void delivery.deliver(REG_A, second);
    await flushMicrotasks();
    expect(fake.sentIds()).toEqual([first.messageId, second.messageId]);
    expect(delivery.reservationCount).toBe(2);
    fake.state.entries.push({
      type: "custom_message",
      customType: TALK_MESSAGE_TYPE,
      content: "",
      display: true,
      details: { messageId: first.messageId },
    });
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect(cancelOf(delivery, first.messageId)).toBe("submitted");
    await vi.advanceTimersByTimeAsync(WATCH_LIMIT_MS);
    expect(cancelOf(delivery, first.messageId)).toBe("unknown");
    expect(cancelOf(delivery, second.messageId)).toBe("unknown");
    expect(delivery.reservationCount).toBe(2);
    await delivery.beforeTransition({ kind: "switch", reason: "fork" });
    const old = fake.reset(SESSION_B);
    fake.state.entries.push(...old.entries);
    delivery.afterTransition({ kind: "switch", reason: "fork", previousSessionFile: old.file });
    delivery.detach();
    delivery.attach({ instanceId: "00000000000000b1", sessionId: SESSION_B });
    expect(delivery.reservationCount).toBe(2);
    landSent(fake, 0);
    expect(delivery.reservationCount).toBe(1);
    landSent(fake, 1);
    expect(delivery.reservationCount).toBe(0);
  });

  it("queues a message that asks for a turn while no reservation is free, in order, and refuses a message id that it still holds", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    const asides = Array.from({ length: MAX_QUEUED_MESSAGES }, () => sendBody());
    const answers = asides.map((body) => delivery.deliver(REG_A, body));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect((await Promise.all(answers)).map((answer) => answer.outcome)).toEqual(
      asides.map(() => "submitted"),
    );
    const first = sendBody();
    const quiet = sendBody({ noWake: true });
    const second = askBody();
    for (const body of [first, quiet, second])
      expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 3);
    expect(fake.sent).toHaveLength(MAX_QUEUED_MESSAGES);
    const reserved = asides[0]?.messageId ?? "";
    for (const messageId of [first.messageId, reserved])
      expect((await delivery.deliver(REG_A, sendBody({ messageId }))).outcome).toBe("busy");
    expect(cancelOf(delivery, reserved)).toBe("submitted");
    expect(delivery.queued).toHaveLength(3);
    expect(fake.sent).toHaveLength(MAX_QUEUED_MESSAGES);
    landSent(fake, 0);
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
    expect(fake.sentIds().slice(MAX_QUEUED_MESSAGES)).toEqual([first.messageId]);
    expect(fake.sent.at(-1)?.options).toEqual(ASIDE);
    expect(cancelOf(delivery, first.messageId)).toBe("submitted");
    landSent(fake, 1);
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
    expect(fake.sentIds().slice(MAX_QUEUED_MESSAGES)).toEqual([first.messageId, second.messageId]);
    expect(delivery.queued).toHaveLength(1);
    expect(cancelOf(delivery, quiet.messageId)).toBe("cancelled");
  });

  it("waits in the before-handler of a branch or a fork for an aside in flight, and not for a new session", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.holdAppends = true;
    const body = sendBody();
    void delivery.deliver(REG_A, body);
    await flushMicrotasks();
    expect(fake.sent.map((sent) => sent.options)).toEqual([ASIDE]);
    for (const event of [
      { kind: "switch", reason: "new" },
      { kind: "switch", reason: "resume" },
      { kind: "tree" },
    ] as const) {
      const before = peek(delivery.beforeTransition(event));
      await flushMicrotasks();
      expect(before.done).toBe(true);
    }
    const waiting = [
      peek(delivery.beforeTransition({ kind: "branch", reason: "branch" })),
      peek(delivery.beforeTransition({ kind: "switch", reason: "fork" })),
    ];
    await vi.advanceTimersByTimeAsync(SEND_WAIT_MS - 1_000);
    expect(waiting.map((handler) => handler.done)).toEqual([false, false]);
    fake.releaseHeld();
    await vi.advanceTimersByTimeAsync(LATE_WATCH_INTERVAL_MS);
    expect(waiting.map((handler) => handler.done)).toEqual([true, true]);
    expect(cancelOf(delivery, body.messageId)).toBe("delivered");

    const dropped = setup();
    dropped.fake.idle = false;
    dropped.fake.refuseTurns = true;
    void dropped.delivery.deliver(REG_A, sendBody());
    await flushMicrotasks();
    expect(dropped.delivery.reservationCount).toBe(1);
    await dropped.delivery.beforeTransition({ kind: "switch", reason: "new" });
    const old = dropped.fake.reset(SESSION_B);
    dropped.delivery.afterTransition({
      kind: "switch",
      reason: "new",
      previousSessionFile: old.file,
    });
    expect(dropped.delivery.reservationCount).toBe(0);
  });

  it("lists each queued message with its sender, its send time, and its held time", async () => {
    const { delivery } = setup();
    await delivery.beforeTransition({ kind: "tree" });
    const send = sendBody({ sentAt: Date.UTC(2026, 11, 14, 9, 0, 0) });
    const reply = replyBody({ sentAt: Date.UTC(2026, 11, 14, 9, 1, 0) });
    expect((await delivery.deliver(REG_A, send)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await delivery.receiveReply(REG_A, reply)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(500);
    expect(delivery.queued).toEqual([
      { sender: "alice", sentAt: send.sentAt, heldMs: 2_500 },
      { sender: "bob", sentAt: reply.sentAt, heldMs: 500 },
    ]);
  });

  const fillReservations = async (
    fake: FakeSession,
    delivery: TalkDelivery,
    free: number,
  ): Promise<void> => {
    const fillers = 9;
    const share = Math.floor((MAX_QUEUED_BYTES - free) / fillers);
    const empty = measuredBytes(askBody({ text: "" }));
    const bodies = Array.from({ length: fillers }, (_, index) =>
      askBody({
        text: "x".repeat(
          (index === 0 ? MAX_QUEUED_BYTES - free - share * (fillers - 1) : share) - empty,
        ),
      }),
    );
    expect(bodies.reduce((sum, body) => sum + measuredBytes(body), 0)).toBe(
      MAX_QUEUED_BYTES - free,
    );
    for (const body of bodies) void delivery.deliver(REG_A, body);
    await flushMicrotasks();
    expect(fake.sent.map((sent) => sent.options)).toEqual(bodies.map(() => ASIDE));
  };

  it("reserves the bytes of the held text of a queued message, so it waits while only the bytes of its text without the held time are free", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    const target = Struct.omit(askBody({ text: "x" }), ["cancelKey"]);
    expect(Buffer.byteLength(formatDelivery(target).content, "utf8")).toBeGreaterThan(
      Buffer.byteLength(JSON.stringify(target), "utf8"),
    );
    await fillReservations(fake, delivery, measuredBytes(target));
    await delivery.beforeTransition({ kind: "tree" });
    expect((await delivery.deliver(REG_A, target)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(2_000);
    delivery.afterTransition({ kind: "tree" });
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 3);
    expect(fake.sentIds()).not.toContain(target.messageId);
    expect(delivery.queued).toHaveLength(1);
    landSent(fake, 0);
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
    expect(fake.sentIds().at(-1)).toBe(target.messageId);
    expect(fake.sent.at(-1)?.options).toEqual(ASIDE);
  });

  it("builds the held text of a queued message without its body, once it fits and not at each try before that", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    let reads = 0;
    const target = Struct.omit(
      askBody({
        text: "x",
        attachments: [
          {
            type: "context",
            name: "notes",
            get content(): string {
              reads += 1;
              return "c";
            },
          },
        ],
      }),
      ["cancelKey"],
    );
    const readsBefore = reads;
    const free = measuredBytes(target);
    const perFormat = reads - readsBefore - 1;
    expect(perFormat).toBeGreaterThan(0);
    expect(Buffer.byteLength(formatDelivery(target).content, "utf8")).toBe(free);
    await fillReservations(fake, delivery, free);
    await delivery.beforeTransition({ kind: "tree" });
    expect((await delivery.deliver(REG_A, target)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(2_000);
    const queuedReads = reads;
    delivery.afterTransition({ kind: "tree" });
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 5);
    expect(fake.sentIds()).not.toContain(target.messageId);
    expect(reads - queuedReads).toBe(0);
    landSent(fake, 0);
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
    expect(fake.sentIds().at(-1)).toBe(target.messageId);
    expect(reads - queuedReads).toBe(0);
  });

  const FROM = { name: "alice", cwd: "/work/alice", sessionId: SENDER };
  const controlNamed = (overrides: Partial<DeliverBody> = {}): DeliverBody => {
    const base = Buffer.byteLength(
      JSON.stringify(sendBody({ ...overrides, from: { ...FROM, name: "" } })),
      "utf8",
    );
    return sendBody({
      ...overrides,
      from: { ...FROM, name: "\u0001".repeat(Math.floor((MAX_MESSAGE_BYTES - base) / 6)) },
    });
  };

  it("counts the raw bytes of a body whose sender name the text collapses, so omp gets no more than 4 MiB of asides and the next one joins the queue", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    const first = controlNamed();
    expect(messageBytes(await Effect.runPromise(encodeDeliverBody(first)))).toBeLessThanOrEqual(
      MAX_MESSAGE_BYTES,
    );
    expect(Buffer.byteLength(formatDelivery(first).content, "utf8")).toBeLessThan(1_024);
    const fit = Math.floor(MAX_QUEUED_BYTES / measuredBytes(first));
    expect(fit).toBeLessThan(MAX_QUEUED_MESSAGES);
    const bodies = [first, ...Array.from({ length: fit - 1 }, () => controlNamed())];
    const answers = bodies.map((body) => delivery.deliver(REG_A, body));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect((await Promise.all(answers)).map((answer) => answer.outcome)).toEqual(
      bodies.map(() => "submitted"),
    );
    const next = delivery.deliver(REG_A, controlNamed());
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect((await next).outcome).toBe("queued");
    expect(fake.sent).toHaveLength(fit);
    expect(delivery.reservationCount).toBe(fit);
  });

  it("fits eight exact 524,288-byte aside bodies in 4 MiB using decoded-body JSON sizing and queues the ninth", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    const asks = makeAskStore(clock);
    const deliverHandler = new Map(
      talkRequestHandlers({
        receiverFor: (registration) =>
          registration.instanceId === delivery.registration?.instanceId ? delivery : undefined,
        asks,
      }),
    ).get(DELIVER_KIND);
    if (deliverHandler === undefined) throw new Error("missing deliver handler");
    const bodies = Array.from({ length: 8 }, () => exactMaxBody(controlNamed()));
    for (const body of bodies) {
      expect(messageBytes(body)).toBe(MAX_MESSAGE_BYTES);
      expect(Buffer.byteLength(formatDelivery(body).content, "utf8")).toBeLessThan(
        MAX_MESSAGE_BYTES,
      );
    }
    const callDeliver = async (body: DeliverBody) => {
      const json = await Effect.runPromise(encodeDeliverBody(body));
      return Effect.runPromise(deliverHandler(json, { registration: REG_A, kind: DELIVER_KIND }));
    };
    const answers = bodies.map(callDeliver);
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect(await Promise.all(answers)).toEqual(
      bodies.map((body) => ({
        outcome: "submitted",
        messageId: body.messageId,
        instanceId: REG_A.instanceId,
      })),
    );
    expect(delivery.reservationCount).toBe(8);
    const ninth = callDeliver(exactMaxBody(controlNamed()));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect(await ninth).toMatchObject({ outcome: "queued" });
  });

  it("admits a second message with the id of an aside whose reservation ended, and confirms each aside only by its own entry", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    const first = sendBody();
    const firstState = peek(delivery.deliver(REG_A, first));
    await flushMicrotasks();
    landSent(fake, 0);
    expect(delivery.reservationCount).toBe(0);
    const second = sendBody({ messageId: first.messageId, text: "another text" });
    const secondState = peek(delivery.deliver(REG_A, second));
    await flushMicrotasks();
    expect(fake.sent.map((sent) => sent.options)).toEqual([ASIDE, ASIDE]);
    expect(firstState.value?.outcome).toBe("delivered");
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect(secondState.value?.outcome).toBe("submitted");
    expect(delivery.reservationCount).toBe(1);
    landSent(fake, 1);
    await vi.advanceTimersByTimeAsync(LATE_WATCH_INTERVAL_MS);
    expect(cancelOf(delivery, second.messageId)).toBe("delivered");
  });

  it("gives a free reservation to the older queued message that asks for a turn, and queues a later one that arrives before the try", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    fake.refuseTurns = true;
    for (let count = 0; count < MAX_QUEUED_MESSAGES; count += 1)
      void delivery.deliver(REG_A, sendBody());
    await flushMicrotasks();
    const older = sendBody();
    expect((await delivery.deliver(REG_A, older)).outcome).toBe("queued");
    landSent(fake, 0);
    const later = sendBody();
    const laterState = peek(delivery.deliver(REG_A, later));
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
    expect(laterState.value?.outcome).toBe("queued");
    expect(fake.sentIds().slice(MAX_QUEUED_MESSAGES)).toEqual([older.messageId]);
    expect(delivery.queued).toHaveLength(1);
  });

  it("sends a queued reply with its held time in the text and in the details", async () => {
    const { fake, delivery } = setup();
    await delivery.beforeTransition({ kind: "tree" });
    const body = replyBody();
    expect((await delivery.receiveReply(REG_A, body)).outcome).toBe("queued");
    await vi.advanceTimersByTimeAsync(3_000);
    delivery.afterTransition({ kind: "tree" });
    await freshTask();
    const heldMs = fake.sent[0]?.message.details.heldMs ?? -1;
    expect(heldMs).toBeGreaterThanOrEqual(3_000);
    expect(heldMs).toBeLessThan(4_000);
    expect(fake.sent[0]?.message.content).toBe(formatReply(body, heldMs).content);
    expect(fake.sent[0]?.message.content).toContain("talk held this message for 3 s");
  });

  it("ends the reservation of an aside whose entry the watch or a before-handler read before the session id changed, and keeps one whose entry is not in the session", async () => {
    const watched = setup();
    watched.fake.idle = false;
    const seen = sendBody();
    void watched.delivery.deliver(REG_A, seen);
    await flushMicrotasks();
    expect(cancelOf(watched.delivery, seen.messageId)).toBe("delivered");
    watched.fake.reset(SESSION_B);
    expect(watched.delivery.reservationCount).toBe(0);

    const resume = async ({
      fake,
      delivery,
    }: {
      readonly fake: FakeSession;
      readonly delivery: TalkDelivery;
    }): Promise<void> => {
      await delivery.beforeTransition({ kind: "switch", reason: "resume" });
      const old = fake.reset(SESSION_B);
      delivery.afterTransition({
        kind: "switch",
        reason: "resume",
        previousSessionFile: old.file,
      });
    };
    const handled = setup();
    handled.fake.idle = false;
    handled.fake.refuseTurns = true;
    void handled.delivery.deliver(REG_A, sendBody());
    await flushMicrotasks();
    landSent(handled.fake, 0);
    await resume(handled);
    expect(handled.delivery.reservationCount).toBe(0);

    const absent = setup();
    absent.fake.idle = false;
    absent.fake.refuseTurns = true;
    void absent.delivery.deliver(REG_A, sendBody());
    await flushMicrotasks();
    await resume(absent);
    expect(absent.delivery.reservationCount).toBe(1);
  });

  it("keeps no body of a queued message: its held text, its details, and its status row come from what talk formatted at acceptance", async () => {
    const { fake, delivery } = setup();
    fake.idle = false;
    let reads = 0;
    const bodies = Array.from({ length: MAX_QUEUED_MESSAGES }, () =>
      controlNamed({ noWake: true }),
    );
    const watched = bodies.map(
      (body) =>
        new Proxy<DeliverBody>(body, {
          get: (target, key, receiver) => {
            reads += 1;
            return Reflect.get(target, key, receiver);
          },
        }),
    );
    for (const body of watched)
      expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    const readsAtAcceptance = reads;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivery.queued.map((row) => row.sender)).toEqual(
      bodies.map((body) => oneLine(body.from.name)),
    );
    fake.idle = true;
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
    expect(fake.sentIds()).toEqual(bodies.map((body) => body.messageId));
    expect(reads).toBe(readsAtAcceptance);
    for (const [index, body] of bodies.entries()) {
      const message = fake.sent[index]?.message;
      const heldMs = message?.details.heldMs;
      expect(heldMs).toBeGreaterThanOrEqual(1_000);
      expect(message?.content).toBe(formatDelivery(body, heldMs).content);
      expect(message?.details.body).toEqual(formatDelivery(body, heldMs).body);
    }
  });

  const nearWireLimit = (
    make: (fill: string) => DeliverBody,
    unit: string,
    unitBytes: number,
  ): DeliverBody => {
    const base = Buffer.byteLength(JSON.stringify(make("")), "utf8");
    return make(unit.repeat(Math.floor((MAX_MESSAGE_BYTES - base) / unitBytes)));
  };

  const LONGEST_SESSION_ID = "s".repeat(MAX_SESSION_ID_LENGTH);
  const SIXTEENTH_OF_QUEUE = MAX_QUEUED_BYTES / 16;

  const sixteenthText = (make: (text: string) => DeliverBody): DeliverBody => {
    const base = Buffer.byteLength(formatDelivery(make("")).content, "utf8");
    return make("t".repeat(SIXTEENTH_OF_QUEUE - base));
  };

  const longestSessionIdNearLimit = (): DeliverBody =>
    nearWireLimit(
      (fill) =>
        sendBody({ noWake: true, text: fill, from: { ...FROM, sessionId: LONGEST_SESSION_ID } }),
      "t",
      1,
    );

  const retainedAllowance = (body: DeliverBody): number =>
    Buffer.byteLength(formatDelivery(body).content, "utf8") +
    Buffer.byteLength(body.from.sessionId, "utf8");

  /** The held time, and the keys, ids, and numbers of the details. */
  const KEPT_MARGIN_BYTES = 1_024;
  const CONTROL = "\u0001";
  const CONTROL_JSON_BYTES = 6;

  it("keeps for each queued message at most twice its text and sender session id, also for long names, folders, attachment names, and session ids", async () => {
    const fixtures: ReadonlyArray<readonly [string, () => DeliverBody]> = [
      [
        "a sender name",
        () =>
          nearWireLimit(
            (fill) => sendBody({ noWake: true, from: { ...FROM, name: `a${fill}` } }),
            CONTROL,
            CONTROL_JSON_BYTES,
          ),
      ],
      [
        "a folder",
        () =>
          nearWireLimit(
            (fill) => sendBody({ noWake: true, from: { ...FROM, cwd: fill } }),
            CONTROL,
            CONTROL_JSON_BYTES,
          ),
      ],
      [
        "an attachment name",
        () =>
          nearWireLimit(
            (fill) =>
              sendBody({
                noWake: true,
                attachments: [{ type: "context", name: `n${fill}`, content: "c" }],
              }),
            CONTROL,
            CONTROL_JSON_BYTES,
          ),
      ],
      ["a session id", longestSessionIdNearLimit],
    ];
    for (const [name, make] of fixtures) {
      const { fake, delivery } = setup();
      fake.idle = false;
      const bodies: Array<DeliverBody> = [];
      for (let count = 0; count < MAX_QUEUED_MESSAGES; count += 1) {
        const body = make();
        expect(messageBytes(await Effect.runPromise(encodeDeliverBody(body)))).toBeLessThanOrEqual(
          MAX_MESSAGE_BYTES,
        );
        if ((await delivery.deliver(REG_A, body)).outcome !== "queued") break;
        bodies.push(body);
      }
      expect(bodies.length, name).toBeGreaterThan(0);
      fake.idle = true;
      await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
      expect(fake.sentIds(), name).toEqual(bodies.map((body) => body.messageId));
      let total = 0;
      for (const [index, body] of bodies.entries()) {
        const message = fake.sent[index]?.message;
        const kept =
          Buffer.byteLength(message?.content ?? "", "utf8") +
          Buffer.byteLength(JSON.stringify(message?.details), "utf8");
        expect(kept, name).toBeLessThanOrEqual(2 * retainedAllowance(body) + KEPT_MARGIN_BYTES);
        total += kept;
      }
      expect(total, name).toBeLessThan(2 * MAX_QUEUED_BYTES);
    }
  });

  const longestAddresses = (body: DeliverBody): DeliverBody => ({
    ...body,
    from: { ...body.from, sessionId: LONGEST_SESSION_ID },
    ask: {
      origin: "main",
      replyTo: { instanceId: ASKER.instanceId, sessionId: LONGEST_SESSION_ID },
    },
  });

  const askFixtures: ReadonlyArray<readonly [string, () => DeliverBody]> = [
    [
      "a sender name",
      () =>
        nearWireLimit(
          (fill) => askBody({ from: { ...FROM, name: `a${fill}` } }),
          CONTROL,
          CONTROL_JSON_BYTES,
        ),
    ],
    [
      "a folder",
      () =>
        nearWireLimit(
          (fill) => askBody({ from: { ...FROM, cwd: fill } }),
          CONTROL,
          CONTROL_JSON_BYTES,
        ),
    ],
    [
      "session ids of 256 code units",
      () => nearWireLimit((fill) => longestAddresses(askBody({ text: fill })), "t", 1),
    ],
  ];

  const askRetainedAllowance = (body: DeliverBody, key: string): number =>
    Buffer.byteLength(formatDelivery({ ...body, messageId: key }).content, "utf8") +
    Buffer.byteLength(body.from.sessionId, "utf8") +
    Buffer.byteLength(JSON.stringify(body.ask), "utf8");

  const threadNearWireLimit = () => {
    const members = (nameLength: number) =>
      Array.from({ length: 17 }, (_, index) => ({
        instanceId: index.toString(16).padStart(16, "0"),
        name: "m".repeat(nameLength),
      }));
    const base = messageBytes({ id: "a1b2c3d4e5f60718", members: members(0) });
    return {
      id: "a1b2c3d4e5f60718",
      members: members(Math.floor((8_192 - base) / 17)),
    };
  };

  const fieldBytes = (body: DeliverBody): number =>
    Buffer.byteLength(body.from.sessionId, "utf8") +
    (body.ask === undefined ? 0 : messageBytes(body.ask)) +
    (body.thread === undefined ? 0 : messageBytes(body.thread));

  it("admits a queued message by the bytes of its text, also with session ids, a reply address, and a thread at their limits, and keeps at most 4 MiB of text plus those limits for each message", async () => {
    const thread = threadNearWireLimit();
    const fixtures: ReadonlyArray<readonly [string, (text: string) => DeliverBody]> = [
      [
        "a sender session id",
        (text) =>
          sendBody({ noWake: true, text, from: { ...FROM, sessionId: LONGEST_SESSION_ID } }),
      ],
      ["a reply address", (text) => longestAddresses(askBody({ text }))],
      ["a thread", (text) => sendBody({ noWake: true, text, thread })],
    ];
    const textBytes = (body: DeliverBody): number =>
      Buffer.byteLength(formatDelivery(body).content, "utf8");
    for (const [name, make] of fixtures) {
      await Effect.runPromise(encodeDeliverBody(make("t")));
      const filled = setup();
      await filled.delivery.beforeTransition({ kind: "tree" });
      for (let count = 0; count < 15; count += 1)
        expect((await filled.delivery.deliver(REG_A, sixteenthText(make))).outcome, name).toBe(
          "queued",
        );
      const fitting = sixteenthText(make);
      const over = make(`${fitting.text}t`);
      expect(textBytes(fitting), name).toBe(SIXTEENTH_OF_QUEUE);
      expect((await filled.delivery.deliver(REG_A, over)).outcome, name).toBe("busy");
      expect((await filled.delivery.deliver(REG_A, fitting)).outcome, name).toBe("queued");
      expect(filled.delivery.queued, name).toHaveLength(16);

      const { fake, delivery } = setup();
      await delivery.beforeTransition({ kind: "tree" });
      const bodies = Array.from({ length: MAX_QUEUED_MESSAGES }, () => make("t"));
      for (const body of bodies)
        expect((await delivery.deliver(REG_A, body)).outcome, name).toBe("queued");
      expect((await delivery.deliver(REG_A, make("t"))).outcome, name).toBe("busy");
      delivery.afterTransition({ kind: "tree" });
      await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
      expect(fake.sentIds(), name).toEqual(bodies.map((body) => body.messageId));
      for (const [index, body] of bodies.entries()) {
        const message = fake.sent[index]?.message;
        const kept =
          Buffer.byteLength(message?.content ?? "", "utf8") +
          Buffer.byteLength(JSON.stringify(message?.details), "utf8");
        expect(kept, name).toBeLessThanOrEqual(
          2 * textBytes(body) + fieldBytes(body) + KEPT_MARGIN_BYTES,
        );
      }
    }
  });

  it("keeps for each queued ask, with its pending ask, at most twice its text, sender session id, and reply address", async () => {
    for (const [name, make] of askFixtures) {
      const { fake, delivery } = setup();
      await delivery.beforeTransition({ kind: "tree" });
      const bodies: Array<DeliverBody> = [];
      for (let count = 0; count < MAX_QUEUED_MESSAGES; count += 1) {
        const body = make();
        expect(
          messageBytes(await Effect.runPromise(encodeDeliverBody(body))),
          name,
        ).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
        if ((await delivery.deliver(REG_A, body)).outcome !== "queued") break;
        bodies.push(body);
      }
      expect(bodies.length, name).toBeGreaterThan(0);
      const pendingBytes = new Map(
        delivery.pending
          .list(REG_A)
          .map((ask) => [ask.askId, Buffer.byteLength(JSON.stringify(ask), "utf8")] as const),
      );
      delivery.afterTransition({ kind: "tree" });
      await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2);
      expect(fake.sentIds(), name).toEqual(bodies.map((body) => body.messageId));
      for (const [index, body] of bodies.entries()) {
        const message = fake.sent[index]?.message;
        const key = message?.details.askId ?? "";
        const kept =
          Buffer.byteLength(message?.content ?? "", "utf8") +
          Buffer.byteLength(JSON.stringify(message?.details), "utf8") +
          (pendingBytes.get(key) ?? Number.POSITIVE_INFINITY);
        expect(kept, name).toBeLessThanOrEqual(
          2 * askRetainedAllowance(body, key) + KEPT_MARGIN_BYTES,
        );
      }
    }
  });
});

describe("asks with one id (#571)", () => {
  const OTHER_ASKER: Target = { instanceId: "00000000000000c2", sessionId: "session-other" };
  const OTHER_SENDER = { name: "mallory", cwd: "/work/mallory", sessionId: "session-mallory" };

  const pendingRows = (delivery: TalkDelivery) =>
    delivery.pending
      .list(REG_A)
      .map((ask) => [ask.askId, ask.messageId, ask.route.replyTo, ask.from]);

  it("gives each accepted ask a reply key of the receiver in its text and its details, also two asks with one message id, and keeps both pending asks", async () => {
    const { fake, delivery } = setup();
    const first = askBody();
    expect((await delivery.deliver(REG_A, first)).outcome).toBe("delivered");
    await vi.advanceTimersByTimeAsync(5_000);
    const second = askBody({
      messageId: first.messageId,
      from: OTHER_SENDER,
      ask: { origin: "main", replyTo: OTHER_ASKER },
    });
    expect((await delivery.deliver(REG_A, second)).outcome).toBe("delivered");
    const [firstKey, key] = fake.sent.map((sent) => sent.message.details.askId ?? "");
    for (const shown of [firstKey, key]) {
      expect(shown).toMatch(/^[0-9a-f]{16}$/u);
      expect(shown).not.toBe(first.messageId);
    }
    expect(key).not.toBe(firstKey);
    expect(fake.sent[1]?.message.details.messageId).toBe(first.messageId);
    expect(fake.sent[0]?.message.content).toContain(replyHint(firstKey ?? ""));
    expect(fake.sent[1]?.message.content).toContain(replyHint(key ?? ""));
    expect(pendingRows(delivery)).toEqual([
      [firstKey, first.messageId, ASKER, first.from],
      [key, first.messageId, OTHER_ASKER, OTHER_SENDER],
    ]);
    expect(delivery.pending.list(REG_A)[0]?.ageMs).toBeGreaterThanOrEqual(5_000);
  });

  it("removes only the pending ask of a queued second ask with the id of a pending ask when its sender cancels it", async () => {
    const { fake, delivery } = setup();
    const first = askBody();
    expect((await delivery.deliver(REG_A, first)).outcome).toBe("delivered");
    await delivery.beforeTransition({ kind: "tree" });
    const second = askBody({
      messageId: first.messageId,
      from: OTHER_SENDER,
      cancelKey: OTHER_KEY,
      ask: { origin: "main", replyTo: OTHER_ASKER },
    });
    expect((await delivery.deliver(REG_A, second)).outcome).toBe("queued");
    expect(pendingRows(delivery)).toHaveLength(2);
    expect(
      delivery.cancel(REG_A, {
        messageId: first.messageId,
        senderSessionId: OTHER_SENDER.sessionId,
        cancelKey: OTHER_KEY,
      }).outcome,
    ).toBe("cancelled");
    expect(pendingRows(delivery)).toEqual([
      [fake.sent[0]?.message.details.askId, first.messageId, ASKER, first.from],
    ]);
  });
});

describe("group thread (#505)", () => {
  const THREAD = "0011223344556677";
  const member = (index: number, name: string) => ({
    instanceId: index.toString(16).padStart(16, "0"),
    name,
  });

  it("writes the thread into the details", async () => {
    const long = `ev\u0007e ${"z".repeat(100)}`;
    const shown = Array.from(oneLine(long)).slice(0, 64).join("");
    const { fake, delivery } = setup();
    const body = sendBody({
      thread: { id: THREAD, members: [member(1, "alice"), member(2, long), member(3, "carol")] },
    });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("delivered");
    const landed = decodeTalkMessage(fake.state.entries[0]);
    expect(landed?.content).toBe(formatDelivery(body).content);
    expect(landed?.details).toMatchObject({
      messageId: body.messageId,
      thread: { id: THREAD, members: [member(1, "alice"), member(2, shown), member(3, "carol")] },
    });
    const asked = askBody({ thread: { id: THREAD, members: [member(1, "a"), member(2, "b")] } });
    expect((await delivery.deliver(REG_A, asked)).outcome).toBe("delivered");
    expect(fake.sent[1]?.message.details).toMatchObject({
      kind: "ask",
      thread: { id: THREAD, members: [member(1, "a"), member(2, "b")] },
    });
  });
});

describe("timer cleanup", () => {
  it("cancels active watches, aside watches, and mid-flight transition holds on a single dispose", async () => {
    const activeTimers = new Set<number>();
    let nextTimerId = 1;
    let firedAfterDispose = 0;
    let disposed = false;
    const baseClock = systemClock(() => undefined);
    const trackedClock: TalkClock = {
      now: () => baseClock.now(),
      elapsed: () => baseClock.elapsed(),
      schedule: (delayMs, callback) => {
        const id = nextTimerId;
        nextTimerId += 1;
        activeTimers.add(id);
        const cancel = baseClock.schedule(delayMs, () => {
          activeTimers.delete(id);
          if (disposed) firedAfterDispose += 1;
          callback();
        });
        return () => {
          activeTimers.delete(id);
          cancel();
        };
      },
    };
    const { fake, host } = makeFakeHost();
    fake.holdAppends = true;
    const delivery = makeDelivery({
      host,
      clock: trackedClock,
      retain: async () => true,
    });
    delivery.attach(REG_A);
    const first = delivery.deliver(REG_A, sendBody());
    await flushMicrotasks();
    fake.idle = false;
    const aside = delivery.deliver(REG_A, sendBody());
    await flushMicrotasks();
    const hold = delivery.beforeTransition({ kind: "tree" });
    await flushMicrotasks();
    expect(delivery.gateOpen).toBe(false);
    expect(activeTimers.size).toBeGreaterThan(0);
    disposed = true;
    delivery.dispose();
    expect(await first).toMatchObject({ outcome: "submitted" });
    expect(await aside).toMatchObject({ outcome: "submitted" });
    await hold;
    expect(delivery.gateOpen).toBe(true);
    expect(activeTimers.size).toBe(0);
    await vi.advanceTimersByTimeAsync(HOLD_MS + WATCH_LIMIT_MS);
    expect(firedAfterDispose).toBe(0);
  });

  it("preserves an active transition hold across detach alone until afterTransition or dispose", async () => {
    const activeTimers = new Set<number>();
    let nextTimerId = 1;
    const baseClock = systemClock(() => undefined);
    const trackedClock: TalkClock = {
      now: () => baseClock.now(),
      elapsed: () => baseClock.elapsed(),
      schedule: (delayMs, callback) => {
        const id = nextTimerId;
        nextTimerId += 1;
        activeTimers.add(id);
        const cancel = baseClock.schedule(delayMs, () => {
          activeTimers.delete(id);
          callback();
        });
        return () => {
          activeTimers.delete(id);
          cancel();
        };
      },
    };
    const { host } = makeFakeHost();
    const delivery = makeDelivery({
      host,
      clock: trackedClock,
      retain: async () => true,
    });
    delivery.attach(REG_A);
    await delivery.beforeTransition({ kind: "tree" });
    expect(delivery.gateOpen).toBe(false);
    expect(activeTimers.size).toBe(1);
    delivery.detach();
    expect(delivery.registration).toBeUndefined();
    expect(delivery.gateOpen).toBe(false);
    expect(activeTimers.size).toBe(1);
    delivery.dispose();
    expect(delivery.gateOpen).toBe(true);
    expect(activeTimers.size).toBe(0);
  });

  it("does not leave a QUEUE_RETRY_MS timer armed when the last queued message flushes", async () => {
    const scheduledDelays: Array<{ readonly delayMs: number; cancelled: boolean; fired: boolean }> =
      [];
    const baseClock = systemClock(() => undefined);
    const trackedClock: TalkClock = {
      now: () => baseClock.now(),
      elapsed: () => baseClock.elapsed(),
      schedule: (delayMs, callback) => {
        const record = { delayMs, cancelled: false, fired: false };
        scheduledDelays.push(record);
        const cancel = baseClock.schedule(delayMs, () => {
          record.fired = true;
          callback();
        });
        return () => {
          record.cancelled = true;
          cancel();
        };
      },
    };
    const { fake, host } = makeFakeHost();
    fake.idle = false;
    const delivery = makeDelivery({
      host,
      clock: trackedClock,
      retain: async () => true,
    });
    delivery.attach(REG_A);
    const body = sendBody({ noWake: true });
    expect((await delivery.deliver(REG_A, body)).outcome).toBe("queued");
    fake.idle = true;
    await vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS);
    await flushMicrotasks();
    expect(fake.sentIds()).toEqual([body.messageId]);
    const armedRetry = scheduledDelays.filter(
      (entry) => entry.delayMs === QUEUE_RETRY_MS && !entry.cancelled && !entry.fired,
    );
    expect(armedRetry).toEqual([]);
  });
});
