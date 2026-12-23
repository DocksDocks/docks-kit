import { Effect } from "effect";

import type { FlagRules } from "./args";
import { baseBlob, checkoutState } from "./checkout";
import { PLAN_COMMAND_CHOICES, PLAN_COMMAND_NAMES } from "./commandNames";
import {
  createPlan,
  EDIT_FLAGS,
  editPlan,
  exportPlan,
  LIST_FLAGS,
  listPlans,
  NEW_FLAGS,
  setPlanStatus,
  setStepStatus,
  SHOW_FLAGS,
  showPlan,
} from "./commands/crud";
import { fileFollowUp, FOLLOW_UP_FLAGS } from "./commands/followUp";
import { archivePlan, PR_FLAGS, reopenPlan, retirePlan } from "./commands/lifecycle";
import { REASON_FLAGS, type PlanServices } from "./commands/shared";
import { dispositions, DISPOSITIONS_FLAGS } from "./dispositions";
import { planFollowUps } from "./followUps";
import { LAND_CHECK_FLAGS, LAND_CONFIRM_FLAGS, landCheck, landConfirm } from "./landing";
import { printErrorLine, refuse } from "./output";
import { RECORD_FLAGS, recordComment } from "./recordComment";
import { COMMENT_FLAGS, roundComment } from "./roundComment";
import { INPUTS_FLAGS, reviewInputs } from "./roundInputs";
import { PlanServicesLive, withProcessScope } from "./services";
import { planStats, STATS_FLAGS } from "./stats";
import type { PlanFailure } from "./types";

type ExitCode = (args: ReadonlyArray<string>) => Effect.Effect<number, never, PlanServices>;

interface PlanCommand {
  readonly flags: FlagRules;
  readonly run: ExitCode;
}

const printFailure = (error: PlanFailure): Effect.Effect<number> =>
  printErrorLine(error.message).pipe(Effect.as(1));

const exitCode =
  (
    run: (args: ReadonlyArray<string>) => Effect.Effect<unknown, PlanFailure, PlanServices>,
  ): ExitCode =>
  (args) =>
    run(args).pipe(
      Effect.as(0),
      Effect.catchTags({
        PlanRefusal: printFailure,
        GhError: printFailure,
        GraphqlError: printFailure,
        GitError: printFailure,
        FileError: printFailure,
        SpawnError: printFailure,
        UnknownCreateError: (error) => printErrorLine(error.message).pipe(Effect.as(3)),
        UnknownPostError: (error) => printErrorLine(error.message).pipe(Effect.as(3)),
      }),
    );

type PlanCommandName = (typeof PLAN_COMMAND_NAMES)[number];

const COMMANDS: Readonly<Record<PlanCommandName, PlanCommand>> = {
  new: { flags: NEW_FLAGS, run: exitCode(createPlan) },
  show: { flags: SHOW_FLAGS, run: exitCode(showPlan) },
  export: { flags: {}, run: exitCode(exportPlan) },
  edit: { flags: EDIT_FLAGS, run: exitCode(editPlan) },
  status: { flags: REASON_FLAGS, run: exitCode(setPlanStatus) },
  step: { flags: {}, run: exitCode(setStepStatus) },
  list: { flags: LIST_FLAGS, run: exitCode(listPlans) },
  stats: { flags: STATS_FLAGS, run: exitCode(planStats) },
  archive: { flags: PR_FLAGS, run: exitCode(archivePlan) },
  retire: { flags: REASON_FLAGS, run: exitCode(retirePlan) },
  reopen: { flags: PR_FLAGS, run: exitCode(reopenPlan) },
  "follow-up": { flags: FOLLOW_UP_FLAGS, run: exitCode(fileFollowUp) },
  "follow-ups": { flags: {}, run: exitCode(planFollowUps) },
  dispositions: { flags: DISPOSITIONS_FLAGS, run: exitCode(dispositions) },
  "land-check": { flags: LAND_CHECK_FLAGS, run: exitCode(landCheck) },
  "land-confirm": { flags: LAND_CONFIRM_FLAGS, run: exitCode(landConfirm) },
  "review-inputs": { flags: INPUTS_FLAGS, run: exitCode(reviewInputs) },
  "round-comment": { flags: COMMENT_FLAGS, run: exitCode(roundComment) },
  record: { flags: RECORD_FLAGS, run: exitCode(recordComment) },
  "base-blob": {
    flags: {},
    run: (args) =>
      baseBlob(args).pipe(
        Effect.catchTag("SpawnError", (error) => printErrorLine(error.message).pipe(Effect.as(2))),
      ),
  },
  "checkout-state": { flags: {}, run: checkoutState },
};

export const PLAN_COMMANDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map(
  PLAN_COMMAND_NAMES.map((name) => [name, Object.keys(COMMANDS[name].flags)]),
);

const USAGE = `usage: docks-kit plan <${PLAN_COMMAND_CHOICES}> ...`;

const isPlanCommand = (name: string | undefined): name is PlanCommandName =>
  name !== undefined && Object.hasOwn(COMMANDS, name);

export const runPlanWithServices = (
  args: ReadonlyArray<string>,
): Effect.Effect<number, never, PlanServices> =>
  withProcessScope(
    Effect.gen(function* () {
      const command = args[0];
      if (!isPlanCommand(command)) return yield* printFailure(refuse(USAGE));
      return yield* COMMANDS[command].run(args.slice(1));
    }),
  );

export const runPlan = (args: ReadonlyArray<string>) =>
  runPlanWithServices(args).pipe(Effect.provide(PlanServicesLive));
