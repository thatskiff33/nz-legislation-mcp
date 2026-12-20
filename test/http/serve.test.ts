import type { Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { serveHttp, type HttpIo } from "../../src/http/serve.js";
import { DUMMY_KEY } from "../dummy-key.js";
import { fakeFetch } from "../api/fake-fetch.js";
import { expectInvalidToken, NOT_VALID } from "./challenge.js";
import { keyServer, publish } from "./key-server.js";
import { testKeys } from "./keys.js";

const remote = {
  LEGISLATION_NZ_API_KEY: DUMMY_KEY,
  LEGISLATION_NZ_HTTP_HOST: "0.0.0.0",
  LEGISLATION_NZ_PUBLIC_URL: "https://mcp.example.com/mcp",
  LEGISLATION_NZ_OAUTH_ISSUER: "https://auth.example.com/",
  LEGISLATION_NZ_OAUTH_ALLOWED_SUBJECTS: "me",
};
const metadata =
  (extra: Record<string, unknown> = {}) =>
  () =>
    new Response(
      JSON.stringify({
        issuer: "https://auth.example.com/",
        authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        jwks_uri: "https://auth.example.com/jwks",
        ...extra,
      }),
      { status: 200 },
    );

/** A stand-in for a listening server: `port` is the one it reports as bound. */
function fakeServer(close: () => void, port = 8080): Server {
  return {
    close,
    address: () => ({ address: "127.0.0.1", family: "IPv4", port }),
  } as unknown as Server;
}

function io(
  env: Record<string, string>,
  fetchFn: typeof fetch = fakeFetch().fn,
  listenImpl?: HttpIo["listen"],
) {
  const stderr: string[] = [];
  const handlers = new Map<string, () => void>();
  const rejections: ((r: unknown) => void)[] = [];
  const close = vi.fn();
  const listen =
    listenImpl ?? (vi.fn(() => Promise.resolve(fakeServer(close))) satisfies HttpIo["listen"]);
  const value: HttpIo = {
    env,
    stderr: (t) => stderr.push(t),
    stdout: (t) => stderr.push(t),
    stdin: process.stdin,
    serve: () => ({ close: () => Promise.resolve() }),
    onSignal: (s, h) => handlers.set(s, h),
    onUnhandledRejection: (h) => rejections.push(h),
    listen,
    fetch: fetchFn,
  };
  return { value, stderr, handlers, rejections, close, listen };
}

/**
 * Starts the server with OAuth, its signing keys at `jwks`. `send` makes a tools/list call with
 * the given Authorization header, and `post` with a bearer token.
 */
async function startWithKeySet(jwks: URL) {
  let handler: Parameters<HttpIo["listen"]>[0] | undefined;
  const listen: HttpIo["listen"] = (h) => {
    handler = h;
    return Promise.resolve(fakeServer(vi.fn()));
  };
  const t = io(remote, fakeFetch(metadata({ jwks_uri: jwks.href })).fn, listen);
  expect(await serveHttp(t.value)).toBeUndefined();
  const send = (authorization: string) =>
    handler?.(
      new Request("https://mcp.example.com/mcp", {
        method: "POST",
        headers: {
          host: "mcp.example.com",
          authorization,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      }),
      { remoteAddress: "192.0.2.1" },
    );
  const post = (token: string) => send(`Bearer ${token}`);
  return { t, send, post };
}

describe("serveHttp", () => {
  it("fails clearly on configuration problems", async () => {
    const t = io({ LEGISLATION_NZ_API_KEY: DUMMY_KEY, LEGISLATION_NZ_HTTP_HOST: "0.0.0.0" });
    expect(await serveHttp(t.value)).toBe(1);
    expect(t.stderr.join("")).toContain("Remote HTTP mode requires OAuth");
    expect(
      await serveHttp(
        io({ XDG_CONFIG_HOME: "/nonexistent-nzlm-test", APPDATA: "/nonexistent-nzlm-test" }).value,
      ),
    ).toBe(1);
  });

  it("rethrows unexpected start-up errors", async () => {
    const t = io({ LEGISLATION_NZ_API_KEY: DUMMY_KEY });
    const broken = {
      ...t.value,
      stderr: () => {
        throw new Error("stderr closed");
      },
    };
    await expect(serveHttp(broken)).rejects.toThrow("stderr closed");
  });

  it("fails clearly when the authorization server cannot be discovered", async () => {
    const t = io(remote, fakeFetch(new TypeError("down"), new TypeError("down")).fn);
    expect(await serveHttp(t.value)).toBe(1);
    expect(t.stderr.join("")).toContain("Could not discover the authorization server metadata");
  });

  it("requires a JWKS URL when the authorization server publishes none", async () => {
    const t = io(remote, fakeFetch(metadata({ jwks_uri: undefined })).fn);
    expect(await serveHttp(t.value)).toBe(1);
    expect(t.stderr.join("")).toContain("publishes no jwks_uri");
  });

  it("starts with OAuth, logs without the key, and shuts down on signals", async () => {
    const t = io(remote, fakeFetch(metadata()).fn);
    expect(await serveHttp(t.value)).toBeUndefined();
    const logged = t.stderr.join("");
    expect(logged).toContain('"message":"listening"');
    expect(logged).toContain('"oauth":true');
    expect(logged).not.toContain(DUMMY_KEY);
    t.rejections[0]?.(new Error("stray"));
    t.handlers.get("SIGTERM")?.();
    expect(t.close).toHaveBeenCalled();
    expect(t.stderr.join("")).toContain("unhandled promise rejection");
  });

  it("logs why a token was refused, without the token", async () => {
    let handler: Parameters<HttpIo["listen"]>[0] | undefined;
    const listen: HttpIo["listen"] = (h) => {
      handler = h;
      return Promise.resolve(fakeServer(vi.fn()));
    };
    const t = io(remote, fakeFetch(metadata()).fn, listen);
    expect(await serveHttp(t.value)).toBeUndefined();
    const res = await handler?.(
      new Request("https://mcp.example.com/mcp", {
        method: "POST",
        headers: { host: "mcp.example.com", authorization: "Bearer not.a.jwt" },
        body: "{}",
      }),
      { remoteAddress: "192.0.2.1" },
    );
    expectInvalidToken(res, NOT_VALID);
    const logged = t.stderr.join("");
    expect(logged).toContain('"message":"access token refused"');
    expect(logged).toContain('"code":"ERR_JWS_INVALID"');
    expect(logged).not.toContain("not.a.jwt");
    // Repeats within a minute are counted, not logged (bad tokens come before rate limits).
    for (let i = 0; i < 3; i += 1) {
      await handler?.(
        new Request("https://mcp.example.com/mcp", {
          method: "POST",
          headers: { host: "mcp.example.com", authorization: "Bearer not.a.jwt" },
          body: "{}",
        }),
        { remoteAddress: "192.0.2.1" },
      );
    }
    expect(t.stderr.join("").split('"message":"access token refused"')).toHaveLength(2);
  });

  it("fetches signing keys from the key set address, backs off while it is failing, and logs both without the token", async () => {
    const k = await testKeys();
    let working = false;
    const server = await keyServer((res) => {
      if (working) publish(k.jwks)(res);
      else res.writeHead(500).end();
    });
    try {
      // The clock is stopped, so the 5 seconds of back-off are exact.
      const T0 = Date.parse("2026-12-19T00:00:00Z");
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const { t, post, send } = await startWithKeySet(server.url);
      const token = await k.mint({ sub: "me" });
      /** The "access token refused" records in the operator log, whole. */
      const refusedRecords = (): unknown[] =>
        t.stderr
          .join("")
          .split("\n")
          .filter((line) => line.includes('"message":"access token refused"'))
          .map((line) => JSON.parse(line) as unknown);
      /** A whole record: the error class and code, and what the logger adds to every record. */
      const record = (error: string, code: string) => ({
        error,
        code,
        time: "2026-12-19T00:00:00.000Z",
        level: "warn",
        message: "access token refused",
      });
      const failure = record("JOSEError", "ERR_JOSE_GENERIC");
      // A valid token cannot be checked without keys, so it is refused, and the log says why.
      const failed = await post(token);
      expectInvalidToken(failed, NOT_VALID);
      expect(refusedRecords()).toEqual([failure]);
      expect(server.hits()).toBe(1);
      // The key set answers again, but for 5 seconds it is not asked: the token is still refused,
      // and the log names the back-off (one record for the two refusals: records are throttled).
      working = true;
      const backedOff = await post(token);
      expectInvalidToken(backedOff, NOT_VALID);
      vi.setSystemTime(T0 + 4999);
      expectInvalidToken(await post(token), NOT_VALID);
      expect(server.hits()).toBe(1);
      expect(refusedRecords()).toEqual([failure, record("KeySetBackoff", "key_set_backoff")]);
      expect(t.stderr.join("")).not.toContain(token);
      // The client is told no more than for any other token that is not valid: the status, the
      // headers and the body are those a token that is not a JWT gets.
      const seen = async (response: Response | undefined) => ({
        status: response?.status,
        headers: [...(response?.headers ?? [])],
        body: await response?.text(),
      });
      const junk = await seen(await send("Bearer not.a.jwt"));
      expect(junk.status).toBe(401);
      expect(junk.body).toContain("invalid_token");
      expect(await seen(failed)).toEqual(junk);
      expect(await seen(backedOff)).toEqual(junk);
      // Once the back-off has passed, the same token is served.
      vi.setSystemTime(T0 + 5000);
      expect((await post(token))?.status).toBe(200);
      expect(server.hits()).toBe(2);
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it("logs a token just past its expiry, without the token", async () => {
    const k = await testKeys();
    const server = await keyServer(publish(k.jwks));
    try {
      const { t, post } = await startWithKeySet(server.url);
      // Ten seconds past exp is inside the 30 seconds jose allows on other claims. The verifier
      // allows none on exp, so it refuses the token and the refusal is logged.
      const token = await k.mint({ sub: "me" }, { expiresIn: Math.floor(Date.now() / 1000) - 10 });
      expectInvalidToken(await post(token), "The access token has expired.");
      const logged = t.stderr.join("");
      expect(logged).toContain('"message":"access token refused"');
      expect(logged).toContain('"error":"JWTExpired","code":"ERR_JWT_EXPIRED"');
      expect(logged).not.toContain(token);
    } finally {
      await server.close();
    }
  });

  it("refuses an Authorization header that is not a bearer token without a log record", async () => {
    // The MCP SDK refuses these before the verifier is called, so no keys are fetched.
    const keys = fakeFetch();
    vi.stubGlobal("fetch", keys.fn);
    const { t, send } = await startWithKeySet(new URL("https://auth.example.com/jwks"));
    for (const authorization of ["Basic abc", "Bearer"]) {
      expectInvalidToken(
        await send(authorization),
        "Invalid Authorization header format, expected 'Bearer TOKEN'",
      );
    }
    expect(t.stderr.join("")).not.toContain("refused");
    expect(keys.calls).toEqual([]);
  });

  it("uses a configured JWKS URL instead of the discovered one", async () => {
    const t = io(
      { ...remote, LEGISLATION_NZ_OAUTH_JWKS_URL: "https://keys.example.com/jwks" },
      fakeFetch(metadata({ jwks_uri: undefined })).fn,
    );
    expect(await serveHttp(t.value)).toBeUndefined();
  });

  it("refuses signing keys over plain http", async () => {
    const t = io(remote, fakeFetch(metadata({ jwks_uri: "http://attacker.example/jwks" })).fn);
    expect(await serveHttp(t.value)).toBe(1);
    expect(t.stderr.join("")).toContain("Refusing to fetch signing keys over plain http");
  });

  it("warns when the token audience differs from the public URL", async () => {
    const t = io(
      { ...remote, LEGISLATION_NZ_OAUTH_AUDIENCE: "api://legislation" },
      fakeFetch(metadata()).fn,
    );
    expect(await serveHttp(t.value)).toBeUndefined();
    expect(t.stderr.join("")).toContain("token audience differs from the public URL");
  });

  it("starts on loopback without OAuth and warns", async () => {
    const t = io({ LEGISLATION_NZ_API_KEY: DUMMY_KEY });
    expect(await serveHttp(t.value)).toBeUndefined();
    expect(t.stderr.join("")).toContain("no authentication");
    expect(t.stderr.join("")).toContain("shared machine");
  });

  it("logs the port the system chose when asked for any free port", async () => {
    const t = io(
      { LEGISLATION_NZ_API_KEY: DUMMY_KEY, LEGISLATION_NZ_HTTP_PORT: "0" },
      fakeFetch().fn,
      () => Promise.resolve(fakeServer(vi.fn(), 43_210)),
    );
    expect(await serveHttp(t.value)).toBeUndefined();
    const logged = t.stderr.join("");
    expect(logged).toContain('"address":"http://127.0.0.1:43210/mcp"');
    expect(logged).toContain('"publicUrl":"http://localhost:43210/mcp"');
    expect(logged).not.toContain(DUMMY_KEY);
  });

  it("keeps a configured public URL in the listening line", async () => {
    const t = io(
      {
        LEGISLATION_NZ_API_KEY: DUMMY_KEY,
        LEGISLATION_NZ_HTTP_PORT: "0",
        LEGISLATION_NZ_PUBLIC_URL: "http://localhost:9000/mcp",
      },
      fakeFetch().fn,
      () => Promise.resolve(fakeServer(vi.fn(), 43_210)),
    );
    expect(await serveHttp(t.value)).toBeUndefined();
    expect(t.stderr.join("")).toContain('"publicUrl":"http://localhost:9000/mcp"');
  });

  it("logs a configured public URL as set when the port is fixed", async () => {
    const t = io({
      LEGISLATION_NZ_API_KEY: DUMMY_KEY,
      LEGISLATION_NZ_PUBLIC_URL: "http://localhost:0/mcp",
    });
    expect(await serveHttp(t.value)).toBeUndefined();
    expect(t.stderr.join("")).toContain('"publicUrl":"http://localhost:0/mcp"');
  });

  it("brackets an IPv6 host in the listening address", async () => {
    const t = io({ LEGISLATION_NZ_API_KEY: DUMMY_KEY, LEGISLATION_NZ_HTTP_HOST: "::1" });
    expect(await serveHttp(t.value)).toBeUndefined();
    expect(t.stderr.join("")).toContain('"address":"http://[::1]:8080/mcp"');
  });

  it("reports a port that cannot be bound", async () => {
    const t = io({ LEGISLATION_NZ_API_KEY: DUMMY_KEY }, fakeFetch().fn, () =>
      Promise.reject(new Error("EADDRINUSE")),
    );
    expect(await serveHttp(t.value)).toBe(1);
    expect(t.stderr.join("")).toContain("Could not listen on 127.0.0.1:8080 (EADDRINUSE)");
  });
});
