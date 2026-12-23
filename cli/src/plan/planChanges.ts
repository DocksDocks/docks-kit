import { stepId } from "./core";
import {
  blankFencedRegions,
  delimiterOffsets,
  filePaths,
  isBlank,
  subsectionSpan,
  table,
} from "./markdown";
import {
  FIXED_DELEGATION_LINES,
  PLANNED_WORK_SECTIONS,
  STEPS_HEADER,
  goalWork,
  isDelegationLine,
  liveDelegationLines,
  type ParsedPlan,
  type Step,
} from "./records";

export function plannedWorkChanges(before: ParsedPlan, after: ParsedPlan): Array<string> {
  const lines = liveDelegationLines(after.sections.get("Goal") ?? "");
  const fixed = lines.length === 1 && FIXED_DELEGATION_LINES.has(lines[0]) ? lines[0] : undefined;
  return PLANNED_WORK_SECTIONS.filter((name) => {
    const was = before.sections.get(name) ?? "";
    const now = after.sections.get(name) ?? "";
    return name === "Goal" && fixed !== undefined
      ? goalWork(was, (text) => text === fixed, false) !==
          goalWork(now, (text) => text === fixed, false)
      : was !== now;
  });
}

export function stepsWithoutStatus(plan: ParsedPlan): string {
  const parsed = table(plan.sections.get("Steps") ?? "", STEPS_HEADER, true);
  if (parsed.start < 0) return plan.sections.get("Steps") ?? "";
  const first = parsed.end - parsed.rows.length;
  return parsed.lines
    .map((line, index) => {
      if (index < first || index >= parsed.end || parsed.rows[index - first].length !== 8)
        return line;

      const offsets = delimiterOffsets(line);
      return `${line.slice(0, offsets[6] + 1)}${line.slice(offsets[7])}`;
    })
    .join("\n");
}

type StepRule = (was: Step, now: Step) => boolean;

const addsFilesOnly: StepRule = (was, now) => {
  const paths = filePaths(now.files);
  return (
    now.task === was.task &&
    now.doneWhen === was.doneWhen &&
    now.depends === was.depends &&
    now.effect === was.effect &&
    [...filePaths(was.files)].every((path) => paths.has(path))
  );
};

const keepsEffectScope: StepRule = (was, now) =>
  (was.effect === "local" && now.effect === "local") || addsFilesOnly(was, now);

function stepsEditKeeps(before: ParsedPlan, after: ParsedPlan, rule: StepRule): boolean {
  if (before.malformedSteps.length > 0 || after.malformedSteps.length > 0) return false;
  if (before.stepsFrame === undefined || before.stepsFrame !== after.stepsFrame) return false;
  if (after.steps.length < before.steps.length) return false;
  const kept = before.steps.every((was, index) => {
    const now = after.steps[index];
    return now.id === was.id && now.display === was.display && rule(was, now);
  });
  if (!kept) return false;
  const ids = new Set(before.steps.map((step) => stepId(step.id)));
  for (const row of after.steps.slice(before.steps.length)) {
    if (row.effect !== "local" || ids.has(stepId(row.id))) return false;
    ids.add(stepId(row.id));
  }
  return true;
}

const noRoundStepsEdit = (before: ParsedPlan, after: ParsedPlan): boolean =>
  stepsEditKeeps(before, after, addsFilesOnly);

export function reviewedWorkChanges(
  before: ParsedPlan,
  after: ParsedPlan,
  goalExempt: boolean,
): Array<string> {
  return plannedWorkChanges(before, after).filter((name) => {
    if (name === "Steps")
      return (
        stepsWithoutStatus(before) !== stepsWithoutStatus(after) && !noRoundStepsEdit(before, after)
      );
    return !(goalExempt && name === "Goal");
  });
}

const FINDING_LISTS: ReadonlyArray<string> = ["### Finding inventory", "### Dispositions"];

type FindingList =
  | { readonly kind: "absent" }
  | { readonly kind: "unique"; readonly text: string }
  | { readonly kind: "duplicate" };

function findingList(plan: ParsedPlan, heading: string): FindingList {
  const research = plan.sections.get("Research") ?? "";
  const { count, first, end } = subsectionSpan(
    blankFencedRegions(research, true).split("\n"),
    heading,
  );
  if (count === 0) return { kind: "absent" };
  if (count > 1) return { kind: "duplicate" };
  const lines = research.split("\n").slice(first, end);
  return { kind: "unique", text: lines.filter((line) => !isBlank(line)).join("\n") };
}

function sameFindingList(was: FindingList, now: FindingList): boolean {
  if (was.kind === "unique" && now.kind === "unique") return was.text === now.text;
  return was.kind === "absent" && now.kind === "absent";
}

export function holdsFindingList(plan: ParsedPlan): boolean {
  return FINDING_LISTS.some((heading) => findingList(plan, heading).kind !== "absent");
}

export function keepsFindingLists(before: ParsedPlan, after: ParsedPlan): boolean {
  return FINDING_LISTS.every((heading) =>
    sameFindingList(findingList(before, heading), findingList(after, heading)),
  );
}

interface FindingListChange {
  readonly researchChanged: boolean;
  readonly listsKept: boolean;
}

export type ReplayReading =
  | { readonly kind: "read"; readonly before: ParsedPlan; readonly after: ParsedPlan }
  | { readonly kind: "publishedRefused"; readonly before: ParsedPlan; readonly after: ParsedPlan }
  | { readonly kind: "preEditRefused" };

