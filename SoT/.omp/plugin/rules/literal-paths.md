---
description: Write literal absolute paths and leave HOME unchanged
condition:
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<=(?:[\s=:"''(`]|\\[nt]))~/|\$HOME(?=\W)|\$\{HOME[}:]|(?<=(?:[\s;&|("''`]|\\[nt]))HOME=)'
scope: "tool:bash, tool:eval"
repeatMode: always
---
Write literal absolute paths in each command.

- Do not use `~` or `$HOME` in a command.
- Do not set or export `HOME`.
