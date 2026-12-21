#!/usr/bin/env bun
import { KIT_VERSION } from "./kitVersion";

if (process.env.DOCKS_KIT_NATIVE === "trace") {
  process.stderr.write(`docks-kit: ${Bun.isStandaloneExecutable ? "compiled" : "javascript"}\n`);
}

const { argv } = process;
const skipStandaloneSeparator = Bun.isStandaloneExecutable && argv[2] === "--";
const argsStart = skipStandaloneSeparator ? 3 : 2;
const first = argv[argsStart];

if (argv.length === argsStart + 1 && (first === "--version" || first === "-v")) {
  process.stdout.write(`${KIT_VERSION}\n`);
} else {
  const { runCli } = await import("./cliMain");
  runCli(argv.slice(argsStart));
}
