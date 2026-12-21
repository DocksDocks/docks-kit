#!/usr/bin/env bun
import { KIT_VERSION } from "./kitVersion";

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
