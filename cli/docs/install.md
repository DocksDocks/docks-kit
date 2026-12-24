# Installing docks-kit

Supported hosts are Linux x64, Linux arm64, macOS arm64, and Windows x64.

## 1. Global via Bun

```bash
bun add -g --no-cache docks-kit@latest
docks-kit sync --dry-run
docks-kit sync
# or one-shot, no install:
bunx docks-kit toolchain check
```

`--no-cache` makes Bun fetch fresh package metadata. Without it, a cache from before a release can resolve `docks-kit@latest` to an older version.

`docks-kit sync` requires `omp` and `git` to link `docks-kit-omp` into omp. Without `omp`, sync skips the plugin pass. Without `git`, sync writes the plugin files but skips plugin changes in omp.

Bun compiles the installed bundle on first use. That first command takes longer, and later commands reuse the compiled binary in the package directory. A different Bun build or bundle triggers a fresh compile. No install script or extra download is required. Keep Bun on `PATH`.

- Set `DOCKS_KIT_NATIVE=0` to run the JavaScript bundle instead.
- Set `DOCKS_KIT_NATIVE=trace` to print `docks-kit: compiled` or `docks-kit: javascript` on standard error.
- Updates and `--wizard` always run JavaScript so the package manager can replace the installation.
- The launcher runs JavaScript when `BUN_INSPECT`, `BUN_OPTIONS`, or `NODE_OPTIONS` has a nonempty value, or when runtime preloads are active.
- If compilation fails or the cache is unusable, the launcher runs JavaScript. If the cache is damaged, reinstall the package. The launcher never retries a command that already started.

The npm package includes the launcher, `cli/dist/docks-kit.js`, `README.md`, `LICENSE`, and `THIRD_PARTY_NOTICES.md`. It installs no dependencies. The bundle embeds `SoT/` at build time instead of shipping that directory tree. Its closing `//# debugId=` line matches the source map (`docks-kit.js.map`) on GitHub Releases.

## 2. Plugin only (omp)

Use this route to add the docks-kit skills, review agents, rules, and extensions to omp while keeping your own omp configuration:

```bash
omp plugin install docks-kit-omp
bun add -g --no-cache docks-kit@latest
```

`docks-kit-omp` is the kit plugin published as an npm package. The second command installs the CLI that the plugin's plan, scratch, and tidy commands call. Do not run `docks-kit sync` on this route, because sync deploys the kit `AGENTS.md`, `config.yml`, `models.yml`, and `mcp.json` into the omp agent folder.

You keep your own models, providers, and settings. Because you do not receive the kit's model roles, `code-reviewer`, `plan-reviewer`, and `review-verifier` run on your default task model. To give them separate models, add these keys to `~/.omp/agent/config.yml`:

```yaml
modelRoles:
  code_reviewer: <provider>/<model>
  plan_reviewer: <provider>/<model>
  review_verifier: <provider>/<model>
task:
  agentModelOverrides:
    code-reviewer: "@code_reviewer"
    plan-reviewer: "@plan_reviewer"
    review-verifier: "@review_verifier"
```

At session start, the plugin compares its version with the `docks-kit` CLI on `PATH`. When they differ or the CLI is missing, it tells the agent the command that fixes it.

To switch to the full kit later, run `docks-kit sync`. Sync removes the npm install of `docks-kit-omp` and links the local kit plugin folder in its place.

To update a plugin-only setup, run `omp plugin upgrade docks-kit-omp` and `docks-kit update --no-sync`.

## 3. curl installer (POSIX)

Use this route on Linux or macOS when Bun is not installed yet:

```bash
tmp="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.sh -o "$tmp" && bash "$tmp"; rc=$?; rm -f "$tmp"; (exit "$rc")
```

Download the script, then run it. Never use `curl | bash`, because a truncated stream runs a partial script. The installer installs Bun when missing, runs `bun add -g --no-cache docks-kit@latest`, and links the CLI and Bun into `~/.local/bin`. Windows uses the PowerShell installer below.

