import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ScratchToolScript } from "../../../.agents/skills/verify/scripts/smokeScratchTools.ts";
import type { JsonObject } from "../../../.agents/skills/verify/scripts/smokeTalkTurns.ts";
import { tempDir } from "../lib/extensions/harness";

/** A fixture scratch root that holds one new folder `smoke-1`. */
function scratchRoot(): { root: string; folder: string } {
  const root = join(tempDir("smoke-scratch-"), "scratch");
  const folder = join(root, "smoke-1");
  mkdirSync(folder, { recursive: true });
  return { root, folder };
}

/** A provider request that holds the `scratch_new` result `text`, or no tool result. */
function request(text?: string): JsonObject {
  const messages: JsonObject[] =
    text === undefined ? [] : [{ role: "tool", tool_call_id: "tool-scratch-new", content: text }];
  return { messages };
}

/**
 * Answers the second turn once for each request of `requests`, as the fake model does for each request with
 * one assistant message, and returns the calls of the third turn.
 */
function removalCalls(script: ScratchToolScript, requests: readonly JsonObject[]) {
  const [, check, remove] = script.turns();
  if (typeof check !== "function" || typeof remove !== "function")
    throw new Error("the second and third turns must read the request");
  for (const each of requests) check(each);
  return remove(request());
}

describe("hooks smoke scratch tools", () => {
  it.skipIf(process.platform === "win32")(
    "removes the scratch folder by the path that scratch_new printed, not by its real path",
    () => {
      const { root, folder } = scratchRoot();
      const link = join(root, "smoke-link");
      symlinkSync(folder, link);
      const script = new ScratchToolScript(root, new Set());
      expect(removalCalls(script, [request(link)])).toEqual([
        { id: "tool-scratch-remove", name: "scratch_remove", arguments: { paths: [link] } },
      ]);
      expect(script.created).toEqual({ operand: link, target: folder });
    },
  );

  it("sends no scratch_remove after a later request fails the folder check", () => {
    const { root, folder } = scratchRoot();
    const script = new ScratchToolScript(root, new Set());
    expect(removalCalls(script, [request(folder), request()])).toEqual([]);
    expect(script.created).toEqual({ problem: "the result is not an absolute path" });
  });
});
