import { describe, expect, it } from "vitest";

import {
  catalogSkillBlocks,
  expectTalkOffered,
  HANDOVER_PROMPT_TEXT,
  hiddenCatalogProblems,
  holdsHandoverPrompt,
  type JsonObject,
  type LoadFixture,
  type LoadVerdict,
  loadOpening,
  loadVerdict,
  PeerModel,
  PLAIN_ANSWER,
  PONG,
  ScriptedSession,
  SLOW_PROMPT,
  type StopFixture,
  stopContinued,
  TALK_TOOL,
  type ToolCall,
} from "../../../.agents/skills/verify/scripts/smokeTalkTurns.ts";
import {
  creationReminder,
  type HygieneResource,
  stopReminder,
} from "../../../SoT/.omp/plugin/extensions/hygiene-core.ts";
import { replyHint, TRUST_LINE } from "../../talk/tool/format";

/** The fixture prompts of the sender and of the peer (`SCRIPTED_PROMPT` and `SESSION_PROMPT` in `omp-smoke.ts`). */
const SENDER_PROMPT = "Do the scripted steps.";
const PEER_PROMPT = "Reply with ok.";
const ASK_ID = "0123456789abcdef";
const TALK_TOOLS: JsonObject[] = [{ type: "function", function: { name: TALK_TOOL } }];
const SYSTEM: JsonObject = { role: "system", content: "You are omp." };
const ANSWER: JsonObject = { role: "assistant", content: PLAIN_ANSWER };
const REMINDER = { type: "text", text: "<system-reminder>Fixture reminder</system-reminder>" };

const user = (content: string): JsonObject => ({ role: "user", content });
/** A user message whose host reminder and text are separate parts. */
const reminded = (text: string): JsonObject => ({
  role: "user",
  content: [REMINDER, { type: "text", text }],
});
const assistantCall = (id: string): JsonObject => ({
  role: "assistant",
  content: "",
  tool_calls: [{ id, type: "function", function: { name: TALK_TOOL, arguments: "{}" } }],
});
const toolResult = (id: string, content: string): JsonObject => ({
  role: "tool",
  tool_call_id: id,
  content,
});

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
const PEER_REPLY: ToolCall = {
  id: `peer-reply-${ASK_ID}`,
  name: TALK_TOOL,
  arguments: { action: "reply", replyTo: ASK_ID, message: `${PONG} ${ASK_ID}` },
};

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

/** The answer of a responder that must not wait for the driver; fails at once instead of waiting. */
async function answered(answer: Promise<readonly ToolCall[]>): Promise<readonly ToolCall[]> {
  if (!(await settles(answer))) throw new Error("the responder waits for the driver");
  return answer;
}

/** A call result with a rejection handler from its creation on, so a regression fails the case and not the run. */
function handled(result: Promise<string>): Promise<string> {
  result.catch(() => undefined);
  return result;
}

/** Runs `body` with a sender, then releases every responder and call that still waits. */
async function withSender(body: (sender: ScriptedSession) => Promise<void>): Promise<void> {
  const sender = new ScriptedSession("sender", SENDER_PROMPT);
  try {
    await body(sender);
  } finally {
    sender.finish();
    sender.abort("the test ended");
  }
}

/** Runs `body` with a peer model, then ends a slow turn that still waits. */
async function withPeer(body: (peer: PeerModel) => Promise<void>): Promise<void> {
  const peer = new PeerModel(PEER_PROMPT);
  try {
    await body(peer);
  } finally {
    peer.release();
    peer.release();
  }
}

describe("holdsHandoverPrompt", () => {
  it("finds the template in one user message, also across its text parts", () => {
    expect(holdsHandoverPrompt(request([SYSTEM, user(HANDOVER_PROMPT_TEXT)]))).toBe(true);
    const split = HANDOVER_PROMPT_TEXT.indexOf("work");
    const parts = [
      { type: "text", text: HANDOVER_PROMPT_TEXT.slice(0, split) },
      { type: "text", text: HANDOVER_PROMPT_TEXT.slice(split) },
    ];
    expect(holdsHandoverPrompt(request([SYSTEM, { role: "user", content: parts }]))).toBe(true);
    expect(holdsHandoverPrompt(request([SYSTEM, user(SENDER_PROMPT)]))).toBe(false);
  });
});

