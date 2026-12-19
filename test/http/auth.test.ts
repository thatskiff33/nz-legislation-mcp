import type { ServerResponse } from "node:http";
import { OAuthError } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJwtVerifier, discoverAuthorizationServer, remoteKeys } from "../../src/http/auth.js";
import { fakeFetch } from "../api/fake-fetch.js";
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
