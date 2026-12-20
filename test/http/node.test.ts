import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { drainedOrClosed, listen } from "../../src/http/node.js";
import { silentLogger } from "../../src/logger.js";

let server: Server | undefined;
afterEach(async () => {
  const current = server;
  server = undefined;
  if (current === undefined) return;
  current.closeAllConnections();
  await new Promise<void>((resolve) => {
    current.close(() => {
      resolve();
    });
  });
});

const base = () => `http://127.0.0.1:${String((server?.address() as AddressInfo).port)}`;

describe("listen", () => {
  it("passes method, path, headers and streamed body through, and streams the response", async () => {
    server = await listen(
      async (request) => {
        const body = await request.text();
        return new Response(
          JSON.stringify({
            method: request.method,
            path: new URL(request.url).pathname,
            host: request.headers.get("host"),
            multi: request.headers.get("x-multi"),
            body,
          }),
          { status: 201, headers: { "x-test": "yes" } },
        );
      },
      { host: "127.0.0.1", port: 0, logger: silentLogger },
    );
    const res = await fetch(`${base()}/mcp?x=1`, {
      method: "POST",
      body: "hello",
      headers: { "x-multi": "a" },
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-test")).toBe("yes");
    expect(await res.json()).toMatchObject({
      method: "POST",
      path: "/mcp",
      body: "hello",
      multi: "a",
    });
  });

  it("streams a large response (respecting backpressure)", async () => {
    const size = 16 * 1024 * 1024;
    server = await listen(
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(c) {
                for (let i = 0; i < 16; i += 1) c.enqueue(new Uint8Array(size / 16).fill(0x61));
                c.close();
              },
            }),
          ),
        ),
      { host: "127.0.0.1", port: 0, logger: silentLogger },
    );
    const body = await (await fetch(`${base()}/big`)).arrayBuffer();
    expect(body.byteLength).toBe(size);
  });

  it("stops and releases the body when a stalled client disconnects", async () => {
    let cancelled!: () => void;
    const released = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    let received!: () => void;
    const arrived = new Promise<void>((resolve) => {
      received = resolve;
    });
    server = await listen(
      () => {
        received();
        return Promise.resolve(
          new Response(
            new ReadableStream({
              // An endless body: only a cancel ends it.
              pull(c) {
                c.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
              },
              cancel() {
                cancelled();
              },
            }),
          ),
        );
      },
      { host: "127.0.0.1", port: 0, logger: silentLogger },
    );
    // A raw client that sends a request, never reads, then goes away. It goes only once the handler
    // has its request: a real timer instead could run out on a busy machine before the request was
    // even sent, and then no response would start and nothing would be released.
    const { port } = server.address() as AddressInfo;
    const socket = connect(port, "127.0.0.1");
    socket.pause();
    socket.write("GET /stall HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    await arrived;
    socket.destroy();
    await released; // would hang (test timeout) if the body were never cancelled
  });

  it("cancels the body when the client goes while the producer is waiting", async () => {
    let cancelled!: () => void;
    const released = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    server = await listen(
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new Uint8Array([0x61])); // then never another chunk
              },
              cancel() {
                cancelled();
              },
            }),
          ),
        ),
      { host: "127.0.0.1", port: 0, logger: silentLogger },
    );
    const controller = new AbortController();
    const response = await fetch(`${base()}/idle`, { signal: controller.signal });
    expect(response.status).toBe(200);
    controller.abort();
    await released;
  });

  it("stops waiting for drain when the response closes first", async () => {
    const res = new EventEmitter() as unknown as Parameters<typeof drainedOrClosed>[0];
    const waiting = drainedOrClosed(res);
    res.emit("close");
    expect(await waiting).toBe(false); // would hang (test timeout) if it waited for "drain" for ever
    expect(res.listenerCount("drain") + res.listenerCount("close")).toBe(0);
  });

  it("does not wait for drain on a response that is already closed", async () => {
    const closed = { destroyed: true } as unknown as Parameters<typeof drainedOrClosed>[0];
    expect(await drainedOrClosed(closed)).toBe(false);
  });

  it("handles GET with no body and empty responses", async () => {
    server = await listen(() => Promise.resolve(new Response(null, { status: 204 })), {
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    expect((await fetch(`${base()}/healthz`)).status).toBe(204);
  });

  it("returns 500 when the handler fails, and logs it", async () => {
    const lines: string[] = [];
    const logger = {
      ...silentLogger,
      error: (m: string) => {
        lines.push(m);
      },
    };
    server = await listen(() => Promise.reject(new Error("boom")), {
      host: "127.0.0.1",
      port: 0,
      logger,
    });
    expect((await fetch(`${base()}/`)).status).toBe(500);
    expect(lines).toContain("http response failed");
  });

  it("ends the response if the body fails part-way (headers already sent)", async () => {
    const lines: string[] = [];
    const logger = {
      ...silentLogger,
      error: (m: string) => {
        lines.push(m);
      },
    };
    server = await listen(
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode("partial"));
                c.error(new Error("broken"));
              },
            }),
            { status: 200 },
          ),
        ),
      { host: "127.0.0.1", port: 0, logger },
    );
    const res = await fetch(`${base()}/`);
    expect(res.status).toBe(200);
    await res.text().catch(() => "");
    expect(lines).toContain("http response failed");
  });

  it("aborts the request signal when the client disconnects", async () => {
    // The client goes only once the handler has its request. A short real timer instead could run
    // out before the request arrived on a busy machine, and the handler would then see no disconnect.
    let aborted: Promise<boolean> = Promise.resolve(false);
    let received!: () => void;
    const arrived = new Promise<void>((resolve) => {
      received = resolve;
    });
    server = await listen(
      (request) => {
        aborted = new Promise((resolve) => {
          request.signal.addEventListener("abort", () => {
            resolve(true);
          });
        });
        received();
        return new Promise(() => undefined); // never answers
      },
      { host: "127.0.0.1", port: 0, logger: silentLogger },
    );
    const controller = new AbortController();
    const pending = fetch(`${base()}/slow`, { signal: controller.signal }).catch(() => undefined);
    await arrived;
    controller.abort();
    await pending;
    expect(await aborted).toBe(true);
  });

  it("survives malformed request lines and unsupported methods (no crash)", async () => {
    server = await listen(() => Promise.resolve(new Response("ok")), {
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const port = (server.address() as AddressInfo).port;
    const raw = (line: string) =>
      new Promise<string>((resolve) => {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(`${line}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
        });
        let data = "";
        socket.on("data", (d: Buffer) => (data += d.toString()));
        socket.on("close", () => {
          resolve(data.split("\r\n")[0] ?? "");
        });
        socket.on("error", () => {
          resolve("error");
        });
      });
    expect(await raw("TRACE / HTTP/1.1")).toContain("405");
    for (const line of [
      "GET http:// HTTP/1.1",
      "GET http://[/ HTTP/1.1",
      "GET http://a:99999/ HTTP/1.1",
      "GET http://%zz/ HTTP/1.1",
    ]) {
      const status = await raw(line);
      expect(status === "error" || /HTTP\/1\.1 (400|200)/u.test(status)).toBe(true);
    }
    // Still alive afterwards.
    expect((await fetch(`${base()}/`)).status).toBe(200);
  });

  it("refuses a request at the header limit, so padding cannot hide a proxy's headers", async () => {
    let seen: string | null | undefined;
    server = await listen(
      (request) => {
        seen = request.headers.get("x-forwarded-for");
        return Promise.resolve(new Response("ok"));
      },
      { host: "127.0.0.1", port: 0, logger: silentLogger },
    );
    const port = (server.address() as AddressInfo).port;
    const send = (padding: number) =>
      new Promise<string>((resolve) => {
        const socket = connect(port, "127.0.0.1", () => {
          const pad = Array.from({ length: padding }, (_, i) => `X-Pad-${String(i)}: 1\r\n`).join(
            "",
          );
          socket.write(
            `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${pad}X-Forwarded-For: 203.0.113.9\r\n\r\n`,
          );
        });
        let data = "";
        socket.on("data", (d: Buffer) => (data += d.toString()));
        // A reset fails the assertion below rather than crashing the test run.
        socket.on("error", () => {
          resolve("");
        });
        socket.on("close", () => {
          resolve(data.split("\r\n")[0] ?? "");
        });
      });
    // 2 + 120 + 1 headers: Node keeps the first 100, so the forwarding header would be lost.
    expect(await send(120)).toContain("431");
    // Exactly at the limit (2 + 97 + 1 = 100) is refused too: it looks the same as a cut request.
    expect(await send(97)).toContain("431");
    expect(seen).toBeUndefined();
    // 2 + 96 + 1 = 99 headers: below the limit, served, with the forwarding header intact.
    expect(await send(96)).toContain("200");
    expect(seen).toBe("203.0.113.9");
  });

  it("refuses at the header limit in its own handler, whatever Node itself does", async () => {
    let called = false;
    server = await listen(
      () => {
        called = true;
        return Promise.resolve(new Response("ok"));
      },
      { host: "127.0.0.1", port: 0, logger: silentLogger },
    );
    // A request as Node delivers it after cutting the header list at the limit.
    const written: { status?: number; headers?: Record<string, string>; body?: string } = {};
    const res = {
      writeHead: (status: number, headers: Record<string, string>) => {
        written.status = status;
        written.headers = headers;
      },
      end: (body: string) => {
        written.body = body;
      },
    };
    server.emit("request", { method: "GET", rawHeaders: Array<string>(200).fill("x") }, res);
    expect(written).toEqual({
      status: 431,
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: '{"error":"too_many_headers"}',
    });
    expect(called).toBe(false);
  });

  it("rejects when the port is unavailable", async () => {
    server = await listen(() => Promise.resolve(new Response("x")), {
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const port = (server.address() as AddressInfo).port;
    await expect(
      listen(() => Promise.resolve(new Response("x")), {
        host: "127.0.0.1",
        port,
        logger: silentLogger,
      }),
    ).rejects.toThrow();
  });
});
