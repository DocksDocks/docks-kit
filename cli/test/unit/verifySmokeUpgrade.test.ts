import { chmodSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  homeSnapshot,
  keptOverrides,
  missingOverrides,
  previewProblems,
  SYNC_FOOTER,
} from "../../../.agents/skills/verify/scripts/smokeUpgrade.ts";
import { tempDir } from "../lib/extensions/harness";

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

  it("refuses a dry-run preview without the footer or with a line outside the dry run", () => {
    expect(previewProblems(["[dry-run] would write config.yml"])).toEqual([
      `no "${SYNC_FOOTER}" line`,
    ]);
    expect(
      previewProblems(["[dry-run] would write config.yml", "wrote models.yml", SYNC_FOOTER]),
    ).toEqual(["a preview line without [dry-run]: wrote models.yml"]);
  });

  it.each([
    {
      label: "a file replaced with equal bytes",
      change: (home: string) => {
        writeFileSync(join(home, "next"), "same");
        renameSync(join(home, "kept"), join(home, "old"));
        renameSync(join(home, "next"), join(home, "kept"));
        unlinkSync(join(home, "old"));
      },
    },
    {
      label: "a file made read-only",
      change: (home: string) => chmodSync(join(home, "kept"), 0o444),
    },
    {
      label: "a changed link target",
      change: (home: string) => {
        unlinkSync(join(home, "link"));
        symlinkSync("else", join(home, "link"));
      },
    },
  ])("sees $label in the home snapshot", ({ change }) => {
    const home = tempDir("upgrade-home-");
    writeFileSync(join(home, "kept"), "same");
    chmodSync(join(home, "kept"), 0o644);
    symlinkSync("kept", join(home, "link"));
    const before = homeSnapshot(home);
    change(home);
    const after = homeSnapshot(home);
    chmodSync(join(home, "kept"), 0o644);
    expect(after).not.toEqual(before);
  });

  it.skipIf(process.platform === "win32")(
    "sees a changed mode of the home folder in the home snapshot",
    () => {
      const home = tempDir("upgrade-home-");
      chmodSync(home, 0o700);
      const before = homeSnapshot(home);
      chmodSync(home, 0o755);
      expect(homeSnapshot(home)).not.toEqual(before);
    },
  );

  it("requires each seeded thinking override that the SoT does not define to stay after sync", () => {
    const seed = models({ "gpt-6.2-astra": OLD, "gpt-6.3-astra": OLD });
    expect(keptOverrides(seed, SOT, SOT)).toEqual([
      "sync dropped or changed the deployed thinking override of openai-codex/gpt-6.2-astra",
    ]);
    expect(keptOverrides(seed, SOT, models({ "gpt-6.2-astra": OLD }))).toEqual([]);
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
