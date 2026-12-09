# Sync layers

`docks-kit sync` deploys the omp SoT. It takes no positional target. Sync
writes no `.agents` or `.claude` folder of its own. omp's folders follow
`PI_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, and `XDG_DATA_HOME`, so an override
that points into one of those folders makes omp's files go there. Sync also
writes the kit plugin to `~/.docks-kit/omp-plugin`.

## omp (→ resolved agent dir)

AGENTS.md and mcp.json are whole-file deploys.
config.yml and models.yml are deep-merged: SoT keys win, mappings merge, and
keys that only the deployed file holds survive, except a config.yml key with
`/` directly under `retry.fallbackChains`, which the merge drops. A SoT list
replaces the deployed list, except config.yml `bash.patterns`: the merge keeps
the user rules, and no allow rule loosens a deny or a prompt (see
`docks-kit docs command-guards`).

After each merge, every sync removes retired kit content: the retired kit
`bash.patterns` rules, config.yml keys whose deployed value still equals a
value that the kit shipped, the retired `providers.webSearchOrder` key at any
value, and models.yml blocks that still equal a block that the kit shipped.
The inventory is in `ompRemovals.ts`.

Then the plugin pass reads `omp plugin list --json`, retires the former
`docks` marketplace plugins, and links the kit plugin `docks-kit-omp`.

- A user-scope install of `docks@docks` or `plan-lifecycle@docks` is
  uninstalled. When no uninstall failed and omp's `marketplaces.json` lists
  the `docks` marketplace, sync also removes that marketplace.
- For a project-scope install, sync changes nothing in that project. It warns
  with the command to run from that project:
  `omp plugin uninstall --scope project <id>`.
- A failed uninstall or removal goes to the failure ledger with the manual
  command.
- When Git is present but the inventory cannot be read, sync warns, skips the
  retirement, and still links the kit plugin. A later sync tries again.
- While the inventory lists `pi-intercom`, each real sync prints one notice.
  The `talk` tool of the kit plugin replaces pi-intercom. Sync does not change
  the pi-intercom package or its files.

Only the omp plugin commands need Git. Without Git, sync warns and runs no omp
plugin command, also when the inventory cannot be read. A real sync still
deploys the kit plugin files, so a kit plugin that omp already links loads the
new files after a restart.

After a plugin change or a changed deployed file, sync tells you to restart
omp, because omp loads extensions only at startup.

A dry run starts no omp subcommand and reads no inventory. So it prints the
plugin commands that a real sync can run: an uninstall of each retired id, the
marketplace removal when `marketplaces.json` lists `docks`, and the link. A
real sync skips an uninstall with no user-scope install and a link that is
already current. Without Git, a dry run prints no plugin command.

The agent directory is `<config root>/agent`. The config root is
`~/<PI_CONFIG_DIR or .omp>`, plus `profiles/<name>` under an active profile
(`OMP_PROFILE`, else the legacy `PI_PROFILE`). For the default profile only,
`PI_CODING_AGENT_DIR` replaces the agent directory. The agent directory never
moves under XDG. Only the data root that holds `marketplaces.json` does: on
Linux and macOS, with no agent-directory override, an existing
`$XDG_DATA_HOME/omp` (or `$XDG_DATA_HOME/omp/profiles/<name>` for a named
profile) becomes the data root.

## Additive by default

Sync has no removal flag. A key, plugin, or file that only the user added
stays, except the `retry.fallbackChains` keys with `/` and
`providers.webSearchOrder` above. Three passes remove kit content on every
sync: the `ompRemovals.ts` retired-key inventory above, the kit plugin pass,
which removes stale files from the kit-owned `~/.docks-kit/omp-plugin`, and
the retirement of the former marketplace plugins above.
