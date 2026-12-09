# Platform support

| Platform | Architecture |
|----------|--------------|
| Linux | x64 |
| Linux | arm64 |
| macOS | arm64 |
| Windows | x64 |

POSIX hosts use the `docks-kit` launcher. Windows uses `docks-kit.ps1`.
Other hosts fail before a launcher runs the Bun source.

The POSIX launcher and `install.sh` read the architecture with `uname -m`. On
an Apple silicon Mac, a shell under Rosetta reports `x86_64` and gets the
unsupported-host message. Run docks-kit from a native arm64 shell.

`DOCKS_KIT_ENGINE=bash` names a removed engine: `sync` and `toolchain` exit 2.
Other commands ignore the variable.
