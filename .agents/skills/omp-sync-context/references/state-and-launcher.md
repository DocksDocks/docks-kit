# Kit Store And Root Tier Toggles

Part of `omp-sync-context`. Read the SKILL.md constraints first.

## Kit Store

The SQLite store `~/.docks-kit/kit.db` holds the TTL cache `cache_entry` of
`toolchain outdated` (`kitDb.ts readCache` and `writeCache`).

- Open the store only through `kitDb.ts withKitDb`, which applies the
  migrations.
- Append a new migration to `kitDb.ts MIGRATIONS`. Never edit a shipped entry.
- Do not drop the unused schema 1 tables `omp_session` and
  `harness_selection`. A `DROP` migration raises the schema, and older kits
  then refuse the store.
- A migration may drop and recreate `cache_entry`, because every row can be
  fetched again.
- Treat every cache failure as a miss: the cache is an optimization.
- `sync` never opens `kit.db`.

Tests: `cli/test/unit/kitDb.test.ts`.

## Root Tier Toggles

`docks-kit --fast` and `docks-kit --ultrafast` are flags of the root command
(`cli/src/commands/root.ts`). They change only `tier.openai` in the deployed
`config.yml` (`ompFastMode.ts toggleDeployedOpenAiTier`).
`root.ts toggleTierUnderLocks` owns the config check and the locks (see
SKILL.md `### Folder Locks`).

Tests: `cli/test/unit/ompFastMode.test.ts` and `cli/test/unit/rootFlags.test.ts`.
