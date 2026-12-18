// A key set (JWKS) server on loopback, for tests that fetch signing keys over real HTTP.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface KeyServer {
  /** The key set address. */
  readonly url: URL;
  /** How many requests have arrived. */
  readonly hits: () => number;
  readonly close: () => Promise<void>;
}

/** Sends `body` as JSON with status 200, as a working key set address does. */
export const publish =
  (body: unknown) =>
  (res: ServerResponse): void => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  };

/** Listens on 127.0.0.1 (any free port) and answers every request with `respond`. */
export async function keyServer(respond: (res: ServerResponse) => void): Promise<KeyServer> {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    respond(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: new URL(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/jwks`),
    hits: () => hits,
    close: () => {
      // fetch keeps connections open for reuse; drop them so close() can finish.
      server.closeAllConnections();
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
