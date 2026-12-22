import { configDefaults, defineConfig, type Plugin } from "vitest/config";
import { TEST_TIMEOUT_MS } from "./cli/test/lib/spawnTimeout";

/**
 * The omp trigger-rule backstop spreads about 70 s of processor time over one
 * child per core. It runs in a later group, so it starts only after every
 * other unit file has ended and does not share the cores with them
 * (DocksDocks/docks-kit#187).
 */
const BACKSTOP_TEST = "cli/test/unit/ompTriggerBackstop.test.ts";

/**
 * The review-benchmark maintainer suite runs its scripts with `sh`, `ps`, `gpg`,
 * GNU tar (`keys.mjs` needs `--sort=name` and `--to-command`, which the BSD tar
 * of macOS does not have), and the util-linux `script` command, so it runs on
 * Linux only (DocksDocks/docks-kit#192). Most of its cases start many git and
 * Bun children. Under the full `bun run check`, two loop cases took 15.5 s and
 * 20.4 s on a developer machine, past the 15 s default, so the project has a
 * higher ceiling; a hung child still fails the run.
 */
const REVIEW_BENCHMARK_TIMEOUT_MS = 60_000;
const REVIEW_BENCHMARK_PROJECTS =
  process.platform !== "linux"
    ? []
    : [
        {
          test: {
            name: "review-benchmark",
            include: [".agents/skills/review-benchmark/tests/**/*.test.mjs"],
            // Every test of the project runs with the fixture environment and git config of this file.
            setupFiles: [".agents/skills/review-benchmark/tests/setup.mjs"],
            testTimeout: REVIEW_BENCHMARK_TIMEOUT_MS,
          },
        },
      ];

const markdownAsText: Plugin = {
  name: "markdown-as-text",
  transform: (code, id) =>
    id.endsWith(".md") ? { code: `export default ${JSON.stringify(code)};`, map: null } : undefined,
};

export default defineConfig({
  test: {
    // The root global setups run once per run; the projects do not inherit them.
    globalSetup: ["cli/test/lib/rootGuard.ts"],
    // Ceilings and their rationale live in cli/test/lib/spawnTimeout.ts.
    testTimeout: TEST_TIMEOUT_MS,
    projects: [
      {
        plugins: [markdownAsText],
        test: {
          name: "unit",
          globalSetup: ["cli/test/lib/sharedCliEntry.ts"],
          include: ["cli/test/unit/**/*.test.ts"],
          exclude: [...configDefaults.exclude, BACKSTOP_TEST],
        },
      },
      {
        test: {
          name: "backstop",
          include: [BACKSTOP_TEST],
          sequence: { groupOrder: 1 },
        },
      },
      ...REVIEW_BENCHMARK_PROJECTS,
    ],
  },
});