describe("expectTalkOffered", () => {
  it("fails a sender fixture turn without the talk tool before any scripted call", async () => {
    await withSender(async (sender) => {
      const opening = sender.respond(request([SYSTEM, user(SENDER_PROMPT)], []));
      expect(await settles(sender.firstRequest)).toBe(true);
      await expect(expectTalkOffered(sender, "sender")).rejects.toThrow(
        "the first fixture turn of the sender does not offer the talk tool",
      );
      expect(await settles(opening)).toBe(false);
    });
  });

  it("fails a peer fixture turn without the talk tool", async () => {
    await withPeer(async (peer) => {
      expect(await answered(peer.respond(request([SYSTEM, user(PEER_PROMPT)], [])))).toEqual([]);
      expect(await settles(peer.firstRequest)).toBe(true);
      await expect(expectTalkOffered(peer, "peer")).rejects.toThrow(
        "the first fixture turn of the peer does not offer the talk tool",
      );
    });
  });

  it("passes the fixture turns that offer the talk tool, past auxiliary requests", async () => {
    await withSender(async (sender) => {
      await withPeer(async (peer) => {
        expect(await answered(sender.respond(AUXILIARY))).toEqual([]);
        expect(await answered(peer.respond(AUXILIARY))).toEqual([]);
        void sender.respond(request([SYSTEM, reminded(SENDER_PROMPT)]));
        expect(await answered(peer.respond(request([SYSTEM, reminded(PEER_PROMPT)])))).toEqual([]);
        expect(await settles(sender.firstRequest)).toBe(true);
        expect(await settles(peer.firstRequest)).toBe(true);
        await expectTalkOffered(sender, "sender");
        await expectTalkOffered(peer, "peer");
      });
    });
  });
});

