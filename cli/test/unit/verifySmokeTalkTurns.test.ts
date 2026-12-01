import { describe, expect, it } from "vitest";

import {
  HANDOVER_PROMPT_TEXT,
  isFixtureTurn,
  isPeerTurn,
  type JsonObject,
  offersTool,
  PeerModel,
  PONG,
  ScriptedSession,
  SLOW_PROMPT,
  TALK_TOOL,
} from "../../../.agents/skills/verify/scripts/smokeTalkTurns.ts";
import { replyHint, TRUST_LINE } from "../../talk/tool/format";

/** The fixture prompts of the sender and of the peer (`SCRIPTED_PROMPT` and `SESSION_PROMPT` in `omp-smoke.ts`). */
const SENDER_PROMPT = "Do the scripted steps.";
const PEER_PROMPT = "Reply with ok.";
const ASK_ID = "0123456789abcdef";
const TALK_TOOLS: JsonObject[] = [{ type: "function", function: { name: TALK_TOOL } }];
const SYSTEM: JsonObject = { role: "system", content: "You are omp." };
const ANSWER: JsonObject = { role: "assistant", content: "ok" };

const user = (content: string): JsonObject => ({ role: "user", content });

/** A provider request with the model id of a session. */
const request = (messages: JsonObject[], tools: JsonObject[] = TALK_TOOLS): JsonObject => ({
  model: "talk-sender",
  messages,
  tools,
});

/** An auxiliary request of omp with the model id of a session: no tools and no fixture prompt. */
const AUXILIARY = request(
  [{ role: "system", content: "Write a title." }, user("Name this session.")],
  [],
);

/** An ask as the receiving session sees it (`formatDelivery` in `cli/talk/tool/format.ts`). */
const ASK_TEXT = `**From \`sender\`** (\`/work\`)\n${TRUST_LINE}\n${replyHint(ASK_ID)}\ntalk smoke: ping`;

/** Whether `promise` has settled once the pending microtasks have run. */
async function settles(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  void promise.then(mark, mark);
  const drained = Promise.withResolvers<void>();
  setImmediate(drained.resolve);
  await drained.promise;
  return settled;
}

describe("isFixtureTurn", () => {
  it("takes a request whose user message is the prompt, with or without the talk tool", () => {
    expect(isFixtureTurn(request([SYSTEM, user(PEER_PROMPT)]), PEER_PROMPT)).toBe(true);
    expect(isFixtureTurn(request([SYSTEM, user(`${PEER_PROMPT}\n`)], []), PEER_PROMPT)).toBe(true);
  });

  it("recognizes the fixture prompt beside a host reminder in one user message", () => {
    const parts = [
      { type: "text", text: "<system-reminder>Fixture reminder</system-reminder>" },
      { type: "text", text: PEER_PROMPT },
    ];
    const turn = request([SYSTEM, { role: "user", content: parts }], []);
    expect(isFixtureTurn(turn, PEER_PROMPT)).toBe(true);
    expect(isPeerTurn(turn, PEER_PROMPT)).toBe(true);
  });

  it("refuses an auxiliary request, also one that quotes the prompt", () => {
    expect(isFixtureTurn(AUXILIARY, SENDER_PROMPT)).toBe(false);
    expect(isFixtureTurn(request([user(`Title for: ${SENDER_PROMPT}`)], []), SENDER_PROMPT)).toBe(
      false,
    );
  });

  it("refuses a handover side turn that copies the fixture conversation", () => {
    const sideTurn = request([SYSTEM, user(SENDER_PROMPT), ANSWER, user(HANDOVER_PROMPT_TEXT)]);
    expect(isFixtureTurn(sideTurn, SENDER_PROMPT)).toBe(false);
  });
});

describe("isPeerTurn", () => {
  it("takes a session that a talk message opened after a session change", () => {
    expect(isPeerTurn(request([SYSTEM, user(ASK_TEXT)]), PEER_PROMPT)).toBe(true);
  });

  it("refuses an auxiliary request", () => {
    expect(isPeerTurn(AUXILIARY, PEER_PROMPT)).toBe(false);
  });
});

