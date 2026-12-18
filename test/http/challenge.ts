// The answer a refused access token must get: 401 and a Bearer challenge (RFC 6750, RFC 9728).
import { expect } from "vitest";

/** What the verifier says about any token it refuses, other than an expired one. */
export const NOT_VALID = "The access token is not valid for this server.";

/**
 * Asserts a 401 whose WWW-Authenticate header says invalid_token, gives `description` as the
 * reason and points at the protected-resource metadata.
 */
export function expectInvalidToken(response: Response | undefined, description: string): void {
  expect(response?.status).toBe(401);
  const challenge = response?.headers.get("www-authenticate") ?? "";
  expect(challenge).toMatch(/^Bearer /u);
  expect(challenge).toContain('error="invalid_token"');
  expect(challenge).toContain(`error_description="${description}"`);
  expect(challenge).toContain(
    'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
  );
}