describe("loadVerdict", () => {
  /** The load fixture (`MODEL_ID`, `SESSION_PROMPT` and autoload agents in `omp-smoke.ts`). */
  const REVIEWERS = ["code-reviewer", "plan-reviewer"];
  const FIXTURE: LoadFixture = {
    model: "smoke-model",
    prompt: PEER_PROMPT,
    ownAgents: new Set(REVIEWERS),
    requiredAgents: REVIEWERS,
  };
  /**
   * A task tool description in the shape of `prompts/tools/task.md` of omp 19.2.1: bullets of its inputs,
   * then `sections`, such as its `# Available Agents` section.
   */
  const taskDescription = (sections: string): string =>
    [
      "Run one agent synchronously.",
      "",
      "# Inputs",
      "- `agent`: most specific.",
      "- `task`: self-contained.",
      "- `name`: CamelCase ≤32, auto-generated if omitted; address agent by name.",
      "",
      "Shared edits need one integration owner; give each task its files and interfaces.",
      "",
      sections,
    ].join("\n");
  const describedTask = (description: string): JsonObject => ({
    type: "function",
    function: { name: "task", description },
  });
  const agentBullets = (agents: readonly string[]): string =>
    agents.map((agent) => `- \`${agent}\`: does work\n`).join("");
  const taskTool = (agents: readonly string[]): JsonObject =>
    describedTask(taskDescription(`# Available Agents\n${agentBullets(agents)}`));
  /** A task tool with both review agents and a built-in agent that the plugin does not ship. */
  const REVIEW_TASK = taskTool(["code-reviewer", "explore", "plan-reviewer"]);
  const BOTH = [...TALK_TOOLS, REVIEW_TASK];
  const NO_REQUEST = "the fake model received no request from the omp session";
  const NO_OPENING = "the fake model received no opening fixture request";
  const NO_TASK = "the fixture request has no task tool with an agent list";
  const NO_TALK = "the first fixture request does not offer the talk tool";
  const PASSED: LoadVerdict = { agents: REVIEWERS, talkOffered: true, failures: [] };
  const NOTHING_OFFERED: LoadVerdict = {
    agents: [],
    talkOffered: false,
    failures: [NO_TASK, NO_TALK],
  };
  const load = (
    messages: JsonObject[],
    tools: JsonObject[],
    model = FIXTURE.model,
  ): JsonObject => ({ model, messages, tools });
  const opening = (tools: JsonObject[]): JsonObject => load([SYSTEM, reminded(PEER_PROMPT)], tools);
  const auxiliary = (tools: JsonObject[]): JsonObject =>
    load([SYSTEM, user("Name this session.")], tools);

  it("passes the opening request with a host reminder part, past auxiliary ones", () => {
    expect(loadVerdict([auxiliary([]), auxiliary([]), opening(BOTH)], FIXTURE)).toEqual(PASSED);
  });

  it("names the review agents missing when only an auxiliary request lists them", () => {
    const requests = [auxiliary([REVIEW_TASK]), opening([...TALK_TOOLS, taskTool(["explore"])])];
    expect(loadVerdict(requests, FIXTURE)).toEqual({
      agents: [],
      talkOffered: true,
      failures: ["agents missing from the task tool: code-reviewer,plan-reviewer"],
    });
  });

  it("reports the talk tool missing when only an auxiliary request offers it", () => {
    expect(loadVerdict([auxiliary(TALK_TOOLS), opening([REVIEW_TASK])], FIXTURE)).toEqual({
      agents: REVIEWERS,
      talkOffered: false,
      failures: [NO_TALK],
    });
  });

  it("selects the exact visible prompt, not an earlier whitespace-padded copy", () => {
    const padded = load([SYSTEM, reminded(` ${PEER_PROMPT}\n`)], BOTH);
    expect(loadVerdict([padded, opening([])], FIXTURE)).toEqual(NOTHING_OFFERED);
    expect(loadVerdict([padded], FIXTURE)).toEqual({
      agents: [],
      talkOffered: false,
      failures: [NO_OPENING],
    });
  });

  it("names no missing agents before it reads an agent list of the opening request", () => {
    expect(loadVerdict([], FIXTURE)).toEqual({
      agents: [],
      talkOffered: false,
      failures: [NO_REQUEST],
    });
    expect(loadVerdict([auxiliary(BOTH)], FIXTURE)).toEqual({
      agents: [],
      talkOffered: false,
      failures: [NO_OPENING],
    });
    expect(loadVerdict([opening(TALK_TOOLS)], FIXTURE)).toEqual({
      agents: [],
      talkOffered: true,
      failures: [NO_TASK],
    });
  });

  it("skips copied prompts, handover side turns and other models", () => {
    const copied = load([SYSTEM, user(PEER_PROMPT), ANSWER, user("Summarize.")], BOTH);
    const quoted = load([user(`Title for: ${PEER_PROMPT}`)], BOTH);
    const handover = load([SYSTEM, user(HANDOVER_PROMPT_TEXT), ANSWER, user(PEER_PROMPT)], BOTH);
    const otherModel = load([SYSTEM, user(PEER_PROMPT)], BOTH, "talk-peer");
    const others = [copied, quoted, handover, otherModel];
    expect(loadVerdict([...others, opening([])], FIXTURE)).toEqual(NOTHING_OFFERED);
    expect(loadVerdict(others, FIXTURE).failures).toEqual([NO_OPENING]);
  });

  it("keeps a first opening without the tools when a later opening offers them", () => {
    expect(loadVerdict([opening([]), opening(BOTH)], FIXTURE)).toEqual(NOTHING_OFFERED);
  });

  it("reads the agent bullets of the real section, with markers and the model mention line", () => {
    const section = [
      "# Available Agents",
      '`m<N>` = user-tagged model (`<model agent="m<N>" name="…"/>`), not specialist; spawn only when user names it.',
      "- `code-reviewer` (read-only, no edits): Reviews a diff.",
      "- `explore` (read-only, no edits) (STRUCTURED; schema result): Explores the code.",
      "- `plan-reviewer` (read-only, no edits) (BLOCKING; inline result): Reviews a plan.",
      "",
    ].join("\n");
    const tools = [...TALK_TOOLS, describedTask(taskDescription(section))];
    expect(loadVerdict([opening(tools)], FIXTURE)).toEqual(PASSED);
  });

  it("names the agents that a partial or empty agent section leaves out", () => {
    const partial = [...TALK_TOOLS, taskTool(["code-reviewer", "explore"])];
    expect(loadVerdict([opening(partial)], FIXTURE)).toEqual({
      agents: ["code-reviewer"],
      talkOffered: true,
      failures: ["agents missing from the task tool: plan-reviewer"],
    });
    const disabled = describedTask(
      taskDescription("# Available Agents\nAgent spawning is currently disabled.\n"),
    );
    expect(loadVerdict([opening([...TALK_TOOLS, disabled])], FIXTURE)).toEqual({
      agents: [],
      talkOffered: true,
      failures: ["agents missing from the task tool: code-reviewer,plan-reviewer"],
    });
  });

  it("reports no agent list for a task description without the agent section", () => {
    const prose = describedTask("Launch a subagent.");
    const otherList = describedTask(taskDescription(`# Reviewers\n${agentBullets(REVIEWERS)}`));
    for (const task of [prose, otherList])
      expect(loadVerdict([opening([...TALK_TOOLS, task])], FIXTURE)).toEqual({
        agents: [],
        talkOffered: true,
        failures: [NO_TASK],
      });
  });

  it("ignores reviewer bullets of a section after the agent section", () => {
    const later = describedTask(
      taskDescription(
        `# Available Agents\n${agentBullets(["explore"])}\n# Reviewers\n${agentBullets(REVIEWERS)}`,
      ),
    );
    expect(loadVerdict([opening([...TALK_TOOLS, later])], FIXTURE)).toEqual({
      agents: [],
      talkOffered: true,
      failures: ["agents missing from the task tool: code-reviewer,plan-reviewer"],
    });
  });

  it("leaves the talk responders tolerant of a whitespace-padded prompt", async () => {
    await withPeer(async (peer) => {
      expect(await answered(peer.respond(request([SYSTEM, user(` ${PEER_PROMPT}\n`)])))).toEqual(
        [],
      );
      expect(await settles(peer.firstRequest)).toBe(true);
    });
  });
});

