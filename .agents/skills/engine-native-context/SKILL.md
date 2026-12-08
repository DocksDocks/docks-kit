---
name: engine-native-context
description: "Use when modifying cli/src/engine-native, the cli/src/engine.ts engine seam or requireSupportedHost, the cli/src/main.ts native-raw harness path, cli/test/golden-dryrun.ts, cli/test/golden-mutation.ts, cli/test/lib/golden*.ts, or cli/test/goldens; covers the golden-regression contract, the removed-engine failure for DOCKS_KIT_ENGINE value bash, the p() slash-join rule, the typed engine aborts (HelpShown, UsageRefused, LockWaitInvalid), jq.ts JSON helpers, prove-red, GOLDEN_FILTER, and supported-host rejection before engine execution. Not for sync flags or sync dispatch (use sync-orchestration-context) or toolchain pins and installs (use toolchain-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - cli/src/engine-native/index.ts
    - cli/src/engine.ts
    - cli/src/main.ts
    - cli/src/engine-native/exec.ts
    - cli/src/engine-native/jq.ts
    - cli/src/engine-native/parseHelp.ts
    - cli/src/engine-native/os/targets.ts
    - cli/test/unit/engine.test.ts
    - cli/test/golden-dryrun.ts
    - cli/test/golden-mutation.ts
    - cli/test/lib/goldenResources.ts
    - cli/test/lib/goldenExecution.ts
    - cli/test/lib/goldenSnapshot.ts
    - cli/test/lib/goldenCli.ts
    - cli/test/lib/goldenMutationCatalog.ts
    - cli/test/lib/goldenPlatform.ts
    - cli/test/lib/goldenProveRed.ts
  updated: "2026-12-02"
---

# EngineNative Golden Contract

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
Golden tests are the regression contract. A behavior change keeps
`bun run golden:dryrun` and `bun run golden:mutation` green, or it regenerates
the goldens with `--update-goldens` in the same reviewed diff.
</constraint>

<constraint>
Build each path that output shows with `exec.ts p`, not `node:path.join`.
Output is snapshotted with forward slashes on every host.
</constraint>

<constraint>
End an intentional abort or a validation failure with a typed failure in the
error channel: `HelpShown` or `UsageRefused` (`parseHelp.ts`), or
`LockWaitInvalid` (`syncDispatch.ts`). Never throw for an abort. Never swallow
a failed child process: that turns a real sync failure into a success log.
</constraint>

## Gotchas

- An output text change can break many dry-run goldens at once. Set
  `GOLDEN_FILTER=<regex>` to find the break first, then update the goldens.
- Do not run a real sync against the live home of the user during golden
  maintenance. Tests change only a temporary HOME.
- The `seed` check of a mutation case (`goldenSnapshot.ts seededTreeProblems`)
  proves that the final names and bytes stayed the same. It does not prove
  that no write happened: a rewrite with the same bytes passes.
- `engine.test.ts` "supported host boundary" lists the hosts by hand. Add a
  case when a host joins `os/targets.ts HOST_TARGETS`.
- No unit test covers the CRLF line of `goldenSnapshot.ts normalizeOutput`.
