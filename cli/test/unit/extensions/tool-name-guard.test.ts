import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  EXTENSIONS_DIR,
  type Handler,
  captureOutput,
  extensionHandler,
} from "../../lib/extensions/harness";

const EXTENSION = path.join(EXTENSIONS_DIR, "tool-name-guard.ts");

type GuardResult = { readonly block: true; readonly reason: string } | undefined;

const SESSION_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "todo",
  "ask",
  "web_search",
  "scratch_new",
  "scratch_remove",
  "tidy_report",
];

interface GuardCall {
  readonly command: unknown;
  readonly name?: unknown;
  readonly toolName?: string;
  readonly activeTools?: ReadonlyArray<string>;
  readonly handler?: Handler<GuardResult>;
}

async function runGuard({
  command,
  name,
  toolName = "bash",
  activeTools = [],
  handler,
}: GuardCall): Promise<GuardResult> {
  const toolCall =
    handler ?? (await extensionHandler<GuardResult>(EXTENSION, "tool_call", activeTools));
  const input = { command, ...(name === undefined ? {} : { name }) };
  return toolCall({ type: "tool_call", toolName, toolCallId: "call_1", input }, { cwd: "/" });
}

const SERVICE_REASON =
  "tool-name-guard: a named service cannot run the tool command `tidy_report`. " +
  "Run tool commands without `name`, and start the service with a shell command.";