describe("hiddenCatalogProblems", () => {
  const SHIPPED = ["accessibility", "code-reviewer", "plan-manager", "plan-reviewer", "tests"];
  const HIDDEN = ["code-reviewer", "plan-reviewer"];
  const VISIBLE = ["accessibility", "plan-manager", "tests"];
  const MODEL = "smoke-model";
  const TASK_TOOL_OBJ: JsonObject = {
    type: "function",
    function: { name: "task", description: "# Available Agents\n- `code-reviewer`: Reviews.\n" },
  };
  const skillBlock = (names: readonly string[]): string =>
    `<skills>\n${names.map((name) => `- ${name}: Use when ${name}.`).join("\n")}\n</skills>`;
  const systemRequest = (
    systemTexts: readonly string[],
    prompt: string,
    tools: JsonObject[] = [TASK_TOOL_OBJ],
  ): JsonObject => ({
    model: MODEL,
    messages: [
      ...systemTexts.map((content): JsonObject => ({ role: "system", content })),
      reminded(prompt),
    ],
    tools,
  });

  it("passes when one skills block matches the exact visible skills", () => {
    const opening = systemRequest([`Intro\n${skillBlock(VISIBLE)}`], PEER_PROMPT);
    expect(catalogSkillBlocks(opening)).toEqual({
      blockCount: 1,
      unclosedCount: 0,
      unmatchedCloseCount: 0,
      names: VISIBLE,
    });
    expect(hiddenCatalogProblems(opening, SHIPPED, HIDDEN)).toEqual([]);
  });

  it("fails on duplicate entries even when the unique names match", () => {
    const opening = systemRequest(
      [skillBlock(["accessibility", "accessibility", "plan-manager", "tests"])],
      PEER_PROMPT,
    );
    expect(hiddenCatalogProblems(opening, SHIPPED, HIDDEN)).toEqual([
      "duplicate skills in the model catalog: accessibility",
    ]);
  });

  it("fails when a second skills block leaks a hidden reviewer or splits the catalog", () => {
    const withLeakedSecond = systemRequest(
      [skillBlock(VISIBLE), skillBlock(["plan-reviewer"])],
      PEER_PROMPT,
    );
    expect(hiddenCatalogProblems(withLeakedSecond, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 2 <skills> catalogs, expected 1",
      "hidden skills leaked into the model catalog: plan-reviewer",
    ]);
    const splitAcrossTwo = systemRequest(
      [`${skillBlock(["accessibility"])}\n${skillBlock(["plan-manager", "tests"])}`],
      PEER_PROMPT,
    );
    expect(hiddenCatalogProblems(splitAcrossTwo, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 2 <skills> catalogs, expected 1",
    ]);
    const noBlock = systemRequest(["You are omp."], PEER_PROMPT);
    expect(hiddenCatalogProblems(noBlock, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has no <skills> catalog",
    ]);
  });

  it("rejects auxiliary requests that carry the task tool and a clean catalog", () => {
    const auxiliaryWithTask = systemRequest([skillBlock(VISIBLE)], "Name this session.");
    const realOpeningWithLeak = systemRequest(
      [skillBlock([...VISIBLE, "code-reviewer"])],
      PEER_PROMPT,
    );
    const chosen = loadOpening([auxiliaryWithTask, realOpeningWithLeak], MODEL, PEER_PROMPT);
    expect(chosen).toBe(realOpeningWithLeak);
    expect(hiddenCatalogProblems(chosen, SHIPPED, HIDDEN)).toEqual([
      "hidden skills leaked into the model catalog: code-reviewer",
    ]);
    expect(loadOpening([auxiliaryWithTask], MODEL, PEER_PROMPT)).toBeUndefined();
    expect(
      hiddenCatalogProblems(loadOpening([auxiliaryWithTask], MODEL, PEER_PROMPT), SHIPPED, HIDDEN),
    ).toEqual(["no opening fixture request to inspect the skill catalog"]);
  });

  it("reports missing visible skills and unexpected skills", () => {
    const opening = systemRequest(
      [skillBlock(["accessibility", "plan-manager", "extra-skill"])],
      PEER_PROMPT,
    );
    expect(hiddenCatalogProblems(opening, SHIPPED, HIDDEN)).toEqual([
      "visible skills missing from the model catalog: tests",
      "unexpected skills in the model catalog: extra-skill",
    ]);
  });

  it("rejects an unclosed skills tag, including a trailing or nested second opener", () => {
    const trailingWithLeak = systemRequest(
      [`${skillBlock(VISIBLE)}\n<skills>\n- plan-reviewer: Reviews plans.`],
      PEER_PROMPT,
    );
    expect(catalogSkillBlocks(trailingWithLeak)).toEqual({
      blockCount: 1,
      unclosedCount: 1,
      unmatchedCloseCount: 0,
      names: [...VISIBLE, "plan-reviewer"],
    });
    expect(hiddenCatalogProblems(trailingWithLeak, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 1 unclosed <skills> tag(s)",
      "hidden skills leaked into the model catalog: plan-reviewer",
    ]);
    const trailingEmpty = systemRequest([`${skillBlock(VISIBLE)}\n<skills>\n`], PEER_PROMPT);
    expect(hiddenCatalogProblems(trailingEmpty, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 1 unclosed <skills> tag(s)",
    ]);
    const nested = systemRequest(
      [`<skills>\n- code-reviewer: Reviews diffs.\n${skillBlock(VISIBLE)}`],
      PEER_PROMPT,
    );
    expect(hiddenCatalogProblems(nested, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 1 unclosed <skills> tag(s)",
      "hidden skills leaked into the model catalog: code-reviewer",
    ]);
    const onlyUnclosed = systemRequest(
      [`<skills>\n${VISIBLE.map((name) => `- ${name}: Use when ${name}.`).join("\n")}`],
      PEER_PROMPT,
    );
    expect(hiddenCatalogProblems(onlyUnclosed, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 1 unclosed <skills> tag(s)",
    ]);
  });

  it("rejects stray and duplicate unmatched closing skills tags", () => {
    const closeBeforeOpen = systemRequest([`</skills>\n${skillBlock(VISIBLE)}`], PEER_PROMPT);
    expect(catalogSkillBlocks(closeBeforeOpen)).toEqual({
      blockCount: 1,
      unclosedCount: 0,
      unmatchedCloseCount: 1,
      names: VISIBLE,
    });
    expect(hiddenCatalogProblems(closeBeforeOpen, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 1 unmatched </skills> tag(s)",
    ]);
    const trailingClose = systemRequest([`${skillBlock(VISIBLE)}\n</skills>`], PEER_PROMPT);
    expect(catalogSkillBlocks(trailingClose)).toEqual({
      blockCount: 1,
      unclosedCount: 0,
      unmatchedCloseCount: 1,
      names: VISIBLE,
    });
    expect(hiddenCatalogProblems(trailingClose, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 1 unmatched </skills> tag(s)",
    ]);
    const duplicateCloses = systemRequest(
      [`${skillBlock(VISIBLE)}</skills></skills>`],
      PEER_PROMPT,
    );
    expect(catalogSkillBlocks(duplicateCloses)).toEqual({
      blockCount: 1,
      unclosedCount: 0,
      unmatchedCloseCount: 2,
      names: VISIBLE,
    });
    expect(hiddenCatalogProblems(duplicateCloses, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has 2 unmatched </skills> tag(s)",
    ]);
    const strayCloseOnly = systemRequest(["Intro\n</skills>"], PEER_PROMPT);
    expect(catalogSkillBlocks(strayCloseOnly)).toEqual({
      blockCount: 0,
      unclosedCount: 0,
      unmatchedCloseCount: 1,
      names: [],
    });
    expect(hiddenCatalogProblems(strayCloseOnly, SHIPPED, HIDDEN)).toEqual([
      "the opening system prompt has no <skills> catalog",
      "the opening system prompt has 1 unmatched </skills> tag(s)",
    ]);
  });
});

