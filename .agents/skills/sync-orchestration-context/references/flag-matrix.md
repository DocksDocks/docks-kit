# Flag Matrix - docks-kit sync

This file is the only flag table. `parseArgs.ts parseArgs` owns the engine
vocabulary, and `cli/src/commands/sync.ts syncCommand` owns the public options.

| Flag | `Ctx` field | Notes |
|------|-------------|-------|
| `--dry-run` | `ctx.dryRun` | Preview only. Also skips the sync lock and the folder locks. |
| `--verbose` | `ctx.verbose` | Also prints no-op confirmations. The public `sync` command also accepts `-v`. |

Do not add a removal flag: the omp retired-key passes run on every sync.
