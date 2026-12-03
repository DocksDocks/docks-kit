/**
 * A stand-in `gh` for the replay tests of the ci-speed recipes
 * (`cli/test/unit/ciSpeedRecipes.test.ts`). A two-line shell wrapper on `PATH`
 * runs it with Bun.
 *
 * It appends each argument list to the file that `GH_CALLS` names and answers
 * from the JSON fixture that `GH_FIXTURE` names. A key is the endpoint of
 * `gh api`, or `run list`; its value is `{ "pages": [...] }` or `{ "exit": <n> }`.
 * Like gh 2.106.0, it refuses `--slurp` without `--paginate` and `--slurp` with
 * `--jq`, so a recipe that real gh refuses fails here too.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

type Entry = { readonly pages: ReadonlyArray<unknown> } | { readonly exit: number };

/** The options of `gh api` and `gh run list` that the recipes pass with a value. */
const OPTIONS_WITH_VALUE: Record<string, true> = {
  "--jq": true,
  "-q": true,
  "-X": true,
  "--method": true,
  "-f": true,
  "--raw-field": true,
  "-F": true,
  "--field": true,
  "-H": true,
  "--header": true,
  "-R": true,
  "--repo": true,
  "-w": true,
  "--workflow": true,
  "-e": true,
  "--event": true,
  "-L": true,
  "--limit": true,
  "--json": true,
  "--hostname": true,
};

interface Invocation {
  readonly key: string;
  readonly paginate: boolean;
  readonly slurp: boolean;
  readonly filter: string | undefined;
}

function parse(args: ReadonlyArray<string>): Invocation {
  const runList = args[0] === "run" && args[1] === "list";
  let endpoint: string | undefined;
  let paginate = false;
  let slurp = false;
  let filter: string | undefined;
  for (let index = runList ? 2 : 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--paginate") paginate = true;
    else if (arg === "--slurp") slurp = true;
    else if (OPTIONS_WITH_VALUE[arg] === true) {
      if (arg === "--jq" || arg === "-q") filter = args[index + 1];
      index += 1;
    } else if (!arg.startsWith("-") && endpoint === undefined) endpoint = arg;
  }
  return { key: runList ? "run list" : (endpoint ?? ""), paginate, slurp, filter };
}

function fail(message: string, code: number): void {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}

function main(): void {
  const args = process.argv.slice(2);
  const calls = process.env["GH_CALLS"];
  if (calls !== undefined) appendFileSync(calls, `${args.join(" ")}\n`);
  const call = parse(args);
  if (call.slurp && !call.paginate) return fail("`--paginate` required when passing `--slurp`", 1);
  if (call.slurp && call.filter !== undefined) {
    return fail("the `--slurp` option is not supported with `--jq` or `--template`", 1);
  }
  const fixtures = JSON.parse(readFileSync(process.env["GH_FIXTURE"] ?? "", "utf8")) as Record<
    string,
    Entry
  >;
  const entry = fixtures[call.key];
  if (entry === undefined) return fail("gh: Not Found (HTTP 404)", 1);
  if ("exit" in entry) return fail(`gh: request failed for ${call.key}`, entry.exit);
  const pages = call.paginate ? entry.pages : entry.pages.slice(0, 1);
  if (call.slurp) {
    process.stdout.write(`${JSON.stringify(pages)}\n`);
    return;
  }
  for (const page of pages) {
    if (call.filter === undefined) {
      process.stdout.write(`${JSON.stringify(page)}\n`);
      continue;
    }
    const jq = spawnSync("jq", ["-r", call.filter], {
      input: JSON.stringify(page),
      encoding: "utf8",
    });
    if (jq.error) throw jq.error;
    process.stdout.write(jq.stdout);
    if (jq.status !== 0) return fail(jq.stderr.trimEnd(), jq.status ?? 1);
  }
}

main();