describe("stopContinued", () => {
  /** The `hygiene-mktemp` call of the hooks fixture (`hooks` in `omp-smoke.ts`) and its synthetic directory. */
  const DIRECTORY = "/tmp/tmp.fixture01";
  const FIXTURE: StopFixture = {
    model: "smoke-model",
    callId: "hygiene-mktemp",
    directory: DIRECTORY,
  };
  const TEMP_DIR: HygieneResource = { kind: "tempDir", path: DIRECTORY };
  const STOP = user(stopReminder([TEMP_DIR], []));
  const MKTEMP: JsonObject = {
    role: "assistant",
    content: "",
    tool_calls: [
      { id: FIXTURE.callId, type: "function", function: { name: "bash", arguments: "{}" } },
    ],
  };
  /** The history up to the tool reply, then the creation notice that follows it. */
  const REPLIED = [
    SYSTEM,
    user("Do the hooks steps."),
    MKTEMP,
    toolResult(FIXTURE.callId, `${DIRECTORY}\n`),
  ];
  const CREATED = [...REPLIED, user(creationReminder(TEMP_DIR))];
  const hooks = (messages: JsonObject[], model = FIXTURE.model): JsonObject => ({
    model,
    messages,
    tools: [],
  });
  const CONTINUED = hooks([...CREATED, ANSWER, STOP]);

  it("passes a new stop message after the plain answer to the tool reply", () => {
    expect(stopContinued(AUXILIARY, FIXTURE)).toBe(false);
    expect(stopContinued(hooks(CREATED), FIXTURE)).toBe(false);
    expect(stopContinued(CONTINUED, FIXTURE)).toBe(true);
  });

  it("does not count a stop text that reaches the model before the plain answer", () => {
    const early = [
      hooks([...REPLIED, STOP]),
      hooks([...CREATED, STOP]),
      hooks([...REPLIED, STOP, ANSWER]),
      hooks([...REPLIED, STOP, ANSWER, user("Summarize.")]),
    ];
    for (const turn of early) expect(stopContinued(turn, FIXTURE)).toBe(false);
  });

  it("does not count a stale or copied stop message that a later message follows", () => {
    const stale = [
      hooks([...CREATED, ANSWER, STOP, ANSWER, user("Summarize.")]),
      hooks([...CREATED, ANSWER, STOP, user("Summarize.")]),
    ];
    for (const turn of stale) expect(stopContinued(turn, FIXTURE)).toBe(false);
  });

  it("requires a plain answer, the fixture model, the fixture call and the exact directory", () => {
    const called = hooks([
      ...CREATED,
      { ...assistantCall("hygiene-next"), content: PLAIN_ANSWER },
      STOP,
    ]);
    const otherText = hooks([...CREATED, { role: "assistant", content: "done" }, STOP]);
    const otherModel = hooks([...CREATED, ANSWER, STOP], "talk-peer");
    for (const turn of [called, otherText, otherModel]) {
      expect(stopContinued(turn, FIXTURE)).toBe(false);
    }
    expect(stopContinued(CONTINUED, { ...FIXTURE, callId: "nudge-url" })).toBe(false);
    expect(stopContinued(CONTINUED, { ...FIXTURE, directory: "/tmp/tmp.fixture0" })).toBe(false);
  });
});