describe("tool-name-guard extension", () => {
  it("refuses a named call that runs a tool command, also after a separator and NAME=value words", async () => {
    const call = { name: "report", activeTools: SESSION_TOOLS };
    expect(await runGuard({ ...call, command: "tidy_report" })).toStrictEqual({
      block: true,
      reason: SERVICE_REASON,
    });
    expect(await runGuard({ ...call, command: "sleep 1; X=1 tidy_report" })).toStrictEqual({
      block: true,
      reason: SERVICE_REASON,
    });
  });

  it("allows a call of another tool than bash, also with a named tool command", async () => {
    for (const toolName of ["edit", "write", "eval"]) {
      expect(
        await runGuard({
          toolName,
          command: "tidy_report",
          name: "report",
          activeTools: SESSION_TOOLS,
        }),
        toolName,
      ).toBe(undefined);
    }
  });

  it("allows a call whose command is not a string", async () => {
    expect(await runGuard({ command: undefined, name: "dev", activeTools: SESSION_TOOLS })).toBe(
      undefined,
    );
    expect(await runGuard({ command: 7, name: "dev", activeTools: SESSION_TOOLS })).toBe(undefined);
  });

  it("allows the command and prints nothing when the handler fails inside", async () => {
    const handler = await extensionHandler<GuardResult>(EXTENSION, "tool_call", SESSION_TOOLS);
    const input = {
      get command(): string {
        throw new Error("unreadable input");
      },
      name: "report",
    };
    const { result, printed } = await captureOutput(() =>
      handler({ type: "tool_call", toolName: "bash", toolCallId: "call_1", input }, { cwd: "/" }),
    );
    expect(result).toBe(undefined);
    expect(printed).toStrictEqual([]);
  });

  describe("a named service", () => {
    it.each([
      ["the tool command without a name", "tidy_report", undefined],
      ["the tool command with a blank name", "tidy_report", "  "],
      ["bash -c", "bash -c 'sleep 1'", "sleeper"],
      ["a shell command", "bun run dev", "dev"],
      [
        "a line of literal simple commands",
        "PORT=3000 bun run dev --host=0.0.0.0 && echo 'ready: 100%' | cat; echo \"up\" &",
        "dev",
      ],
      ["an excluded tool name", "grep -r todo .", "search"],
      ["a quoted reserved word", "'time' sleep 1", "sleeper"],
      ["a letter outside the Basic Multilingual Plane", "./\u{20BB7} --port=1", "dev"],
    ])("passes %s", async (_label, command, name) => {
      expect(await runGuard({ command, name, activeTools: SESSION_TOOLS })).toBe(undefined);
    });

    it("refuses a name that the rule checks also when the session lists no active tool", async () => {
      expect(
        await runGuard({
          command: "report_issue x",
          name: "qa",
          activeTools: [],
        }),
      ).toStrictEqual({
        block: true,
        reason:
          "tool-name-guard: a named service cannot run the tool command `report_issue`. " +
          "Run tool commands without `name`, and start the service with a shell command.",
      });
    });
    const syntaxReason = (token: string): string =>
      `tool-name-guard: a named service line holds unmodeled shell syntax (\`${token}\`). ` +
      "Run tool commands without `name`, and start the service from a plain command line or a script file.";

    it.each([
      ["an empty array", "modes=(); tidy_report", "("],
      ["an array closed on a new line", "modes=(read\n); tidy_report", "("],
      ["an array value", "modes=(read write); bun run dev", "("],
      ["a subshell with a case", '(case "$M" in read) bun run b ;; esac); tidy_report', "("],
      ["a commented array value", "items=(<(printf x # c\n) read); tidy_report", "("],
      ["a command substitution", "echo $(tidy_report)", "("],
      ["an empty case", 'case "$M" in esac; tidy_report', "case"],
      ["a case label", 'case "$M" in serve|read) bun run dev ;; esac', "case"],
      ["a case fall-through", 'case "$M" in a) bun run a ;& read) bun run b ;; esac', "case"],
      ["a group", "{ tidy_report; }", "{"],
      ["a quoted closing brace", "echo '}'", "}"],
      ["a parameter expansion", "echo ${X:-$(tidy_report)}", "{"],
      ["a backtick substitution", "echo `tidy_report`", "`"],
      ["a numbered redirection", "2>/dev/null tidy_report", "2>"],
      ["a here-document", "cat <<EOF\nx\nEOF\ntidy_report", "<<"],
      ["a continued redirection", "2\\\n>/dev/null tidy_report", "line continuation"],
      ["a continued word", "tidy_rep\\\nort", "line continuation"],
      ["a continued here-document end", "cat <<EOF\nx\nEO\\\nF\ntidy_report", "line continuation"],
      ["an if", "if tidy_report; then :; fi", "if"],
      ["a while", "while tidy_report; do :; done", "while"],
      ["a negation", "! tidy_report", "!"],
      ["a time", "time tidy_report", "time"],
      ["a for", "for x in a; do tidy_report; done", "for"],
      ["an append assignment", "X+=1 tidy_report", "+="],
      ["a clobber redirection", ">| out tidy_report", ">|"],
      ["a leading redirection", "> out tidy_report", ">"],
      ["an input redirection", "< in tidy_report", "<"],
      ["a variable", "T=tidy_report; $T", "$"],
      ["an ANSI-C quote", "$'tidy_report'", "$"],
      ["an escaped word", "tidy\\_report", "\\"],
      ["a glob", "tidy_repor?", "?"],
      ["a bracket glob", "[t]idy_report", "["],
      ["a tilde", "~/bin/run", "~"],
      ["a history mark in double quotes", 'echo "a!b"', "!"],
      ["an unclosed quote", "echo 'x", "unclosed quote"],
    ])("refuses unmodeled shell syntax: %s", async (_label, command, token) => {
      expect(await runGuard({ command, name: "dev", activeTools: SESSION_TOOLS })).toStrictEqual({
        block: true,
        reason: syntaxReason(token),
      });
    });
    it.each([
      ["a non-blank name", "dev", { block: true, reason: syntaxReason("#") }],
      ["a blank name", "  ", undefined],
      ["no name", undefined, undefined],
    ])("reads a comment as unmodeled syntax only with %s", async (_label, name, expected) => {
      expect(
        await runGuard({
          command: "bun run dev # serve",
          name,
          activeTools: SESSION_TOOLS,
        }),
      ).toStrictEqual(expected);
    });
  });
});
