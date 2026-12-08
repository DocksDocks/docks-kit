# Installing docks-kit

Supported hosts are Linux x64/arm64, macOS arm64, and Windows x64.
Hosts outside this matrix fail before a launcher runs the Bun source.

## 1. Repo checkout (development / current users)

```
git clone https://github.com/DocksDocks/docks-kit.git ~/projects/docks-kit
cd ~/projects/docks-kit
./docks-kit sync
```

POSIX hosts use `./docks-kit`. Windows uses `.\docks-kit.ps1`. Each
launcher runs the checkout source with Bun and auto-installs Bun plus
`node_modules` when needed. A launcher never runs a file in `cli/dist/`.

### Move a checkout of DocksDocks/public

The kit moved from DocksDocks/public to DocksDocks/docks-kit. To move a
checkout of DocksDocks/public, run these commands from the checkout's root:

```
git remote set-url origin https://github.com/DocksDocks/docks-kit.git
./docks-kit update        # Linux and macOS
.\docks-kit.ps1 update    # Windows
./docks-kit sync          # Linux and macOS
.\docks-kit.ps1 sync      # Windows
```

The update pulls from DocksDocks/docks-kit and chains a sync that deploys the
skills with their new report target. The explicit sync covers an older
checkout whose launcher still runs a binary from `cli/dist/`, because that
binary does not chain the sync. A global npm install needs nothing.

## 2. Global via Bun

```
bun add -g --no-cache docks-kit@latest
docks-kit sync
# or one-shot, no install:
bunx docks-kit toolchain check
```

`--no-cache` makes Bun fetch the package data again. Without it, a Bun cache
from before a release can resolve `docks-kit@latest` to the older release.

The npm package runs one minified JavaScript bundle of the CLI and its generated
in-memory payload (`cli/dist/docks-kit.js`) — releases are versioned config
snapshots without publishing the authoring `SoT/` tree. Identifiers stay
unminified, so a stack trace keeps its names; the source map is a GitHub
release asset (`docks-kit.js.map`), matched by the bundle's `//# debugId=` line.
Kit-home resolution remains available for checkout/package update behavior and
display paths, but sync reads do not depend on it.

### Bun 1.4.5 install output

An install of the package completes with no blocked postinstall. The graph
holds nine packages, and no package in it has an install script: `bun pm
untrusted` in the consumer folder (`bun pm -g untrusted` after a global
install) reports zero untrusted dependencies with scripts. Neither
`@parcel/watcher` nor `esbuild` is in the consumer graph.

The install prints no peer dependency warning. The root pins `effect`,
`@effect/platform-bun`, and `@effect/platform-node-shared` at one exact
version, which the root `package.json` records. `@effect/platform-bun` pins
`@effect/platform-node-shared` at exactly its own version, and both packages
accept `effect` at a caret over that version as a peer. So a fresh registry
resolution installs exactly one copy of each package. The root pin of
`@effect/platform-node-shared` lets the offline nested-copy guard catch a copy
that lags behind the pinned release.

## 3. curl installer (POSIX)

```
tmp="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.sh -o "$tmp" && bash "$tmp"; rc=$?; rm -f "$tmp"; (exit "$rc")
```

Download-then-run, never `curl | bash` — stream truncation has bitten this
kit before. The installer bootstraps Bun when absent, runs
`bun add -g --no-cache docks-kit@latest`, and links the CLI and Bun into `~/.local/bin`.
This installer serves the two POSIX platforms. Windows uses the PowerShell
installer below.

