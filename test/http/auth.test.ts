import type { ServerResponse } from "node:http";
import { OAuthError } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJwtVerifier, discoverAuthorizationServer, remoteKeys } from "../../src/http/auth.js";
import { fakeFetch } from "../api/fake-fetch.js";
import { NOT_VALID } from "./challenge.js";
import { keyServer, publish, type KeyServer } from "./key-server.js";
import { ISSUER, RESOURCE, SUBJECT, resign, testKeys } from "./keys.js";

const resource = new URL(RESOURCE);

async function verifier(requireAtJwt = false) {
  const k = await testKeys();
  return {
    ...k,
    verify: createJwtVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      requireAtJwt,
      resource,
      keys: k.keys,
    }),
  };
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  const e = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(OAuthError);
  return (e as OAuthError).message;
}

describe("createJwtVerifier", () => {
  it("accepts a valid token and maps it to AuthInfo", async () => {
    const v = await verifier();
    const token = await v.mint({ client_id: "chatgpt-connector", scope: "mcp read" });
    const info = await v.verify.verifyAccessToken(token);
    expect(info).toMatchObject({
      token,
      clientId: "chatgpt-connector",
      scopes: ["mcp", "read"],
      resource,
    });
    expect(info.expiresAt).toBeGreaterThan(Date.now() / 1000);
  });

  it("reads scp arrays and azp, and falls back to the subject", async () => {
    const v = await verifier();
    expect(
      await v.verify.verifyAccessToken(
        await v.mint({ scope: undefined, scp: ["a", 1, "b"], azp: "app" }),
      ),
    ).toMatchObject({
      clientId: "app",
      scopes: ["a", "b"],
    });
    expect(await v.verify.verifyAccessToken(await v.mint({ scope: undefined }))).toMatchObject({
      clientId: SUBJECT,
      scopes: [],
    });
  });

  it.each([
    [{ iss: "https://evil.example.com/" }, "not valid for this server"],
    [{ aud: "https://other.example.com/mcp" }, "not valid for this server"],
    [{ sub: ["alice"] }, "not valid for this server"],
  ])("rejects %j", async (claims, message) => {
    const v = await verifier();
    expect(await rejection(v.verify.verifyAccessToken(await v.mint(claims)))).toContain(message);
  });

  it("returns the verified subject for the app's allow-list", async () => {
    const v = await verifier();
    expect((await v.verify.verifyAccessToken(await v.mint({ sub: "someone-else" }))).extra).toEqual(
      {
        subject: "someone-else",
      },
    );
  });

  it("rejects tokens older than 24 hours, and requires at+jwt when configured", async () => {
    const v = await verifier();
    const old = await v.mint(
      { iat: Math.floor(Date.now() / 1000) - 2 * 86_400 },
      { expiresIn: "100y" },
    );
    expect(await rejection(v.verify.verifyAccessToken(old))).toContain("expired");
    const strict = await verifier(true);
    expect(await rejection(strict.verify.verifyAccessToken(await strict.mint()))).toContain(
      "not valid",
    );
    expect(
      await strict.verify.verifyAccessToken(await strict.mint({}, { typ: "at+jwt" })),
    ).toBeTruthy();
  });

  it("rejects expired tokens with a clear message", async () => {
    const v = await verifier();
    const token = await v.mint({}, { expiresIn: Math.floor(Date.now() / 1000) - 120 });
    expect(await rejection(v.verify.verifyAccessToken(token))).toContain("expired");
  });

  it("reports the reason for a refusal (class and code only)", async () => {
    const reasons: { error: string; code: string }[] = [];
    const make = (keys: Parameters<typeof createJwtVerifier>[0]["keys"]) =>
      createJwtVerifier({
        issuer: ISSUER,
        audience: RESOURCE,
        resource,
        keys,
        onReject: (r) => reasons.push(r),
      });
    const k = await testKeys();
    const token = await k.mint();
    await rejection(make(k.keys).verifyAccessToken("not.a.jwt"));
    await rejection(
      make(() => {
        throw new TypeError("network down");
      }).verifyAccessToken(token),
    );
    await rejection(
      make(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- a hostile key source
        throw "odd";
      }).verifyAccessToken(token),
    );
    // A signed token whose subject is empty passes jose's checks but not ours.
    await rejection(make(k.keys).verifyAccessToken(await k.mint({ sub: "" })));
    expect(reasons).toEqual([
      { error: "JWSInvalid", code: "ERR_JWS_INVALID" },
      { error: "TypeError", code: "error" },
      { error: "unknown", code: "unknown" },
      { error: "JWTClaimValidationFailed", code: "missing_sub" },
    ]);
    expect(JSON.stringify(reasons)).not.toContain(token);
  });

  it.each(["exp", "sub", "iat"])("requires the %s claim", async (claim) => {
    // The token is signed properly and lacks only this claim. The required-claims check is what
    // gives this answer for exp (the verifier's own expiry check would otherwise refuse it as
    // expired, with code ERR_JWT_EXPIRED) and for sub (the code would otherwise be missing_sub).
    // For iat, jose's maximum-age check asks for the claim too, with the same error, so this
    // cannot tell those two checks apart.
    const reasons: { error: string; code: string }[] = [];
    const k = await testKeys();
    const verify = createJwtVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      resource,
      keys: k.keys,
      onReject: (r) => reasons.push(r),
    });
    const header = { alg: "ES256", kid: "k1" };
    const token = await resign(await k.mint(), header, k.ecdsa("SHA-256"), [claim]);
    expect(await rejection(verify.verifyAccessToken(token))).toContain("not valid");
    expect(reasons).toEqual([
      { error: "JWTClaimValidationFailed", code: "ERR_JWT_CLAIM_VALIDATION_FAILED" },
    ]);
  });

  it("rejects garbage and tokens signed with another key", async () => {
    const v = await verifier();
    const other = await testKeys();
    expect(await rejection(v.verify.verifyAccessToken("not.a.jwt"))).toContain("not valid");
    expect(await rejection(v.verify.verifyAccessToken(await other.mint()))).toContain("not valid");
  });

  it("accepts only https (or loopback http) key URLs", async () => {
    const { isSecureKeyUrl } = await import("../../src/http/auth.js");
    expect(isSecureKeyUrl(new URL("https://auth.example.com/jwks"))).toBe(true);
    expect(isSecureKeyUrl(new URL("http://localhost:9000/jwks"))).toBe(true);
    expect(isSecureKeyUrl(new URL("http://attacker.example/jwks"))).toBe(false);
    expect(isSecureKeyUrl(new URL("ftp://auth.example.com/jwks"))).toBe(false);
  });
});

