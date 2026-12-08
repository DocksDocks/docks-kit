# omp Plugins And Marketplace

Part of `omp-sync-context`. Read the SKILL.md constraints first.

The kit plugin `docks-kit-omp` ships the kit skills, agents, and extensions,
so sync installs no marketplace plugin. The plugin pass
(`ompPlugins.ts syncPlugins`) retires the former `docks@docks` and
`plan-lifecycle@docks` plugins and the `docks` marketplace, prints the
pi-intercom notice, and links the kit plugin.

## Failures And Warnings

Report a non-zero exit of an omp plugin command through
`failures.ts recordFailure` in `runPluginCommand`, and put the manual command
in the message. Use `warn` only for a project-scope row, which needs a manual
uninstall in that project, and for an unavailable inventory.

## The pi-intercom Notice

Sync does not install, update, or configure `pi-intercom`. The `talk`
extension of the kit plugin replaces it. While the inventory lists a
`pi-intercom` npm row, each real sync prints one notice
(`ompPlugins.ts piIntercomNotice`) and changes nothing. The notice gives no
removal command: omp resolves a name at removal time, and no record shows who
installed the package.

Tests: `cli/test/unit/ompPluginInventory.test.ts`.
