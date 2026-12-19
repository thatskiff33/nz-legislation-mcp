/**
 * OAuth 2.1 resource-server pieces: authorization-server discovery and JWT access-token
 * verification. This server never issues tokens and never forwards them anywhere.
 */
import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import {
  createRemoteJWKSet,
  customFetch,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { z } from "zod";

/** Asymmetric algorithms accepted for access tokens (no "none", no HMAC shared secrets). */
const ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
];
/**
 * Allowed by jose on nbf, on an iat in the future and on the maximum age. It gives no extra life
 * past exp: jose would allow it there too, so the verifier checks exp again itself with none.
 */
const CLOCK_TOLERANCE_SECONDS = 30;
/** jose's pause after a key set fetch that worked, before an unknown key can cause another. */
const KEY_SET_COOLDOWN_MS = 30_000;
/**
 * The pause after a key set fetch that failed, which jose does not have: nothing is sent to the
 * key set address for this long. Tokens are verified before any rate limit, so without it every
 * request that needs the key set would cause a fetch while the address is failing. With it there
 * is at most one every 5 seconds. The cost: a valid token that needs the key set is refused for up
 * to this long after the address recovers, that is any token when no key set under 10 minutes old
 * is cached, or one signed with a key the cached set lacks (owner decisions of 19 and 20 December
 * 2026, issue #130), so it is kept short.
 */
const KEY_SET_BACKOFF_MS = 5_000;
/** Longest accepted token age (from iat); access tokens are short-lived. */
const MAX_TOKEN_AGE = "24h";
const DISCOVERY_TIMEOUT_MS = 10_000;
/** Largest accepted discovery document (real ones are a few KB). */
const MAX_METADATA_BYTES = 64 * 1024;

/** The parts of RFC 8414 / OIDC discovery metadata this server relies on. */
const AuthorizationServerMetadataSchema = z
  .object({
    issuer: z.url(),
    authorization_endpoint: z.url(),
    token_endpoint: z.url(),
    jwks_uri: z.url().optional(),
    response_types_supported: z.array(z.string()).optional(),
  })
  .loose();

export type AuthorizationServerMetadata = z.output<typeof AuthorizationServerMetadataSchema> & {
  response_types_supported: string[];
};

/** Reads a response body as text, stopping (and returning null) once it exceeds `max` bytes. */
async function readCapped(response: Response, max: number): Promise<string | null> {
  if (response.body === null) return "";
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Fetches the authorization server's metadata: RFC 8414 first, then OpenID Connect discovery.
 * The returned `issuer` must equal the configured issuer exactly (mix-up defence).
 */
export async function discoverAuthorizationServer(
  issuer: URL,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<AuthorizationServerMetadata> {
  const path = issuer.pathname === "/" ? "" : issuer.pathname.replace(/\/$/u, "");
  const candidates = [
    new URL(`/.well-known/oauth-authorization-server${path}`, issuer.origin),
    new URL(`${path}/.well-known/openid-configuration`, issuer.origin),
  ];
  const problems: string[] = [];
  for (const url of candidates) {
    try {
      const response = await fetchFn(url, {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!response.ok) {
        problems.push(`${url.href}: HTTP ${String(response.status)}`);
        continue;
      }
      const body = await readCapped(response, MAX_METADATA_BYTES);
      if (body === null) {
        problems.push(`${url.href}: metadata too large`);
        continue;
      }
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        json = undefined;
      }
      const parsed = AuthorizationServerMetadataSchema.safeParse(json);
      if (!parsed.success) {
        problems.push(`${url.href}: not valid authorization server metadata`);
        continue;
      }
      if (
        parsed.data.issuer !== issuer.href &&
        parsed.data.issuer !== issuer.href.replace(/\/$/u, "")
      ) {
        throw new Error(
          `The authorization server says its issuer is ${parsed.data.issuer}, not ${issuer.href}. Check LEGISLATION_NZ_OAUTH_ISSUER.`,
        );
      }
      return {
        ...parsed.data,
        response_types_supported: parsed.data.response_types_supported ?? ["code"],
      };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("The authorization server says"))
        throw error;
      problems.push(`${url.href}: unreachable`);
    }
  }
  throw new Error(`Could not discover the authorization server metadata (${problems.join("; ")}).`);
}

export interface JwtVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  /** Require the RFC 9068 "at+jwt" type header (rejects ID tokens and other JWTs). */
  readonly requireAtJwt?: boolean;
  /** This server's resource URL, stamped on verified tokens (RFC 8707 resource binding). */
  readonly resource: URL;
  /** Key source: a remote JWKS in production, a local key set in tests. */
  readonly keys: JWTVerifyGetKey;
  /**
   * Told why a token was refused (the error class and code, never the token), so an operator
   * can tell an attack or expired token from a key-set fetch failure after key rotation.
   */
  readonly onReject?: (reason: { readonly error: string; readonly code: string }) => void;
}