export function findingListChange(reading: ReplayReading): FindingListChange {
  let change: FindingListChange;
  switch (reading.kind) {
    case "read":
      change = {
        researchChanged: reviewedWorkChanges(reading.before, reading.after, false).includes(
          "Research",
        ),
        listsKept: keepsFindingLists(reading.before, reading.after),
      };
      break;
    case "publishedRefused":
      change = {
        researchChanged: false,
        listsKept: keepsFindingLists(reading.before, reading.after),
      };
      break;
    case "preEditRefused":
      change = { researchChanged: true, listsKept: false };
      break;
  }
  return change;
}

const PARENT_REVIEWED_SECTIONS: ReadonlyArray<string> = ["Goal", "Acceptance", "Do not touch"];
const SCOPE_SECTIONS: ReadonlyArray<string> = ["Goal", "Do not touch"];
const PASSED_ADVICE = "plan review passed before this edit";

const roundAdvice = (sections: ReadonlyArray<string>): string =>
  `${PASSED_ADVICE}; changed sections: ${sections.join(", ")}; review all such edits in one plan-review round before code that depends on them or the next code-review round`;

interface PostPassOptions {
  readonly parent: boolean;
  readonly narrow: boolean;
  readonly lists: FindingListChange;
}

function scopeAdvice(
  changed: ReadonlyArray<string>,
  before: ParsedPlan,
  after: ParsedPlan,
  listsKept: boolean,
): ReadonlyArray<string> {
  const round = changed.filter(
    (name) =>
      SCOPE_SECTIONS.includes(name) ||
      (name === "Steps" && !stepsEditKeeps(before, after, keepsEffectScope)) ||
      (name === "Research" && !listsKept),
  );
  const kept = changed.filter((name) => !round.includes(name));
  return [
    ...(round.length > 0 ? [roundAdvice(round)] : []),
    ...(kept.length > 0
      ? [
          `${PASSED_ADVICE}; changed sections: ${kept.join(", ")}; these edits keep the goal and the scope, so they need no plan-review round; the next code-review round checks the plan diff`,
        ]
      : []),
  ];
}

export function postPassAdvice(
  changedWork: ReadonlyArray<string>,
  before: ParsedPlan,
  after: ParsedPlan,
  { parent, narrow, lists }: PostPassOptions,
): ReadonlyArray<string> {
  const changed =
    lists.researchChanged && !lists.listsKept && !changedWork.includes("Research")
      ? PLANNED_WORK_SECTIONS.filter((name) => name === "Research" || changedWork.includes(name))
      : changedWork;
  if (changed.length === 0) return [];
  const { listsKept } = lists;
  if (!parent && !narrow) return scopeAdvice(changed, before, after, listsKept);
  const stepsExempt = changed.includes("Steps") && noRoundStepsEdit(before, after);

  const reviewed = changed.filter(
    (name) =>
      !(name === "Steps" && stepsExempt) &&
      (!parent ||
        name === "Steps" ||
        PARENT_REVIEWED_SECTIONS.includes(name) ||
        (name === "Research" && !listsKept)),
  );
  if (parent)
    return reviewed.length > 0
      ? [roundAdvice(reviewed)]
      : [
          `${PASSED_ADVICE}; the parent keeps its Goal, Acceptance, and Do not touch, so it needs no plan-review round`,
        ];
  const advice: Array<string> = [];
  if (reviewed.some((name) => name !== "Research" || !listsKept))
    advice.push(roundAdvice(reviewed));
  else if (reviewed.includes("Research"))
    advice.push(
      `${PASSED_ADVICE}; changed sections: Research; review the Research edits that a later step relies on in one plan-review round before the landing pull request`,
    );
  if (stepsExempt)
    advice.push(
      stepsScopeKept(before, after)
        ? `${PASSED_ADVICE}; the Steps edit keeps the existing Steps scope, so it needs no plan-review round; the next code-review round checks the plan diff`
        : `${PASSED_ADVICE}; the Steps edit only adds Files paths or appended local steps, so it needs no plan-review round; the next code-review round checks the plan diff`,
    );
  return advice;
}

function stepsScopeKept(before: ParsedPlan, after: ParsedPlan): boolean {
  return (
    before.steps.length === after.steps.length &&
    before.steps.every((was, index) => {
      const paths = filePaths(after.steps[index].files);
      const wasPaths = filePaths(was.files);
      return paths.size === wasPaths.size && [...wasPaths].every((path) => paths.has(path));
    })
  );
}

export function delegationLinesRemovedOnly(before: ParsedPlan, after: ParsedPlan): boolean {
  const was = before.sections.get("Goal") ?? "";
  const now = after.sections.get("Goal") ?? "";
  return (
    liveDelegationLines(was).length > 0 &&
    liveDelegationLines(now).length === 0 &&
    goalWork(was, isDelegationLine, true) === goalWork(now, isDelegationLine, true)
  );
}

export function scopeChanged(before: ParsedPlan, after: ParsedPlan): boolean {
  return after.steps.some((row) => {
    const was = before.steps.find((step) => step.id === row.id);
    if (!was) return true;
    const paths = filePaths(was.files);
    return (
      row.task !== was.task ||
      row.doneWhen !== was.doneWhen ||
      [...filePaths(row.files)].some((entry) => !paths.has(entry))
    );
  });
}