## 4. PowerShell installer (Windows)

Use this route on Windows when Bun is not installed yet:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.ps1 -OutFile "$env:TEMP\docks-kit-install.ps1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\docks-kit-install.ps1"
Remove-Item "$env:TEMP\docks-kit-install.ps1"
```

Download the script before you run it. Never stream it into PowerShell. The installer installs Bun when missing, runs `bun add -g --no-cache docks-kit@latest`, and verifies `docks-kit --version` from Bun's global bin directory (`%USERPROFILE%\.bun\bin` by default). The CLI stays in that directory because Bun's `docks-kit.exe` shim requires the `docks-kit.bunx` file next to it. When that directory is not on `PATH`, the installer prints the command to add it. When another `docks-kit` executable earlier on `PATH` shadows the shim, the installer names that file, prints the command to remove it, and exits 1.

## 5. Repo checkout

Use this route to develop docks-kit or edit `SoT/` directly:

```bash
git clone https://github.com/DocksDocks/docks-kit.git ~/projects/docks-kit
cd ~/projects/docks-kit
./docks-kit sync --dry-run
./docks-kit sync
```

POSIX hosts use `./docks-kit`. Windows uses `.\docks-kit.ps1`. Each launcher runs the checkout source with Bun and installs Bun and `node_modules` when missing.

## Keeping the kit up to date

```bash
docks-kit update            # update, then run a full sync (full kit only)
docks-kit update --no-sync  # update only
```

`docks-kit update` resolves the kit home in this order:

1. `DOCKS_KIT_HOME`, when set. It must point to a directory whose `package.json` has the name `docks-kit`. An invalid value fails.
2. The nearest kit root at or above the CLI's module directory.
3. The nearest kit root at or above the current working directory.
4. The directory that holds the executable.

Because of this order, a global `docks-kit` updates the global package even when you run it inside a checkout. Set `DOCKS_KIT_HOME` to update a specific checkout instead.

A kit home with `.git` is a checkout. Updating it requires a clean worktree and an upstream branch, fetches the upstream branch and fast-forwards with `git merge --ff-only`, and runs `bun install --frozen-lockfile` when the fast-forward changed `bun.lock` or `package.json`. A kit home under `node_modules` is a global package. Updating it runs `bun add -g --no-cache docks-kit@latest` or `npm install -g --prefer-online docks-kit@latest`.

The update chains a sync only for the active omp target recorded by a full sync. Another profile under the same home does not count. The chained sync runs even when the kit is already current to repair drift. Without a recorded target, the update changes only the CLI and prints both next commands: `omp plugin upgrade docks-kit-omp` for the plugin and `docks-kit sync` for the full kit. Existing full-sync users must run `docks-kit sync` once for each target they want updates to keep syncing, because the old shared plugin folder does not record which targets opted in. A dry run does not record a target.

When upgrading **from 0.35.0** with mixed profiles under one home, run `docks-kit update --no-sync`. The old installed CLI still decides whether to chain sync on that first update.

Every `docks-kit sync` except `--dry-run` also warns when a checkout is behind its upstream and, from a checkout, when the `docks-kit` on `PATH` is older than the checkout.

## Prerequisites

- Bun is required for every install. Both the checkout launchers and the npm package run on Bun.
- `docks-kit sync` requires `omp` and `git` to link `docks-kit-omp` into omp. Without `omp`, sync skips the plugin pass. Without `git`, sync skips plugin changes.
- npm is required only for an npm-installed kit.
- `jq` is optional doctor tooling. Unit tests require it on Linux and macOS.
- `curl` is needed only when Bun is missing, to download the Bun installer in the POSIX launcher, `install.sh`, `sync`, and `docks-kit toolchain ensure bun`. `docks-kit.ps1` and `install.ps1` use `Invoke-WebRequest`.
- Run `docks-kit toolchain check` to inspect the state of this machine.
