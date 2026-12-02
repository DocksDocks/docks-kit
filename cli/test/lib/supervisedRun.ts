/**
 * The records of a fixture root of the spawned signal cases. Each supervised
 * launch has a folder below `<root>/launches/`, which the test creates before
 * it starts `signalSupervisor.ts`; the supervisor records its pid and the pid
 * of the CLI, and writes `shutdown-confirmed` once the CLI has ended and no
 * stub holds a ticket.
 *
 * Stubs hold tickets in `<root>/active/` (`goldenResources.ts makeStubDir`,
 * `GOLDEN_STUB_TICKETS`): each invocation first creates its ticket
 * `<id>` exclusively, and exits at once without its body when it cannot; it
 * removes the ticket as its last act, on every exit path. The teardown closes
 * the registration with a non-recursive `rmdir` of `active/`: it succeeds only
 * while the folder is empty, and no entry can be created in it afterwards,
 * also through a path that was resolved before. A root goes only when every
 * launch is confirmed and that `rmdir` succeeded; no sweep removes it.
 *
 * Only `node:` imports, so the supervisor can load this module alone.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The folder of a fixture root that holds one record folder per supervised launch. */
export const LAUNCHES_DIR = "launches";
/** Written by the supervisor once the CLI has ended and no stub holds a ticket. */
export const SHUTDOWN_CONFIRMED = "shutdown-confirmed";
/** The pid of the supervisor of the launch. */
export const SUPERVISOR_PID = "supervisor.pid";
/** The pid of the CLI of the launch. */
export const CLI_PID = "cli.pid";
/** The file that the CLI preload reads: `SIGTERM` or `SIGINT` asks the CLI to signal itself. */
export const SIGNAL_REQUEST = "signal-request";
/** The ticket folder of a root: one entry per running stub. */
export const TICKETS_DIR = "active";

/** True when no stub of `root` holds a ticket: the ticket folder is empty, or closed. */
export function ticketsReleased(root: string): boolean {
  const tickets = join(root, TICKETS_DIR);
  return !existsSync(tickets) || readdirSync(tickets).length === 0;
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
