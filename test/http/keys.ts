// Test signing keys and token minting (real JWTs, local key set).
import {
  createLocalJWKSet,
  exportJWK,
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type JWK,
  type JWTVerifyGetKey,
} from "jose";

export const ISSUER = "https://auth.example.com/";
export const RESOURCE = "https://mcp.example.com/mcp";
export const SUBJECT = "user-key-holder";

/** Signs the signing input of a token (its header and claims segments). */
type Signer = (input: Uint8Array) => Uint8Array | Promise<Uint8Array>;

export interface TestKeys {
  readonly keys: JWTVerifyGetKey;
  /** The public key as a key set (JWKS) address publishes it. */
  readonly jwks: { readonly keys: JWK[] };
  /** The public key as PEM text: what an algorithm-confusion attack uses as an HMAC secret. */
  readonly publicPem: string;
  /**
   * Mints a token. Claims given are used as-is (even odd types, e.g. an array `sub`);
   * iss, aud and sub default to the test values, and iat to now.
   */
  readonly mint: (
    claims?: Record<string, unknown>,
    options?: { expiresIn?: string | number; alg?: string; typ?: string; kid?: string },
  ) => Promise<string>;
  /** Signs with the private key and the given hash (ES256 is ECDSA with SHA-256). */
  readonly ecdsa: (hash: "SHA-256" | "SHA-384") => Signer;
}

export async function testKeys(): Promise<TestKeys> {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const mint: TestKeys["mint"] = (claims = {}, options = {}) => {
    const payload = {
      scope: "mcp",
      iss: ISSUER,
      aud: RESOURCE,
      sub: SUBJECT,
      iat: Math.floor(Date.now() / 1000),
      ...claims,
    };
    const header = {
      alg: options.alg ?? "ES256",
      kid: options.kid ?? "k1",
      ...(options.typ === undefined ? {} : { typ: options.typ }),
    };
    return new SignJWT(payload)
      .setProtectedHeader(header)
      .setExpirationTime(options.expiresIn ?? "5m")
      .sign(privateKey);
  };
  const ecdsa: TestKeys["ecdsa"] = (hash) => async (input) =>
    new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash }, privateKey, input));
  return { keys, jwks: { keys: [jwk] }, publicPem: await exportSPKI(publicKey), mint, ecdsa };
}

const segment = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * Assembles a token by hand, for tokens jose's own signer refuses to produce: the claims of
 * `token` (less any named in `drop`) under another `header`, with the signature `sign` returns.
 */
export async function resign(
  token: string,
  header: Record<string, unknown>,
  sign: Signer,
  drop: readonly string[] = [],
): Promise<string> {
  const claims = JSON.parse(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString(),
  ) as Record<string, unknown>;
  const kept = Object.fromEntries(Object.entries(claims).filter(([name]) => !drop.includes(name)));
  const input = `${segment(header)}.${segment(kept)}`;
  return `${input}.${Buffer.from(await sign(Buffer.from(input))).toString("base64url")}`;
}