describe("createJwtVerifier clock tolerance", () => {
  // The clock is stopped, so the offsets are exact. The tolerance is 30 seconds on nbf, on an iat
  // in the future and on the maximum age, and none on exp.
  const NOW = Date.parse("2026-12-19T00:00:00Z") / 1000;
  const DAY = 86_400;
  const EXPIRED = { error: "JWTExpired", code: "ERR_JWT_EXPIRED" };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A verifier that also collects the reasons it gives for refusals. */
  async function logged() {
    const k = await testKeys();
    const reasons: { error: string; code: string }[] = [];
    const verify = createJwtVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      resource,
      keys: k.keys,
      onReject: (r) => reasons.push(r),
    });
    return { ...k, verify, reasons };
  }

  it("accepts a token 1 second before its expiry", async () => {
    const v = await logged();
    const info = await v.verify.verifyAccessToken(await v.mint({}, { expiresIn: NOW + 1 }));
    expect(info.expiresAt).toBe(NOW + 1);
    expect(v.reasons).toEqual([]);
  });

  it.each([0, 1, 10, 29, 30, 31, 120])(
    "refuses a token %i seconds past its expiry, and reports it as expired",
    async (seconds) => {
      const v = await logged();
      const token = await v.mint({}, { expiresIn: NOW - seconds });
      expect(await rejection(v.verify.verifyAccessToken(token))).toBe(
        "The access token has expired.",
      );
      expect(v.reasons).toEqual([EXPIRED]);
    },
  );

  it("refuses a token from the first millisecond of the second its exp names", async () => {
    const v = await logged();
    const token = await v.mint({}, { expiresIn: NOW + 1 });
    // One millisecond before, the current time is still before exp.
    vi.setSystemTime(NOW * 1000 + 999);
    expect((await v.verify.verifyAccessToken(token)).expiresAt).toBe(NOW + 1);
    expect(v.reasons).toEqual([]);
    for (const ms of [1000, 1001]) {
      vi.setSystemTime(NOW * 1000 + ms);
      expect(await rejection(v.verify.verifyAccessToken(token))).toBe(
        "The access token has expired.",
      );
    }
    expect(v.reasons).toEqual([EXPIRED, EXPIRED]);
  });

  it("refuses a token whose exp has a fraction from that instant, not a second later", async () => {
    // RFC 7519 lets exp carry a fraction of a second. jose rounds the clock down to whole
    // seconds, which would let this token live until the end of the second.
    const v = await logged();
    const token = await v.mint({}, { expiresIn: NOW + 0.5 });
    vi.setSystemTime(NOW * 1000 + 499);
    expect((await v.verify.verifyAccessToken(token)).expiresAt).toBe(NOW + 0.5);
    for (const ms of [500, 501, 999]) {
      vi.setSystemTime(NOW * 1000 + ms);
      expect(await rejection(v.verify.verifyAccessToken(token))).toBe(
        "The access token has expired.",
      );
    }
    expect(v.reasons).toEqual([EXPIRED, EXPIRED, EXPIRED]);
  });

  it.each(["nbf", "iat"])("allows %s up to 30 seconds in the future", async (claim) => {
    const v = await verifier();
    expect(await v.verify.verifyAccessToken(await v.mint({ [claim]: NOW + 29 }))).toBeTruthy();
    expect(
      await rejection(v.verify.verifyAccessToken(await v.mint({ [claim]: NOW + 31 }))),
    ).toContain("not valid");
  });

  it("allows 30 seconds past the 24 hour maximum age", async () => {
    const v = await verifier();
    expect(await v.verify.verifyAccessToken(await v.mint({ iat: NOW - DAY - 29 }))).toBeTruthy();
    expect(
      await rejection(v.verify.verifyAccessToken(await v.mint({ iat: NOW - DAY - 31 }))),
    ).toContain("expired");
  });

  it("allows exactly 30 seconds on nbf, a future iat and the maximum age", async () => {
    const v = await verifier();
    for (const claims of [{ nbf: NOW + 30 }, { iat: NOW + 30 }, { iat: NOW - DAY - 30 }]) {
      expect(await v.verify.verifyAccessToken(await v.mint(claims))).toBeTruthy();
    }
  });
});

