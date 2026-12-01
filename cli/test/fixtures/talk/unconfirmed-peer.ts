/** Bun preload for the V6 failure control. Never pass it to either omp child. */
import { mock, spyOn } from "bun:test";
import * as shutdown from "../../../../.agents/skills/verify/scripts/smokePeerShutdown.ts";
import { ScriptedSession } from "../../../../.agents/skills/verify/scripts/smokeTalkTurns.ts";

const realShutdown = shutdown.peerShutdown;
let afterClose = false;
mock.module(
  import.meta.resolve("../../../../.agents/skills/verify/scripts/smokePeerShutdown.ts"),
  () => ({
    ...shutdown,
    peerShutdown(...args: Parameters<typeof realShutdown>): shutdown.PeerShutdown {
      const peer = realShutdown(...args);
      return {
        ...peer,
        async close() {
          const result = await peer.close();
          if (result.kind !== "exited" || result.code !== 0)
            throw new Error("the control requires a clean real peer exit");
          afterClose = true;
          return {
            kind: "unconfirmed",
            reason: "fixture: peer exit was not confirmed after SIGKILL",
            stderr: `${result.stderr}\nfixture shutdown diagnostic`,
          };
        },
      };
    },
  }),
);

const realCall = ScriptedSession.prototype.call;
spyOn(ScriptedSession.prototype, "call").mockImplementation(function (
  this: ScriptedSession,
  name,
  args,
) {
  if (afterClose && args["action"] === "send") console.error("fixture: attempted post-close send");
  return realCall.call(this, name, args);
});
