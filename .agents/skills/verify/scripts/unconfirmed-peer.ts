import { mock, spyOn } from "bun:test";
import * as shutdown from "./smokePeerShutdown.ts";
import { ScriptedSession } from "./smokeTalkTurns.ts";

const realShutdown = shutdown.peerShutdown;
let afterClose = false;
const registration = mock.module(import.meta.resolve("./smokePeerShutdown.ts"), () => ({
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
}));
if (registration !== undefined) await registration;

const call = spyOn(ScriptedSession.prototype, "call");
const realCall = call.getMockImplementation();
if (realCall === undefined) throw new Error("the control requires the real scripted session call");
call.mockImplementation(function (this: ScriptedSession, name, args) {
  if (afterClose && args["action"] === "send") console.error("fixture: attempted post-close send");
  return realCall.call(this, name, args);
});
