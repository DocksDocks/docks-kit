# Installing docks-kit

Supported hosts are Linux x64/arm64, macOS arm64, and Windows x64.

## 1. Repo checkout

```
git clone https://github.com/DocksDocks/docks-kit.git ~/projects/docks-kit
cd ~/projects/docks-kit
./docks-kit sync
```

POSIX hosts use `./docks-kit`. Windows uses `.\docks-kit.ps1`. Each
launcher runs the checkout source with Bun and installs Bun and
`node_modules` when they are missing.

## 2. Global via Bun

```
bun add -g --no-cache docks-kit@latest
docks-kit sync
# or one-shot, no install:
bunx docks-kit toolchain check
```

`--no-cache` makes Bun fetch the package data again. Without it, a Bun cache
from before a release can resolve `docks-kit@latest` to the older release.

Bun compiles the installed bundle on first use. The first command takes
longer. Later commands reuse the compiled program in the package directory.
A different Bun build or bundle needs a new program. No install script or
extra download is necessary. Keep Bun on `PATH`.

- To run the JavaScript bundle instead, set `DOCKS_KIT_NATIVE=0`.
- To see which path ran, set `DOCKS_KIT_NATIVE=trace`. The command prints
  `docks-kit: compiled` or `docks-kit: javascript` on standard error.
- Updates and `--wizard` use JavaScript so the package manager can replace
  the installation.
- The launcher uses JavaScript if `BUN_INSPECT`, `BUN_OPTIONS` or `NODE_OPTIONS`
  has a nonempty value. Runtime preloads also select JavaScript.
- If compilation fails or the cache is unusable, the launcher runs JavaScript.
  If the cache is damaged, reinstall the package. The launcher never retries
  a command that started.

The package includes the launcher, `cli/dist/docks-kit.js`, `README.md`,
the license and `THIRD_PARTY_NOTICES.md`. It installs no dependencies.
The bundle embeds `SoT/` instead of shipping that tree. Its `//# debugId=`
line identifies the source map (`docks-kit.js.map`) on GitHub Releases.

## 3. curl installer (POSIX)

```
tmp="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.sh -o "$tmp" && bash "$tmp"; rc=$?; rm -f "$tmp"; (exit "$rc")
```

Download the script, then run it. Never use `curl | bash`: a truncated stream
runs a partial script. The installer installs Bun when it is missing, runs
`bun add -g --no-cache docks-kit@latest`, and links the CLI and Bun into
`~/.local/bin`. Windows uses the PowerShell installer below.

## 4. PowerShell installer (Windows)

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.ps1 -OutFile "$env:TEMP\docks-kit-install.ps1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\docks-kit-install.ps1"
Remove-Item "$env:TEMP\docks-kit-install.ps1"
```

Download the script before you run it. Never stream it into PowerShell. The
installer installs Bun when it is missing, runs
`bun add -g --no-cache docks-kit@latest`, and runs `docks-kit --version` from
the global bin directory of Bun (`%USERPROFILE%\.bun\bin` by default). The CLI
stays in that directory, because the `docks-kit.exe` shim of Bun needs the
`docks-kit.bunx` file next to it. When the directory is not on `PATH`, the
installer prints the command that adds it. When another `docks-kit`
executable earlier on `PATH` hides the shim, the installer names that file,
prints the command that removes it, and exits 1.

## 5. Plugin only (omp)

Use this route to add the docks-kit skills, review agents, rules, and
extensions to omp and keep your own omp configuration:

```
omp plugin install docks-kit-omp
bun add -g --no-cache docks-kit@latest
```

`docks-kit-omp` is the kit plugin as an npm package. The second command
installs the CLI that the plan, scratch, and tidy commands of the plugin
call. Do not run `docks-kit sync` for this route: sync deploys the kit
`AGENTS.md`, `config.yml`, `models.yml`, and `mcp.json` to the omp agent
folder.

You keep your models, providers, and settings. You do not get the model roles
of the kit, so the `code-reviewer` and `plan-reviewer` agents run on your
default task model. To give them their own model, add these keys to
`~/.omp/agent/config.yml`:

```yaml
modelRoles:
  code_reviewer: <provider>/<model>
  plan_reviewer: <provider>/<model>
task:
  agentModelOverrides:
    code-reviewer: "@code_reviewer"
    plan-reviewer: "@plan_reviewer"
```

At the start of a session, the plugin compares its version with the
`docks-kit` CLI on `PATH`. When they differ, or when the CLI is missing, it
tells the agent the command that fixes it.

To change to the full kit, run `docks-kit sync`. Sync removes the npm install
of `docks-kit-omp` and links the kit plugin folder in its place.

## Keeping the kit up to date

```
docks-kit update            # update, then a full sync (full kit only)
docks-kit update --no-sync  # update only
```

`docks-kit update` resolves the kit home in this order:

1. `DOCKS_KIT_HOME`, when set. It must name a directory whose `package.json`
   has the name `docks-kit`. An invalid value is an error.
2. The nearest kit root at or above the module directory of the CLI.
3. The nearest kit root at or above the current working directory.
4. The directory that holds the executable.

So a global `docks-kit` updates the global package, also when you run it from
inside a checkout. Set `DOCKS_KIT_HOME` to update a specific checkout.

A kit home with `.git` is a checkout. Its update needs a clean worktree and an
upstream, runs `git pull --ff-only`, and runs
`bun install --frozen-lockfile` when the pull changed `bun.lock` or
`package.json`. A kit home under `node_modules` is a global package. Its
update runs `bun add -g --no-cache docks-kit@latest` or
`npm install -g --prefer-online docks-kit@latest`.

The update chains a sync only for the active omp target recorded by a full
sync. Another profile under the same home does not count. The chained sync
runs even when the kit is already current, to repair drift. Without a record,
the update changes only the CLI and prints both next commands:
`omp plugin upgrade docks-kit-omp` for the plugin and `docks-kit sync` for
the full kit. Existing full-sync users must run `docks-kit sync` once for each
target they want to keep syncing on update; the old shared plugin folder does
not show which targets opted in. A dry run does not record a target.

When upgrading **from 0.35.0** with mixed profiles under one home, use
`docks-kit update --no-sync`. The installed old CLI still decides whether to
chain sync on that first update.

Every `docks-kit sync` except `--dry-run` also warns when the checkout is
behind its upstream, and, from a checkout, when the `docks-kit` on `PATH` is
older than the checkout.

## Prerequisites

- Bun for every install: the checkout launchers and the npm package both run
  on Bun.
- npm for an npm-installed kit.
- jq is optional doctor tooling. The unit tests need it on Linux and macOS.
- curl, only to download the Bun installer when Bun is missing: in the POSIX
  launcher, in `install.sh`, and in the Bun install of sync and
  `docks-kit toolchain ensure bun`. `docks-kit.ps1` and `install.ps1` use
  Invoke-WebRequest.
- `docks-kit toolchain check` shows the state of this machine.
