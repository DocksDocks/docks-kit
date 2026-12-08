# omp context and compaction

`SoT/.omp/config.yml` ships no compaction threshold, so omp uses its
reserve-based default. This topic also lists the omp tools that the kit turns
on and how sync returns retired kit overrides to the omp defaults.

## When omp compacts

With `compaction.thresholdTokens` and `compaction.thresholdPercent` at their
default `-1`, omp computes the trigger from the context window of the model:

```text
threshold = contextWindow - max(floor(contextWindow * 0.15), 16384)
```

On every window that the kit roles use, the 15% reserve is larger than 16384.
So each lane compacts at 85% of its own window.

A fixed pin forces one token count on every lane. On a 1M-token Anthropic
window, a pin sized for a 272K-token window compacts at about 23% of the
window.

Check the deployed value after a sync:

```bash
omp config get compaction.thresholdTokens
```

The command must print `-1`, the omp default, unless you set another value.

Idle compaction stays at the omp default, off.

## Tools that the kit turns on

- `astGrep.enabled: true` gives the `ast_grep` tool. It searches code by its
  syntax tree, on the local disk only.
- `checkpoint.enabled: true` gives the `checkpoint` and `rewind` tools.
  `rewind` replaces the transcript after the checkpoint with a short report.
  It restores no file, git state, artifact, or process. A subagent gets the
  two tools only when its tool list asks for one of them.

## Overrides returned to the omp defaults

When the kit drops an override, `ompRemovals.ts OMP_RETIRED_VALUES` records
the key with its old kit value. Sync prunes a deployed key only while it holds
that value, so a value that you changed stays.

Sync cannot tell the old kit value from the same value that you set again,
and it prunes both. To keep an old kit value, set it in a project
configuration or in a `PI_CONFIG_FILES` file, which sync does not write. For
example, to keep `commands.enableOpencodeProject: false`, which turns off the
project OpenCode commands, set it there.

Sync finds a retired key only where `config.yml` sets it directly. It does not
follow a YAML merge key (`<<`). It does not prune a retired value that a merge
supplies, and after it prunes a direct entry, a merge in `config.yml` can
still supply the value. When the pruned entry holds an anchor that a merge
still uses, the prune can fail to write, and the entry stays.

The `github` tool is off by default. Its `pr_push` operation runs git
directly, so the `bash.patterns` guards do not see it. The `issue://` and
`pr://` read schemes do not need the tool: omp reads them through its GitHub
cache and `gh`, so they still work with `github.enabled: false`.