describe("remoteKeys", () => {
  let servers: KeyServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.map((s) => s.close()));
    servers = [];
  });

  async function serve(respond: (res: ServerResponse) => void): Promise<KeyServer> {
    const server = await keyServer(respond);
    servers.push(server);
    return server;
  }

  /** A verifier that fetches its keys from `url`, and the reasons it gives for refusals. */
  function remote(url: URL) {
    const reasons: { error: string; code: string }[] = [];
    const verify = createJwtVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      resource,
      keys: remoteKeys(url),
      onReject: (r) => reasons.push(r),
    });
    return { verify, reasons };
  }

  it("accepts a valid token with keys fetched over HTTP, and keeps the key set", async () => {
    const k = await testKeys();
    const server = await serve(publish(k.jwks));
    const { verify, reasons } = remote(server.url);
    expect(await verify.verifyAccessToken(await k.mint())).toMatchObject({ scopes: ["mcp"] });
    expect(await verify.verifyAccessToken(await k.mint())).toBeTruthy();
    expect(reasons).toEqual([]);
    expect(server.hits()).toBe(1);
  });

  it.each<[string, (res: ServerResponse) => void, { error: string; code: string }]>([
    [
      "answers with an error status",
      (res) => res.writeHead(500).end(),
      { error: "JOSEError", code: "ERR_JOSE_GENERIC" },
    ],
    [
      "answers with a body that is not JSON",
      (res) => res.writeHead(200, { "content-type": "text/html" }).end("<html>"),
      { error: "JOSEError", code: "ERR_JOSE_GENERIC" },
    ],
    [
      "answers with JSON that is not a key set",
      publish({ issuer: ISSUER }),
      { error: "JWKSInvalid", code: "ERR_JWKS_INVALID" },
    ],
    [
      "drops the connection without answering",
      (res) => res.destroy(),
      { error: "TypeError", code: "error" },
    ],
  ])("refuses a valid token when the key set address %s", async (_name, respond, reason) => {
    const k = await testKeys();
    const server = await serve(respond);
    const { verify, reasons } = remote(server.url);
    const token = await k.mint();
    expect(await rejection(verify.verifyAccessToken(token))).toContain("not valid");
    expect(reasons).toEqual([reason]);
    expect(JSON.stringify(reasons)).not.toContain(token);
    expect(server.hits()).toBe(1);
  });

  it("does not follow a redirect to another key set", async () => {
    const k = await testKeys();
    const target = await serve(publish(k.jwks));
    const server = await serve((res) => res.writeHead(302, { location: target.url.href }).end());
    const { verify, reasons } = remote(server.url);
    expect(await rejection(verify.verifyAccessToken(await k.mint()))).toContain("not valid");
    expect(reasons).toEqual([{ error: "JOSEError", code: "ERR_JOSE_GENERIC" }]);
    expect(server.hits()).toBe(1);
    expect(target.hits()).toBe(0);
  });

  it("refuses a valid token when nothing is listening at the key set address", async () => {
    // The port is free again once the server closes. If something else took it before the fetch,
    // this test would fail, not pass: no other server holds this test's key. The dropped
    // connection above is the transport failure that has no such race.
    const k = await testKeys();
    const gone = await keyServer(publish(k.jwks));
    await gone.close();
    const { verify, reasons } = remote(gone.url);
    const token = await k.mint();
    expect(await rejection(verify.verifyAccessToken(token))).toContain("not valid");
    expect(reasons).toEqual([{ error: "TypeError", code: "error" }]);
    expect(JSON.stringify(reasons)).not.toContain(token);
  });

  it("refuses an unknown kid without fetching the key set again straight away", async () => {
    const k = await testKeys();
    const server = await serve(publish(k.jwks));
    const { verify, reasons } = remote(server.url);
    for (let i = 0; i < 2; i += 1) {
      const token = await k.mint({}, { kid: "k2" });
      expect(await rejection(verify.verifyAccessToken(token))).toContain("not valid");
    }
    const noKey = { error: "JWKSNoMatchingKey", code: "ERR_JWKS_NO_MATCHING_KEY" };
    expect(reasons).toEqual([noKey, noKey]);
    // jose waits 30 seconds (the cooldown) before it looks for a new key again.
    expect(server.hits()).toBe(1);
  });

  it("makes no request for a token that is malformed or has an algorithm that is not allowed", async () => {
    // Only a well-formed token with an allowed algorithm gets as far as needing a key.
    const k = await testKeys();
    const server = await serve(publish(k.jwks));
    const { verify, reasons } = remote(server.url);
    const header = { kid: "k1" };
    for (const token of [
      "not.a.jwt",
      await resign(await k.mint(), { alg: "none", ...header }, () => new Uint8Array()),
      await resign(await k.mint(), { alg: "HS256", ...header }, () => new Uint8Array(32)),
    ]) {
      expect(await rejection(verify.verifyAccessToken(token))).toBe(NOT_VALID);
    }
    expect(reasons.map((r) => r.code)).toEqual([
      "ERR_JWS_INVALID",
      "ERR_JOSE_ALG_NOT_ALLOWED",
      "ERR_JOSE_ALG_NOT_ALLOWED",
    ]);
    expect(server.hits()).toBe(0);
  });

  describe("back-off after a failed fetch", () => {
    // The clock is stopped, so the offsets (in milliseconds from T0) are exact. The back-off is
    // 5 seconds, jose's cooldown after a fetch that worked is 30 seconds, and its cache age is 10
    // minutes. The fetches themselves are real HTTP requests to a server on loopback.
    const T0 = Date.parse("2026-12-19T00:00:00Z");
    const BACKOFF = { error: "KeySetBackoff", code: "key_set_backoff" };
    const STATUS = { error: "JOSEError", code: "ERR_JOSE_GENERIC" };
    const NO_KEY = { error: "JWKSNoMatchingKey", code: "ERR_JWKS_NO_MATCHING_KEY" };
    const failing = (res: ServerResponse): void => {
      res.writeHead(500).end();
    };
    const at = (ms: number): void => {
      vi.setSystemTime(T0 + ms);
    };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A key set address whose answer the test can change, and a verifier that uses it. */
    async function setUp(start: "working" | "failing") {
      const k = await testKeys();
      let respond = start === "working" ? publish(k.jwks) : failing;
      const server = await serve((res) => {
        respond(res);
      });
      const { verify, reasons } = remote(server.url);
      return {
        k,
        server,
        reasons,
        answer: (next: (res: ServerResponse) => void): void => {
          respond = next;
        },
        works: (): void => {
          respond = publish(k.jwks);
        },
        accepted: async (token: string): Promise<void> => {
          expect(await verify.verifyAccessToken(token)).toMatchObject({ token });
        },
        refused: async (token: string): Promise<void> => {
          expect(await rejection(verify.verifyAccessToken(token))).toBe(NOT_VALID);
        },
      };
    }

    /** No fetch has worked yet, so every token needs one: the address fails as `respond` does. */
    async function expectBackoff(
      respond: (res: ServerResponse) => void,
      failure: { error: string; code: string },
    ): Promise<void> {
      const t = await setUp("failing");
      t.answer(respond);
      const token = await t.k.mint();
      await t.refused(token);
      expect(t.server.hits()).toBe(1);
      // During the back-off nothing is sent, however many tokens arrive.
      for (const ms of [0, 1, 4999]) {
        at(ms);
        await t.refused(token);
        await t.refused(token);
      }
      expect(t.server.hits()).toBe(1);
      expect(t.reasons).toEqual([failure, ...Array.from({ length: 6 }, () => BACKOFF)]);
      // Once it has passed, the next token causes one request. The refusals in between did not
      // extend the back-off, and this failure starts another.
      at(5000);
      await t.refused(token);
      expect(t.server.hits()).toBe(2);
      at(9999);
      await t.refused(token);
      expect(t.server.hits()).toBe(2);
      expect(t.reasons.slice(7)).toEqual([failure, BACKOFF]);
      expect(JSON.stringify(t.reasons)).not.toContain(token);
    }

    it.each<[string, (res: ServerResponse) => void, { error: string; code: string }]>([
      ["answers with an error status", failing, STATUS],
      [
        "answers with a body that is not JSON",
        (res) => res.writeHead(200, { "content-type": "text/html" }).end("<html>"),
        STATUS,
      ],
      [
        "answers with JSON that is not a key set",
        publish({ issuer: ISSUER }),
        { error: "JWKSInvalid", code: "ERR_JWKS_INVALID" },
      ],
      [
        "drops the connection without answering",
        (res) => res.destroy(),
        { error: "TypeError", code: "error" },
      ],
    ])(
      "makes no request for 5 seconds after the key set address %s",
      async (_name, respond, failure) => {
        await expectBackoff(respond, failure);
      },
    );

    it("makes no request for 5 seconds after a fetch of the key set times out", async () => {
      // The fetch gives up after 10 seconds of real time. Here it times out the moment its request
      // reaches the address, which never answers: a short real timer instead could run out before
      // the request arrived on a busy machine, and the request would then not be counted.
      const pending: AbortController[] = [];
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
        const controller = new AbortController();
        pending.push(controller);
        return controller.signal;
      });
      const timedOut = (): void => {
        for (const controller of pending.splice(0)) {
          controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
        }
      };
      await expectBackoff(timedOut, { error: "JWKSTimeout", code: "ERR_JWKS_TIMEOUT" });
    });

    it("makes no request for 5 seconds after a failed fetch of a key set past its cache age", async () => {
      const t = await setUp("working");
      await t.accepted(await t.k.mint());
      expect(t.server.hits()).toBe(1);
      t.answer(failing);
      // Up to 10 minutes after the fetch, the cached key set is used and nothing is sent.
      at(600_000 - 1);
      await t.accepted(await t.k.mint());
      expect(t.server.hits()).toBe(1);
      // At 10 minutes jose fetches it again, and that fails.
      at(600_000);
      await t.refused(await t.k.mint());
      expect(t.server.hits()).toBe(2);
      for (const ms of [600_000, 604_999]) {
        at(ms);
        await t.refused(await t.k.mint());
      }
      expect(t.server.hits()).toBe(2);
      expect(t.reasons).toEqual([STATUS, BACKOFF, BACKOFF]);
      at(605_000);
      await t.refused(await t.k.mint());
      expect(t.server.hits()).toBe(3);
    });

    it("makes no request for 5 seconds after a failed fetch for an unknown kid, and still accepts tokens signed with a cached key", async () => {
      const t = await setUp("working");
      await t.accepted(await t.k.mint());
      t.answer(failing);
      // Inside jose's cooldown an unknown kid causes no request at all.
      at(29_999);
      await t.refused(await t.k.mint({}, { kid: "k2" }));
      expect(t.server.hits()).toBe(1);
      expect(t.reasons).toEqual([NO_KEY]);
      // After it, jose looks for the new key, and that fails.
      at(30_000);
      await t.refused(await t.k.mint({}, { kid: "k2" }));
      expect(t.server.hits()).toBe(2);
      for (const ms of [30_000, 34_999]) {
        at(ms);
        await t.refused(await t.k.mint({}, { kid: "k2" }));
        // The key set fetched at the start is under 10 minutes old, so its key still verifies.
        await t.accepted(await t.k.mint());
      }
      expect(t.server.hits()).toBe(2);
      expect(t.reasons).toEqual([NO_KEY, STATUS, BACKOFF, BACKOFF]);
      at(35_000);
      await t.refused(await t.k.mint({}, { kid: "k2" }));
      expect(t.server.hits()).toBe(3);
    });

    it("refuses valid tokens for 5 seconds after the key set address recovers, when no key set is cached (the accepted cost)", async () => {
      // Owner decision, 19 December 2026 (issue #130).
      const t = await setUp("failing");
      const token = await t.k.mint();
      await t.refused(token);
      t.works();
      // The address works again from here on, and is not asked.
      for (const ms of [0, 4999]) {
        at(ms);
        await t.refused(token);
      }
      expect(t.server.hits()).toBe(1);
      expect(t.reasons).toEqual([STATUS, BACKOFF, BACKOFF]);
      // The first token after the back-off is accepted, with one request.
      at(5000);
      await t.accepted(token);
      expect(t.server.hits()).toBe(2);
    });

    it("leaves no back-off behind once a fetch has worked", async () => {
      const t = await setUp("failing");
      await t.refused(await t.k.mint());
      t.works();
      at(5000);
      await t.accepted(await t.k.mint());
      t.answer(failing);
      // Straight after the fetch that worked, an unknown kid is refused by jose's cooldown, for
      // want of a key and not for the back-off, and a known one is accepted. Nothing is sent.
      await t.refused(await t.k.mint({}, { kid: "k2" }));
      await t.accepted(await t.k.mint());
      expect(t.server.hits()).toBe(2);
      // When the cooldown ends, jose may ask again, and does.
      at(35_000);
      await t.refused(await t.k.mint({}, { kid: "k2" }));
      expect(t.server.hits()).toBe(3);
      expect(t.reasons).toEqual([STATUS, NO_KEY, STATUS]);
    });

    it("shares one fetch between requests at the same moment, and sends none during the back-off", async () => {
      const t = await setUp("failing");
      const token = await t.k.mint();
      const five = (check: (token: string) => Promise<void>) =>
        Promise.all(Array.from({ length: 5 }, () => check(token)));
      // Five at once: one request, and all five are refused for the reason it failed.
      await five(t.refused);
      expect(t.server.hits()).toBe(1);
      expect(t.reasons).toEqual(Array.from({ length: 5 }, () => STATUS));
      // Five at once during the back-off: no request.
      await five(t.refused);
      expect(t.server.hits()).toBe(1);
      expect(t.reasons.slice(5)).toEqual(Array.from({ length: 5 }, () => BACKOFF));
      // Five at once after it, with the address working: one request, and all five are accepted.
      t.works();
      at(5000);
      await five(t.accepted);
      expect(t.server.hits()).toBe(2);
    });

    it("counts the back-off from when the fetch failed, whatever else finished while it was in flight", async () => {
      const t = await setUp("working");
      await t.accepted(await t.k.mint());
      // From here the address holds each request until the test lets it fail.
      let fail = (): void => undefined;
      const arrived = new Promise<void>((resolve) => {
        t.answer((res) => {
          fail = () => {
            failing(res);
          };
          resolve();
        });
      });
      at(30_000);
      const unknown = t.refused(await t.k.mint({}, { kid: "k2" }));
      await arrived;
      // While that fetch is in flight, a token signed with the cached key is accepted. Six
      // seconds then pass before the fetch fails.
      await t.accepted(await t.k.mint());
      at(36_000);
      fail();
      await unknown;
      expect(t.server.hits()).toBe(2);
      // The back-off runs from the failure (36 seconds), not from the start of the request (30
      // seconds) and not from the token accepted in between.
      t.answer(failing);
      for (const ms of [36_000, 40_999]) {
        at(ms);
        await t.refused(await t.k.mint({}, { kid: "k2" }));
      }
      expect(t.server.hits()).toBe(2);
      expect(t.reasons).toEqual([STATUS, BACKOFF, BACKOFF]);
      at(41_000);
      await t.refused(await t.k.mint({}, { kid: "k2" }));
      expect(t.server.hits()).toBe(3);
    });

    it("does not stretch the back-off when the clock is set back", async () => {
      const t = await setUp("failing");
      const token = await t.k.mint();
      await t.refused(token);
      // An hour earlier by the clock. Counted only forwards from the failure, the back-off would
      // last that hour and 5 seconds.
      at(-3_600_000);
      await t.refused(token);
      expect(t.server.hits()).toBe(2);
      expect(t.reasons).toEqual([STATUS, STATUS]);
    });
  });
});