## 4. PowerShell installer (Windows)

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.ps1 -OutFile "$env:TEMP\docks-kit-install.ps1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\docks-kit-install.ps1"
Remove-Item "$env:TEMP\docks-kit-install.ps1"
```

Download the script before execution. Never stream it into PowerShell. The
installer bootstraps Bun when absent. It then runs
`bun add -g --no-cache docks-kit@latest` and runs `docks-kit --version` from Bun's global
bin directory (`%USERPROFILE%\.bun\bin` by default). The CLI stays in that
directory, because Bun's `docks-kit.exe` shim cannot run without the
`docks-kit.bunx` file next to it. When the directory is not on `PATH`, the
installer prints the command that adds it. The installer removes a copy of
`docks-kit.exe` that an earlier installer left in `%USERPROFILE%\.local\bin`
when the copy is identical to the current shim. When another `docks-kit`
executable earlier on `PATH` shadows Bun's shim, the installer names that file.
It also prints the command that removes the file and exits with status 1.

## Keeping the kit up to date

```
docks-kit update            # autodetect + update + full sync (refreshes plugins)
docks-kit update --no-sync  # update only
```

`docks-kit update` resolves the kit home in this order:

1. The explicit `DOCKS_KIT_HOME` value comes first when set. It must name a
   directory whose `package.json` has the name `docks-kit`. An invalid value
   causes an error instead of a fallback.
2. The CLI uses the nearest kit root at or above its own module directory.
3. Next, the CLI uses the nearest kit root at or above the current working
   directory, but only as a fallback.
4. Otherwise, the CLI uses the directory that holds the executable.

Source 2 identifies the installation that is running. A globally installed
`docks-kit` updates the global package even when you run it from inside a
docks-kit checkout. `DOCKS_KIT_HOME` lets you target a specific checkout on
purpose.

Autodetection: a kit home with `.git` is a checkout (requires a clean
worktree and an upstream; `git pull --ff-only`, then re-runs
`bun install --frozen-lockfile` when the pull changed `bun.lock` or
`package.json`); a kit home under `node_modules` is a global package
(`bun add -g --no-cache docks-kit@latest` / `npm install -g --prefer-online docks-kit@latest`,
so a package cache from before a release cannot keep the old version). The chained sync is a
plain flag-less `docks-kit sync`. It runs also when the kit is already
current, so it repairs drift of the deployed files and of the kit plugin link.
Pass `--no-sync` to skip it.
Every `docks-kit sync` except `--dry-run` also does a best-effort behind-upstream
check and nudges when the checkout is stale (silent offline / detached / no git).
From a checkout it also warns when the `docks-kit` on PATH is older than the
running checkout, whose skills it deploys.

## Recovering a broken global install

A global install made before the `@effect/platform-node-shared` pin can fail at
startup with `Cannot find module 'effect/ByteSize'` or another missing
`effect/...` module. Repair it with a remove followed by a fresh add:

```
bun rm -g docks-kit && bun add -g --no-cache docks-kit@latest
```

A plain reinstall over the broken tree is not enough. Bun keeps the previously
resolved copy nested under
`node_modules/@effect/platform-bun/node_modules/@effect/platform-node-shared`,
and that stale copy still loads.

If a plain reinstall was already attempted, the remove-then-add above no longer
clears that nested copy either. Force a full re-resolve of the global tree:

```
bun rm -g docks-kit && bun add -g --no-cache docks-kit@latest --force
```

`--force` without the remove does not repair it. Other global packages survive
both sequences.

An npm global install repairs itself with a plain upgrade, because npm rebuilds
the tree it owns:

```
npm install -g --prefer-online docks-kit@latest
```

The sequences were verified on Bun 1.4.2 and npm 11, each in a clean HOME,
before the cache flags were added. The flags only make Bun and npm fetch fresh
package data.

## Prerequisites

- Bun for every install: the checkout launchers and the npm package both run on Bun
- npm for an npm-installed kit
- jq is optional doctor tooling; the unit tests need it on Linux and macOS. Sync has no jq runtime dependency
- curl is needed only to download Bun's upstream installer when Bun is absent:
  by the POSIX `docks-kit` launcher, by the POSIX `install.sh`, and by sync's
  Bun bootstrap on every host
  (`docks-kit toolchain ensure bun` too). `docks-kit.ps1` and `install.ps1`
  download Bun's installer with Invoke-WebRequest. An already-present Bun needs
  no curl.
- See `docks-kit toolchain check` for the full picture on this machine
