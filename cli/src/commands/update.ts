import { Command, Flag } from "effect/cli";
import { Effect } from "effect";

import { bail } from "../bail";

const noSync = Flag.Boolean("no-sync").pipe(
  Flag.withDescription("Update the kit only; skip the chained flag-less sync"),
  Flag.withDefault(false),
);

export const updateCommand = Command.make("update", { noSync }, (config) =>
  Effect.gen(function* () {
    const [{ isKitCheckout, kitHome }, { HostProcess }] = yield* Effect.promise(() =>
      Promise.all([import("../kitHome"), import("../engine-native/exec")]),
    );
    const run = Effect.gen(function* () {
      const home = yield* kitHome().pipe(
        Effect.catchTag("KitHomeInvalid", (invalid) =>
          Effect.die(new Error(invalid.message, { cause: invalid.cause })),
        ),
      );
      if (yield* isKitCheckout(home)) {
        const { updateCheckout } = yield* Effect.promise(() => import("../update/checkout"));
        return yield* updateCheckout(home, config.noSync);
      }
      if (home.includes("node_modules")) {
        const { updatePackage } = yield* Effect.promise(() => import("../update/package"));
        return yield* updatePackage(home, config.noSync);
      }
      return yield* bail(
        `kit home ${home} is neither a git checkout nor a global package install - reinstall the kit as a git checkout or with 'bun add -g docks-kit'`,
      );
    });
    return yield* run.pipe(Effect.provide(HostProcess.layer));
  }),
).pipe(
  Command.withDescription(
    "Self-update the kit: autodetects the install (git checkout -> ff-only pull; bun/npm global -> @latest). With a full-sync record for the active omp target, it chains a flag-less sync (--no-sync to skip). Otherwise it prints the plugin-only upgrade and full-sync commands.",
  ),
);
