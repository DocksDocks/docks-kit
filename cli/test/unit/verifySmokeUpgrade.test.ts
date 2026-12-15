import { describe, expect, it } from "vitest";

import {
  missingOverrides,
  previewProblems,
  SYNC_FOOTER,
} from "../../../.agents/skills/verify/scripts/smokeUpgrade.ts";

const ladder = (efforts: ReadonlyArray<string>) => ({
  thinking: { mode: "effort", efforts, defaultLevel: "xhigh" },
});
const models = (overrides: Record<string, unknown>) => ({
  providers: { "openai-codex": { modelOverrides: overrides } },
});
const SOT = models({
  "gpt-6.3-astra": ladder(["low", "medium", "high", "xhigh", "max", "persistent"]),
});
const OLD = ladder(["low", "medium", "high", "xhigh", "max"]);

describe("upgrade smoke", () => {
  it("refuses a dry-run preview that lists no [dry-run] line before the footer", () => {
    expect(previewProblems([SYNC_FOOTER, ""])).toEqual([
      `no [dry-run] line before "${SYNC_FOOTER}"`,
    ]);
    expect(previewProblems(["[dry-run]", SYNC_FOOTER])).toEqual([
      `no [dry-run] line before "${SYNC_FOOTER}"`,
    ]);
    expect(previewProblems(["[dry-run] would write config.yml", "", SYNC_FOOTER])).toEqual([]);
  });

  it("requires each SoT thinking override in the deployed models.yml", () => {
    expect(missingOverrides(SOT, models({ "gpt-6.2-astra": OLD }))).toEqual([
      "the deployed models.yml has no thinking override of openai-codex/gpt-6.3-astra",
    ]);
    expect(missingOverrides(SOT, {})).toEqual([
      "the deployed models.yml has no thinking override of openai-codex/gpt-6.3-astra",
    ]);
    expect(missingOverrides(SOT, models({ "gpt-6.3-astra": OLD }))).toEqual([
      "the deployed thinking override of openai-codex/gpt-6.3-astra differs from the SoT",
    ]);
    expect(
      missingOverrides(
        SOT,
        models({ "gpt-6.2-astra": OLD, ...SOT.providers["openai-codex"].modelOverrides }),
      ),
    ).toEqual([]);
  });
});