/** True if a URL is safe to fetch keys from: https, or http on a loopback host. */
export function isSecureKeyUrl(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

/**
 * Thrown in place of a request to the key set address during the back-off. It has its own code so
 * that the log tells these refusals from the failed fetch that caused them.
 */
class KeySetBackoff extends Error {
  override readonly name = "KeySetBackoff";
  readonly code = "key_set_backoff";
}

/**
 * Builds a key source from a JWKS URL. jose caches the key set and fetches it again when it is 10
 * minutes old, or for an unknown key once the cooldown has passed, and requests at the same moment
 * share one fetch. Added here: after a fetch fails, nothing is sent to the address for
 * KEY_SET_BACKOFF_MS. Until then jose still verifies tokens from a cached key set under 10 minutes
 * old, and a token that needs a fetch is refused with KeySetBackoff.
 */
export function remoteKeys(jwksUrl: URL): JWTVerifyGetKey {
  /** A request to the key set address has started, and its outcome is not yet recorded. */
  let fetching = false;
  /** When the last request to the key set address was seen to have failed, until one works. */
  let failedAt: number | undefined;
  const keySet = createRemoteJWKSet(jwksUrl, {
    timeoutDuration: DISCOVERY_TIMEOUT_MS,
    cooldownDuration: KEY_SET_COOLDOWN_MS,
    // jose makes every request to the key set address through this function.
    [customFetch]: (url, init) => {
      // Math.abs: a clock that is set back cannot stretch the back-off.
      if (failedAt !== undefined && Math.abs(Date.now() - failedAt) < KEY_SET_BACKOFF_MS) {
        throw new KeySetBackoff();
      }
      fetching = true;
      return fetch(url, init);
    },
  });
  return async (header, token) => {
    try {
      return await keySet(header, token);
    } finally {
      // A fetch has ended once jose reports none in flight. It worked if jose is now in its
      // cooldown, which only a fetch that worked starts. The lookups that waited for a fetch get
      // here in the same turn of the event loop as the failure, so a request that starts a lookup in
      // a later turn finds the back-off already recorded.
      if (fetching && !keySet.reloading) {
        fetching = false;
        failedAt = keySet.coolingDown ? undefined : Date.now();
      }
    }
  };
}

const invalid = (message: string): OAuthError =>
  new OAuthError(OAuthErrorCode.InvalidToken, message);

/**
 * Verifies signed JWT access tokens. The verified subject is returned in `extra.subject`; the
 * app checks it against the allowed subjects (so a valid token for another user gets 403).
 */
export function createJwtVerifier(options: JwtVerifierOptions): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, options.keys, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: ALGORITHMS,
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
          maxTokenAge: MAX_TOKEN_AGE,
          requiredClaims: ["exp", "sub", "iat"],
          ...(options.requireAtJwt === true ? { typ: "at+jwt" } : {}),
        }));
        // RFC 7519 section 4.1.4: the current time must be before exp. For an exp in whole
        // seconds this is jose's own test with no tolerance: the token is refused from the first
        // millisecond of that second. The clock is not rounded down as jose rounds it, so an exp
        // with a fraction is refused from that instant, not at the end of its second. An exp that
        // is not a number fails this test too.
        if (!(Date.now() / 1000 < Number(payload.exp))) {
          throw new joseErrors.JWTExpired(
            '"exp" claim timestamp check failed',
            payload,
            "exp",
            "check_failed",
          );
        }
      } catch (error) {
        options.onReject?.({
          error: error instanceof Error ? error.name : "unknown",
          code:
            error instanceof joseErrors.JOSEError || error instanceof KeySetBackoff
              ? error.code
              : error instanceof Error
                ? "error"
                : "unknown",
        });
        if (error instanceof joseErrors.JWTExpired) throw invalid("The access token has expired.");
        throw invalid("The access token is not valid for this server.");
      }
      const subject = payload.sub;
      if (typeof subject !== "string" || subject === "") {
        options.onReject?.({ error: "JWTClaimValidationFailed", code: "missing_sub" });
        throw invalid("The access token is not valid for this server.");
      }
      const scopeClaim = payload["scope"];
      const scpClaim = payload["scp"];
      const scopes =
        typeof scopeClaim === "string"
          ? scopeClaim.split(" ").filter((s) => s !== "")
          : Array.isArray(scpClaim)
            ? scpClaim.filter((s): s is string => typeof s === "string")
            : [];
      // The client identifier: client_id (RFC 9068) or azp (OIDC), else the subject.
      const clientId =
        [payload["client_id"], payload["azp"]].find((c): c is string => typeof c === "string") ??
        subject;
      return {
        token,
        clientId,
        scopes,
        expiresAt: Number(payload.exp),
        // The audience check above binds the token to this server.
        resource: options.resource,
        extra: { subject },
      };
    },
  };
}