describe("ScriptedSession", () => {
  it("starts only on a request whose current turn is the fixture prompt", async () => {
    await withSender(async (sender) => {
      const copied = request([SYSTEM, user(SENDER_PROMPT), ANSWER, user("Name this session.")], []);
      const quoted = request([user(`Title for: ${SENDER_PROMPT}`)], []);
      for (const other of [AUXILIARY, copied, quoted])
        expect(await answered(sender.respond(other))).toEqual([]);
      expect(await settles(sender.firstRequest)).toBe(false);

      const first = request([SYSTEM, user(SENDER_PROMPT)]);
      const opening = sender.respond(first);
      expect(await settles(sender.firstRequest)).toBe(true);
      expect(await sender.firstRequest).toBe(first);
      sender.finish();
      expect(await answered(opening)).toEqual([]);
    });
  });

  it("ends a pending call only on its result in the current turn", async () => {
    await withSender(async (sender) => {
      const opening = sender.respond(request([SYSTEM, user(SENDER_PROMPT)]));
      const listed = handled(sender.call(TALK_TOOL, { action: "list" }));
      expect(await answered(opening)).toMatchObject([
        { id: "sender-1", name: TALK_TOOL, arguments: { action: "list" } },
      ]);
      const listing = [SYSTEM, user(SENDER_PROMPT), assistantCall("sender-1")];
      const afterList = sender.respond(
        request([...listing, toolResult("sender-1", "the listing")]),
      );
      expect(await settles(listed)).toBe(true);
      expect(await listed).toBe("the listing");

      const sent = handled(sender.call(TALK_TOOL, { action: "send" }));
      expect(await answered(afterList)).toMatchObject([{ id: "sender-2" }]);
      const sending = [
        ...listing,
        toolResult("sender-1", "the listing"),
        assistantCall("sender-2"),
      ];
      const split = HANDOVER_PROMPT_TEXT.indexOf("work");
      const others = [
        AUXILIARY,
        // A copy of the conversation: an earlier result, then a new instruction.
        request([...listing, toolResult("sender-1", "the listing"), user("Summarize.")], []),
        request([...sending, toolResult("sender-2", "Copied"), user("Summarize.")], []),
        request([...sending, toolResult("different-call", "unrelated")]),
        // A copy of the conversation in which the result of the pending call is no longer current.
        request([...sending, toolResult("sender-2", "Delivered"), ANSWER, user("Summarize.")], []),
        // A handover side turn whose template spans two text parts.
        request([
          ...sending,
          toolResult("sender-2", "Delivered"),
          {
            role: "user",
            content: [
              { type: "text", text: HANDOVER_PROMPT_TEXT.slice(0, split) },
              { type: "text", text: HANDOVER_PROMPT_TEXT.slice(split) },
            ],
          },
        ]),
      ];
      for (const other of others) expect(await answered(sender.respond(other))).toEqual([]);
      expect(await settles(sent)).toBe(false);

      const afterSend = sender.respond(
        request([
          ...sending,
          toolResult("sender-2", "Delivered"),
          { role: "user", content: [REMINDER] },
        ]),
      );
      expect(await settles(sent)).toBe(true);
      expect(await sent).toBe("Delivered");
      sender.finish();
      expect(await answered(afterSend)).toEqual([]);
    });
  });

  it("does not start on a call staged before the opening prompt", async () => {
    await withSender(async (sender) => {
      const staged = handled(sender.call(TALK_TOOL, { action: "list" }));
      expect(await answered(sender.respond(AUXILIARY))).toEqual([]);
      expect(await settles(sender.firstRequest)).toBe(false);
      expect(await settles(staged)).toBe(false);
    });
  });

  it("fails the first request and each call after an exit before any call", async () => {
    const sender = new ScriptedSession("sender", SENDER_PROMPT);
    sender.abort("the sender omp exited 1");
    await expect(sender.firstRequest).rejects.toThrow("the sender omp exited 1");
    await expect(sender.call(TALK_TOOL, { action: "list" })).rejects.toThrow(
      "the sender omp exited 1",
    );
  });

  it("fails a waiting call at the exit, and each later call with the same error", async () => {
    await withSender(async (sender) => {
      const first = request([SYSTEM, user(SENDER_PROMPT)]);
      const opening = sender.respond(first);
      const listed = handled(sender.call(TALK_TOOL, { action: "list" }));
      expect(await answered(opening)).toMatchObject([{ id: "sender-1" }]);
      sender.abort("the sender omp exited 1");
      const error: unknown = await listed.catch((reason: unknown) => reason);
      expect(error).toEqual(new Error("the sender omp exited 1"));
      await expect(sender.call(TALK_TOOL, { action: "send" })).rejects.toBe(error);
      expect(await sender.firstRequest).toBe(first);
    });
  });
});

