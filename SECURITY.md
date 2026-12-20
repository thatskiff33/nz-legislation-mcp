# Security policy

## Supported versions

Security fixes go into the latest release of the current major version (now 1.x). The first published release is 1.0.1 (1.0.0 was tagged but never published).

## Reporting a vulnerability

Please report vulnerabilities privately using GitHub's
[private vulnerability reporting](https://github.com/thatskiff33/nz-legislation-mcp/security/advisories/new).
Do not open a public issue.

Include what you found, how to reproduce it, and the impact you expect. We aim to acknowledge reports promptly, normally within 5 New Zealand working days, and to agree a disclosure timeline with you.

## How fixes are released

A fix for a vulnerability that affects users of this server is released as soon as practicable. There is no fixed target time. It ships as a new release of the current major version: the npm package, the Claude Desktop bundle and the container image together. Releases made after #164 (expected to start at 1.1.1) have Sigstore signatures and SLSA build provenance for the bundle and its `SHA256SUMS` on the GitHub release; the README's "Bundle verification" section shows how to check them. Releases without them have a checksum only. A published container image is never rebuilt or replaced in place, so the fix for an image is the next release's image. The steps are in [docs/development.md](docs/development.md), "Security fix fast path".

A workflow (`.github/workflows/scheduled-security.yml`) is scheduled to run every day. It checks the dependencies locked on `main` against known advisories, scans the newest published container image for high and critical vulnerabilities that have a fix, and checks that every published image tag points to an image signed by this repository's release workflow. When a check does not pass, it opens an issue labelled `security`. Images of earlier releases are not scanned again. The npm package and the Claude Desktop bundle are not checked again. An npm install resolves the package's dependencies when it runs: from the first release after 1.0.2 the four runtime dependencies are exact versions, but what they ask for by a version range can resolve to a newer version than was tested (see "Client-side npx runs" in [docs/threat-model.md](docs/threat-model.md)).

Fixes are announced in the [release notes](https://github.com/thatskiff33/nz-legislation-mcp/releases). A vulnerability in this project's own code, or in its build and release pipeline, is announced in a [security advisory](https://github.com/thatskiff33/nz-legislation-mcp/security/advisories) on this repository once the fix is released. An agent may draft the advisory; only the owner publishes it. A fix for a vulnerability in a dependency or in the container base image is named in the release notes, with its GHSA or CVE identifier, and no separate advisory is written.

## Incidents

What happens, who does it and in what order when a release is bad or an account or token may be compromised is in [docs/incident-plan.md](docs/incident-plan.md). How to check that what you run came from this repository is in [docs/verify.md](docs/verify.md).

## Scope

In scope:

- Leaks of a user's Legislation API key (logs, errors, tool output, URLs, outbound requests to hosts other than the PCO's).
- Authentication or authorisation flaws in the HTTP transport (remote mode with OAuth, and local mode without it).
- Injection or parsing flaws (for example XML entity expansion, server-side request forgery).
- Supply-chain issues in our build and release pipeline.

Out of scope:

- The PCO Legislation API itself. Report those to the Parliamentary Counsel Office.
- Content of legislation returned by the API.

## Handling of API keys (design commitments)

The server never puts your key in a URL, never logs it or returns it in output, and sends it only to `api.legislation.govt.nz`, as the `X-Api-Key` header. Automated tests check these commitments: the key is redacted from log records and error messages in every common encoded form, it never appears in tool error output or in requests to `www.legislation.govt.nz`, and requests to the Legislation API and website go only to those fixed hosts, with redirects refused.

If you believe your key has been exposed, contact the Parliamentary Counsel Office to have it revoked or replaced.