describe("ScriptedSession", () => {
  it("is not started by an auxiliary request, which does not wait for a call", async () => {
    const sender = new ScriptedSession("sender", SENDER_PROMPT);
    expect(await sender.respond(AUXILIARY)).toEqual([]);
    expect(await settles(sender.firstRequest)).toBe(false);

    const first = request([SYSTEM, user(SENDER_PROMPT)]);
    const answer = sender.respond(first);
    expect(await sender.firstRequest).toBe(first);
    sender.finish();
    expect(await answer).toEqual([]);
  });

  it("starts with a fixture turn without the talk tool, so the tool check sees it", async () => {
    const sender = new ScriptedSession("sender", SENDER_PROMPT);
    const first = request([SYSTEM, user(SENDER_PROMPT)], []);
    const answer = sender.respond(first);
    const started = await sender.firstRequest;
    expect(started).toBe(first);
    expect(offersTool(started, TALK_TOOL)).toBe(false);
    sender.finish();
    await answer;
  });

  it("gives a call to the fixture turn and its result to the next fixture turn, past auxiliary requests", async () => {
    const sender = new ScriptedSession("sender", SENDER_PROMPT);
    const opening = sender.respond(request([SYSTEM, user(SENDER_PROMPT)]));
    // While the fixture turn waits for the driver.
    expect(await sender.respond(AUXILIARY)).toEqual([]);

    const result = sender.call(TALK_TOOL, { action: "list" });
    const [call] = await opening;
    expect(call).toMatchObject({ name: TALK_TOOL, arguments: { action: "list" } });
    if (call === undefined) throw new Error("the fixture turn got no call");

    // While the call is pending.
    expect(await sender.respond(AUXILIARY)).toEqual([]);
    expect(await settles(result)).toBe(false);

    const next = sender.respond(
      request([
        SYSTEM,
        user(SENDER_PROMPT),
        { role: "assistant", content: "" },
        { role: "tool", tool_call_id: call.id, content: "the listing" },
      ]),
    );
    expect(await result).toBe("the listing");
    sender.finish();
    expect(await next).toEqual([]);
  });

  it("answers a handover side turn without taking the pending call", async () => {
    const sender = new ScriptedSession("sender", SENDER_PROMPT);
    const opening = sender.respond(request([SYSTEM, user(SENDER_PROMPT)]));
    const result = sender.call(TALK_TOOL, { action: "handover" });
    const [call] = await opening;
    if (call === undefined) throw new Error("the fixture turn got no call");

    const sideTurn = request([SYSTEM, user(SENDER_PROMPT), ANSWER, user(HANDOVER_PROMPT_TEXT)]);
    expect(await sender.respond(sideTurn)).toEqual([]);
    expect(await settles(result)).toBe(false);

    const next = sender.respond(
      request([
        SYSTEM,
        user(SENDER_PROMPT),
        { role: "assistant", content: "" },
        { role: "tool", tool_call_id: call.id, content: "Nothing was sent." },
      ]),
    );
    expect(await result).toBe("Nothing was sent.");
    sender.finish();
    await next;
  });
});

describe("PeerModel", () => {
  it("is not started, held, or made to reply by auxiliary requests", async () => {
    const peer = new PeerModel(PEER_PROMPT);
    expect(await peer.respond(AUXILIARY)).toEqual([]);
    expect(await peer.respond(request([user(SLOW_PROMPT)], []))).toEqual([]);
    expect(await settles(peer.firstRequest)).toBe(false);
    expect(await settles(peer.slowStarted)).toBe(false);

    const first = request([SYSTEM, user(PEER_PROMPT)]);
    expect(await peer.respond(first)).toEqual([]);
    expect(await peer.firstRequest).toBe(first);
  });

  it("holds the slow fixture turn until the release", async () => {
    const peer = new PeerModel(PEER_PROMPT);
    const slow = peer.respond(request([SYSTEM, user(PEER_PROMPT), ANSWER, user(SLOW_PROMPT)]));
    await peer.slowStarted;
    expect(await settles(slow)).toBe(false);
    peer.release();
    expect(await slow).toEqual([]);
  });

  it("replies to an ask in a session that a talk message opened", async () => {
    const peer = new PeerModel(PEER_PROMPT);
    expect(await peer.respond(request([SYSTEM, user(ASK_TEXT)]))).toEqual([
      {
        id: `peer-reply-${ASK_ID}`,
        name: TALK_TOOL,
        arguments: { action: "reply", replyTo: ASK_ID, message: `${PONG} ${ASK_ID}` },
      },
    ]);
  });
});
