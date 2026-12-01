# Kit Store And Root Tier Toggles

Part of `omp-sync-context`. Read the SKILL.md constraints first.

## Kit Store

The SQLite store `~/.docks-kit/kit.db` holds the TTL cache `cache_entry`,
which `toolchain outdated` uses through `kitDb.ts readCache` and `writeCache`.
Schema 1 also keeps the tables `omp_session` and `harness_selection`. No code
reads or writes them. They stay in `kitDb.ts MIGRATIONS[0]` only to keep
schema 1, so older kits still open the store; a `DROP` migration would raise
the schema and make older kits refuse the store.
Resolve the store path from the engine home (`home.ts engineHome`) with
`kitDb.ts kitDbFile`.
Open the store only through `kitDb.ts withKitDb`, which applies the migrations.
Append a new migration to `kitDb.ts MIGRATIONS`; never edit a shipped entry.
A migration may drop and recreate `cache_entry`, because every row can be
fetched again (`kitDb.ts MIGRATIONS` comment).
Write the state directory with mode `0700`.
Chmod the database file to mode `0600`.
Never create the store on a read when `kit.db` does not exist.
A read of an existing store changes no permissions. SQLite still opens the
store read-write and in WAL mode, so a read can need write access to the
state directory and the database file; `readCache` treats a failed read as a
cache miss.

`withKitDb` refuses a store whose `user_version` is above
`KIT_DB_SCHEMA_VERSION` with `KitDbTooNewError`, which tells the user to run
`docks-kit update`. The check runs again under the migration lock, so a
newer kit that migrates in parallel is never downgraded.
`readCache` treats a missing, corrupt, or too-new store as a cache miss, and
`writeCache` ignores a failed write, because the cache is an optimization.
Cache rows carry the kit version as fingerprint, so a new release fetches
them again.
`sync` never opens `kit.db`.

Verify the store:
`bunx vitest run cli/test/unit/kitDb.test.ts -t "creates no store when a read finds no kit.db"`,
`bunx vitest run cli/test/unit/kitDb.test.ts -t "treats a corrupt SQLite store as a cache miss"`,
`bunx vitest run cli/test/unit/kitDb.test.ts -t "refuses a store from a newer schema and keeps its rows"`,
and `bunx vitest run cli/test/unit/kitDb.test.ts -t "keeps schema 1 with its unused tables, so an older kit still opens the store"`.

## Root Tier Toggles

`docks-kit --fast` and `docks-kit --ultrafast` are flags of the `docks-kit`
root command (`cli/src/commands/root.ts`). A subcommand does not accept them.
They write only `tier.openai` in the deployed `config.yml`, through
`ompFastMode.ts toggleDeployedOpenAiTier`, and they never open `kit.db`.
`--fast` toggles between `priority` and `none`; `--ultrafast` toggles between
`ultrafast` and `none`. Any value other than the ON tier of the flag switches
to that ON tier.
Both flags together exit 2 with `Pass either --fast or --ultrafast, not both`
before any lock or write.
`root.ts toggleTierUnderLocks` owns the config check and the locks (see
SKILL.md `### Folder Locks`).

Verify the toggles:
`bunx vitest run cli/test/unit/ompFastMode.test.ts -t "turns fast on and changes only tier.openai"`,
`bunx vitest run cli/test/unit/rootFlags.test.ts -t "turns fast mode on and off and changes only tier.openai"`,
`bunx vitest run cli/test/unit/rootFlags.test.ts -t "turns ultrafast mode on and off and changes only tier.openai"`,
and `bunx vitest run cli/test/unit/rootFlags.test.ts -t "with exit 2 before any lock or write"`.
