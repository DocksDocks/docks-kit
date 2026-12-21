# Sync layers

`docks-kit sync` deploys the omp SoT. It takes no positional target. Sync
writes no `.agents` or `.claude` folder of its own. omp's folders follow
`PI_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, and `XDG_DATA_HOME`, so an override
that points into one of those folders makes omp's files go there. Sync also
writes the kit plugin to `~/.docks-kit/omp-plugin`.

## omp (→ resolved agent dir)

AGENTS.md and mcp.json are whole-file deploys. Sync writes the new file beside
the real target and renames it over that target, so a crash leaves the old
file or the new one, and a symbolic link at the deployed path stays a link.
Sync refuses to replace a deployed file, and stops with a message that names
it, when the file is read-only, when it has more than one hard link, or when
the new file cannot get its owner and group.

The first install of `config.yml` requires a file system that supports hard
links. On Windows, use NTFS, not exFAT or FAT32. If another process creates
`config.yml` first, sync keeps that file and stops. Check the file, then run
`docks-kit sync` again. If sync cannot remove the temporary name after the
install, the private file remains installed. A later write can remove the
extra name after the writer exits.

config.yml and models.yml are deep-merged: SoT keys win, mappings merge, and
keys that only the deployed file holds survive, except a config.yml key with
`/` directly under `retry.fallbackChains`, which the merge drops. A SoT list
replaces the deployed list, except config.yml `bash.patterns`: the merge keeps
the user rules, and no allow rule loosens a deny or a prompt (see
`docks-kit docs command-guards`).

Preview and sync check the same final `config.yml` before deploying files.
They merge the settings and remove retired keys only when their values still
match the shipped values in `OMP_RETIRED_VALUES` in `ompRemovals.ts`.
If a merge or removal breaks a YAML reference or redirects it to another
value, give each anchor a unique name. Update the references and run sync again.
Sync leaves the files and the previous backup in place on this error.
When the final text changes, sync saves the original file once in
`config.yml.bak`. Before writing, sync compares the file with the copy it
read during preparation. It cannot detect an edit after this check. Close
other editors before you run sync.

Each retirement names the release that stopped shipping the item, and it
stays for `RETIREMENT_MINORS` (5) minor releases after that release; a major
release ends every older retirement. A unit test fails with "delete this
entry" when an entry is older.

Sync no longer removes the items that releases up to 0.25.0 retired. When a
home (an omp profile folder) may still hold them, run a sync of docks-kit
0.39.0 against that same home until it succeeds, for example
`bunx docks-kit@0.39.0 sync` with the same `HOME` and `OMP_PROFILE`, before you
update to a later release. Then `omp plugin list --json` lists no
`docks@docks` or `plan-lifecycle@docks` row, and `omp plugin marketplace list`
lists no `docks` marketplace.

Then the plugin pass reads `omp plugin list --json` and links the kit plugin
`docks-kit-omp`.

- A failed plugin command goes to the failure ledger with the manual command.
- When Git is present but the inventory cannot be read, sync warns and still
  links the kit plugin.
- While the inventory lists `pi-intercom`, each real sync prints one notice.
  The `talk` tool of the kit plugin replaces pi-intercom. Sync does not change
  the pi-intercom package or its files.

Without Git, a real sync still reads `omp plugin list --json`, warns, and skips
plugin mutations. It deploys the kit plugin files, so a kit plugin that omp
already links loads the new files after a restart.

After a plugin change or a changed deployed file, sync tells you to restart
omp, because omp loads extensions only at startup.

A dry run starts no omp subcommand and reads no inventory. When the
`package.json` of the omp plugin store records `docks-kit-omp`, it prints the
uninstall of that record and the link, as a real sync runs both. Otherwise it
prints the link with the inventory condition under which a real sync runs it.
Without Git, a dry run prints no plugin command.

The agent directory is `<config root>/agent`. The config root is
`~/<PI_CONFIG_DIR or .omp>`, plus `profiles/<name>` under an active profile
(`OMP_PROFILE`, else the legacy `PI_PROFILE`). For the default profile only,
`PI_CODING_AGENT_DIR` replaces the agent directory. The agent directory never
moves under XDG. Only the data root does: on
Linux and macOS, with no agent-directory override, an existing
`$XDG_DATA_HOME/omp` (or `$XDG_DATA_HOME/omp/profiles/<name>` for a named
profile) becomes the data root.

## Additive by default

Sync has no removal flag. A key, plugin, or file that only the user added
stays, except the `retry.fallbackChains` keys with `/` above. Two passes
remove kit content on every sync: the `ompRemovals.ts` retired-key inventory
above, and the kit plugin pass, which removes stale files from the kit-owned
`~/.docks-kit/omp-plugin`.