describe("discoverAuthorizationServer", () => {
  const metadata = {
    issuer: ISSUER,
    authorization_endpoint: "https://auth.example.com/authorize",
    token_endpoint: "https://auth.example.com/token",
    jwks_uri: "https://auth.example.com/jwks",
  };
  const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });

  it("uses RFC 8414 metadata first", async () => {
    const fake = fakeFetch(ok(metadata));
    const m = await discoverAuthorizationServer(new URL(ISSUER), fake.fn);
    expect(m).toMatchObject({ jwks_uri: metadata.jwks_uri, response_types_supported: ["code"] });
    expect(fake.calls[0]?.url).toBe(
      "https://auth.example.com/.well-known/oauth-authorization-server",
    );
  });

  it("falls back to OpenID discovery (with an issuer path)", async () => {
    const tenant = {
      ...metadata,
      issuer: "https://login.example.com/tenant/v2.0",
      response_types_supported: ["code", "id_token"],
    };
    const fake = fakeFetch(() => new Response("", { status: 404 }), ok(tenant));
    const m = await discoverAuthorizationServer(
      new URL("https://login.example.com/tenant/v2.0"),
      fake.fn,
    );
    expect(m.response_types_supported).toEqual(["code", "id_token"]);
    expect(fake.calls.map((c) => c.url)).toEqual([
      "https://login.example.com/.well-known/oauth-authorization-server/tenant/v2.0",
      "https://login.example.com/tenant/v2.0/.well-known/openid-configuration",
    ]);
  });

  it("refuses metadata for a different issuer (mix-up defence)", async () => {
    const fake = fakeFetch(ok({ ...metadata, issuer: "https://evil.example.com/" }));
    await expect(discoverAuthorizationServer(new URL(ISSUER), fake.fn)).rejects.toThrow(
      "says its issuer is https://evil.example.com/",
    );
  });

  it("refuses oversized or non-JSON metadata", async () => {
    const huge = () =>
      new Response(JSON.stringify({ ...metadata, pad: "x".repeat(70_000) }), { status: 200 });
    const notJson = () => new Response("<html>", { status: 200 });
    const fake = fakeFetch(huge, notJson);
    await expect(discoverAuthorizationServer(new URL(ISSUER), fake.fn)).rejects.toThrow(
      "metadata too large; https://auth.example.com/.well-known/openid-configuration: not valid authorization server metadata",
    );
  });

  it("stops reading an endless discovery response at the size cap", async () => {
    const endless = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(16 * 1024).fill(0x20));
          },
        }),
        { status: 200 },
      );
    const empty = () => new Response(null, { status: 200 });
    await expect(
      discoverAuthorizationServer(new URL(ISSUER), fakeFetch(endless, empty).fn),
    ).rejects.toThrow(
      "metadata too large; https://auth.example.com/.well-known/openid-configuration: not valid authorization server metadata",
    );
  });

  it("explains when nothing usable is found", async () => {
    const fake = fakeFetch(ok({ issuer: ISSUER }), new TypeError("down"));
    await expect(discoverAuthorizationServer(new URL(ISSUER), fake.fn)).rejects.toThrow(
      "not valid authorization server metadata; https://auth.example.com/.well-known/openid-configuration: unreachable",
    );
  });

  it("uses global fetch by default", async () => {
    const { vi } = await import("vitest");
    vi.stubGlobal("fetch", fakeFetch(ok(metadata)).fn);
    await expect(discoverAuthorizationServer(new URL(ISSUER))).resolves.toBeTruthy();
  });
});