describe("PeerModel", () => {
  it("starts only on a request whose current turn is the fixture prompt", async () => {
    await withPeer(async (peer) => {
      const copied = request([SYSTEM, user(PEER_PROMPT), ANSWER, user("Name this session.")], []);
      const quoted = request([user(`Title for: ${PEER_PROMPT}`)], []);
      const unanswered = request([SYSTEM, user(PEER_PROMPT), user("Name this session.")], []);
      for (const other of [AUXILIARY, copied, quoted, unanswered])
        expect(await answered(peer.respond(other))).toEqual([]);
      expect(await settles(peer.firstRequest)).toBe(false);

      const first = request([SYSTEM, reminded(PEER_PROMPT)]);
      expect(await answered(peer.respond(first))).toEqual([]);
      expect(await settles(peer.firstRequest)).toBe(true);
      expect(await peer.firstRequest).toBe(first);
    });
  });

  it("holds the turn of the slow RPC prompt until the release, and no earlier or quoted one", async () => {
    await withPeer(async (peer) => {
      const history = [SYSTEM, user(PEER_PROMPT), ANSWER];
      const earlier = request([...history, user(SLOW_PROMPT), ANSWER, user("Summarize.")], []);
      const quoted = request([user(`Title for: ${SLOW_PROMPT}`)], []);
      for (const other of [earlier, quoted])
        expect(await answered(peer.respond(other))).toEqual([]);
      expect(await settles(peer.slowStarted)).toBe(false);

      const slow = peer.respond(request([...history, reminded(SLOW_PROMPT)]));
      expect(await settles(peer.slowStarted)).toBe(true);
      expect(await settles(slow)).toBe(false);
      peer.release();
      expect((await answered(slow)).map((call) => call.arguments)).toEqual([{ action: "pending" }]);
    });
  });

  it("calls a tool after the first release of the slow turn and holds the request that follows its result", async () => {
    await withPeer(async (peer) => {
      const history = [SYSTEM, user(PEER_PROMPT), ANSWER, reminded(SLOW_PROMPT)];
      const slow = peer.respond(request(history));
      expect(await settles(slow)).toBe(false);
      peer.release();
      const calls = await answered(slow);
      expect(calls.map((call) => [call.name, call.arguments])).toEqual([
        [TALK_TOOL, { action: "pending" }],
      ]);
      const id = calls[0]?.id ?? "";
      const resumed = request([
        ...history,
        assistantCall(id),
        toolResult(id, "No ask waits for a reply from this session."),
        user("talk smoke: while busy"),
      ]);
      const held = peer.respond(resumed);
      expect(await settles(held)).toBe(false);
      expect(await peer.heldRequest).toBe(resumed);
      peer.release();
      expect(await answered(held)).toEqual([]);
    });
  });

  it("replies to a delivered ask in the current turn only", async () => {
    await withPeer(async (peer) => {
      const copied = request([SYSTEM, user(ASK_TEXT), ANSWER, user("Summarize.")], []);
      const untrusted = request([SYSTEM, user(`talk smoke: ${replyHint(ASK_ID)}`)]);
      const unfinished = request([SYSTEM, user(ASK_TEXT), user("Summarize.")], []);
      for (const other of [copied, untrusted, unfinished])
        expect(await answered(peer.respond(other))).toEqual([]);

      // In the fixture session, and in a session that the ask opened after a session change.
      const inFixture = request([SYSTEM, user(PEER_PROMPT), ANSWER, user(ASK_TEXT)]);
      expect(await answered(peer.respond(inFixture))).toEqual([PEER_REPLY]);
      expect(await answered(peer.respond(request([SYSTEM, user(ASK_TEXT)])))).toEqual([PEER_REPLY]);
      const hint = ASK_TEXT.indexOf(replyHint(ASK_ID));
      const multipart = {
        role: "user",
        content: [
          REMINDER,
          { type: "text", text: ASK_TEXT.slice(0, hint) },
          { type: "text", text: ASK_TEXT.slice(hint) },
        ],
      };
      expect(await answered(peer.respond(request([SYSTEM, multipart])))).toEqual([PEER_REPLY]);
    });
  });
});
