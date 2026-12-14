import { fail } from "./types";

export const ROUND_NUMBER = /^[1-9][0-9]{0,5}$/;

export function parseIssueNumber(value: string | undefined, kind = "plan issue"): number {
  const match = /^#?([1-9]\d*)$/.exec(String(value ?? ""));
  if (!match) return fail(`invalid ${kind}: ${value ?? "(missing)"}`);
  return Number(match[1]);
}

export interface RepoTarget {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

export function parseRepoTarget(value: string): RepoTarget {
  const target = /^([^/\s]+)\/([^/\s]+)\/([^/\s]+)$/.exec(value);
  if (!target) return fail(`invalid --repo: ${value} (use <host>/<owner>/<repo>)`);
  const [, host, owner, name] = target;
  return { host, owner, name };
}

interface FlagRule {
  readonly format?: RegExp;
  readonly required?: boolean;
  readonly repeatable?: boolean;
  readonly takesNoValue?: boolean;
}

export type FlagRules = Readonly<Record<string, FlagRule>>;

export interface FlagValues {
  readonly values: ReadonlyMap<string, string>;
  readonly lists: ReadonlyMap<string, ReadonlyArray<string>>;
}

export interface Flags extends FlagValues {
  readonly switches: ReadonlySet<string>;
  readonly missing: ReadonlyArray<string>;
  readonly firstMalformed: string | undefined;
  readonly valuePositions: ReadonlyMap<string, ReadonlyArray<number>>;
}

export interface FlagProblem {
  readonly kind: "unknown" | "twice" | "no value";
  readonly flag: string;
}

export const NO_VALUE = "has no value";

export const isFlagProblem = (read: Flags | FlagProblem): read is FlagProblem => "kind" in read;

export function readFlags(args: ReadonlyArray<string>, rules: FlagRules): Flags | FlagProblem {
  const values = new Map<string, string>();
  const lists = new Map<string, Array<string>>();
  const switches = new Set<string>();
  const valuePositions = new Map<string, Array<number>>();
  let firstMalformed: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!Object.hasOwn(rules, flag)) return { kind: "unknown", flag };
    const rule = rules[flag];
    if (!rule.repeatable && (values.has(flag) || switches.has(flag)))
      return { kind: "twice", flag };
    if (rule.takesNoValue) {
      switches.add(flag);
      continue;
    }
    index += 1;
    const value = args[index];
    if (value === undefined || value === "" || Object.hasOwn(rules, value))
      return { kind: "no value", flag };
    if (firstMalformed === undefined && rule.format !== undefined && !rule.format.test(value))
      firstMalformed = flag;
    valuePositions.set(flag, [...(valuePositions.get(flag) ?? []), index]);
    if (rule.repeatable) lists.set(flag, [...(lists.get(flag) ?? []), value]);
    else values.set(flag, value);
  }
  const missing = Object.keys(rules).filter((flag) => rules[flag].required && !values.has(flag));
  return { values, lists, switches, missing, firstMalformed, valuePositions };
}

export function valuesAt(flags: Flags, args: ReadonlyArray<string>): FlagValues {
  const values = new Map<string, string>();
  const lists = new Map<string, ReadonlyArray<string>>();
  for (const [flag, positions] of flags.valuePositions) {
    const picked = positions.map((position) => args[position]);
    if (flags.lists.has(flag)) lists.set(flag, picked);
    else values.set(flag, picked[0]);
  }
  return { values, lists };
}

export function parseOptions(args: ReadonlyArray<string>, rules: FlagRules): Flags {
  const read = readFlags(args, rules);
  if (!isFlagProblem(read)) return read;
  return fail(
    read.kind === "no value" ? `${read.flag} ${NO_VALUE}` : `invalid option: ${read.flag}`,
  );
}
