/**
 * The records of a fixture root of the spawned signal cases. Each supervised
 * launch has a folder below `<root>/launches/`, which the test creates before
 * it starts `signalSupervisor.ts`; the supervisor records its pid, the CLI
 * records its own pid (`publishPidRecord`) before its entry runs, and the
 * supervisor writes `shutdown-confirmed` once the CLI has ended, no stub
 * holds a ticket, and each stub that took one recorded its exit.
 *
 * Stubs generated for the root (`goldenResources.ts makeStubDir`,
 * `opts.supervised`) hold tickets in `<root>/active/`. At startup, in this
 * order, each invocation creates its ticket `<id>` exclusively (it exits
 * nonzero without its body when it cannot), arms its exit action, writes its
 * pid into the ticket, and writes `<root>/stub-records/<id>.started`. On
 * every exit path, its exit action renames the ticket to
 * `<root>/stub-records/<id>.stub-exited`: one step releases the ticket and
 * publishes the exit record; a failed rename leaves the ticket in place. The
 * teardown closes the registration with a non-recursive `rmdir` of
 * `active/`: it succeeds only while the folder is empty, and no entry can be
 * created in it afterwards, also through a path that was resolved before. A
 * root goes only when every launch is confirmed and that `rmdir` succeeded;
 * no sweep removes it.
 *
 * Only `node:` imports, so the supervisor and the CLI preload can load this
 * module alone.
 */
import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The folder of a fixture root that holds one record folder per supervised launch. */
export const LAUNCHES_DIR = "launches";
/** Written by the supervisor once the CLI and every stub have ended. */
export const SHUTDOWN_CONFIRMED = "shutdown-confirmed";
/** The pid of the supervisor of the launch. */
export const SUPERVISOR_PID = "supervisor.pid";
/** The pid of the CLI of the launch, which the CLI publishes before its entry runs. */
export const CLI_PID = "cli.pid";
/** The environment key that names the pid record of a CLI (`publishPidRecord`). */
export const PID_RECORD_ENV = "SIGNAL_PID_RECORD";
/** The exit code of a CLI whose preload or test entry cannot publish its pid record. */
export const PID_RECORD_FAILED_EXIT = 86;
/** The file that the CLI preload reads: `SIGTERM` or `SIGINT` asks the CLI to signal itself. */
export const SIGNAL_REQUEST = "signal-request";
/** The ticket folder of a root: one entry per running stub. */
export const TICKETS_DIR = "active";
/** The folder of the start and exit records of the stubs of a root, named by invocation id. */
export const STUB_RECORDS_DIR = "stub-records";
export const STUB_STARTED_SUFFIX = ".started";
export const STUB_EXITED_SUFFIX = ".stub-exited";

/** The ticket and record folders that the stubs of `root` use. */
export function supervisedStubFolders(root: string): {
  readonly tickets: string;
  readonly records: string;
} {
  return { tickets: join(root, TICKETS_DIR), records: join(root, STUB_RECORDS_DIR) };
}

/**
 * True when every stub of `root` has ended: no ticket is left (the ticket
 * folder is empty, or closed), and each stub that recorded its start has its
 * exit record, which is its renamed ticket. A missing record folder counts as
 * not ended.
 */
export function stubsEnded(root: string): boolean {
  const { tickets, records } = supervisedStubFolders(root);
  if (existsSync(tickets) && readdirSync(tickets).length > 0) return false;
  if (!existsSync(records)) return false;
  const names = new Set(readdirSync(records));
  for (const name of names) {
    if (!name.endsWith(STUB_STARTED_SUFFIX)) continue;
    const id = name.slice(0, -STUB_STARTED_SUFFIX.length);
    if (!names.has(`${id}${STUB_EXITED_SUFFIX}`)) return false;
  }
  return true;
}

/** The launch folders of the fixture root `root`. */
export function launches(root: string): Array<string> {
  const folder = join(root, LAUNCHES_DIR);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).map((name) => join(folder, name));
}

/**
 * True when `launch` recorded its supervisor and its CLI and confirmed its
 * shutdown. A launch that lacks one of these counts as unconfirmed.
 */
export function launchConfirmed(launch: string): boolean {
  return [SUPERVISOR_PID, CLI_PID, SHUTDOWN_CONFIRMED].every((record) =>
    existsSync(join(launch, record)),
  );
}

/**
 * Publish the pid of this process at `record`, whole, by rename: a reader sees
 * the whole record or none. It throws when either step fails.
 */
export function publishPidRecord(record: string): void {
  writeFileSync(`${record}.pending`, String(process.pid));
  renameSync(`${record}.pending`, record);
}

/**
 * Publish the pid record that `PID_RECORD_ENV` names, when it names one. When
 * that fails, write the error to stderr and exit with
 * `PID_RECORD_FAILED_EXIT` at once, so the caller's entry never runs.
 */
export function publishPidRecordOrExit(label: string): void {
  const record = process.env[PID_RECORD_ENV] ?? "";
  if (record === "") return;
  try {
    publishPidRecord(record);
  } catch (error) {
    process.stderr.write(`${label}: cannot publish ${record}: ${String(error)}\n`);
    process.exit(PID_RECORD_FAILED_EXIT);
  }
}
