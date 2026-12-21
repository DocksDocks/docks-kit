import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { fetchJson, runChild } from "../../../.agents/skills/verify/scripts/deadlines.ts";

const servers: Array<Server> = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe("verify script deadlines", () => {
  it("stops a child that runs past its deadline", () => {
    expect(() =>
      runChild(
        process.execPath,
        ["-e", "for (;;) {}"],
        process.cwd(),
        { PATH: process.env["PATH"] },
        200,
      ),
    ).toThrow(`${process.execPath} -e for (;;) {} did not end within 0.2 s`);
  });

  it("stops a response whose body stalls past its deadline", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"attestations":');
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a TCP address");
    }
    const url = `http://127.0.0.1:${address.port}/`;
    await expect(fetchJson(url, 200)).rejects.toThrow(`${url} did not answer within 0.2 s`);
  });
});
