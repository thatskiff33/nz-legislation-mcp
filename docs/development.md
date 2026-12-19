# Development

## Prerequisites

- Node.js 22 or later (`.nvmrc` pins the minimum).
- pnpm, via Corepack: `corepack enable` (the exact version is pinned in `package.json`). The `pnpm` command must be on your `PATH`, because `pnpm check` calls `pnpm` for each step; `corepack pnpm check` alone is not enough.

## Platforms

`pnpm check` passes on Linux and Windows (macOS is expected to behave as Linux). A few tests need POSIX features (file permission bits, `/dev/null`, `mkfifo`) and are skipped on Windows. The key-file rules they exercise are also covered by platform-independent tests, so coverage stays at 100% on Windows; the non-blocking FIFO open is covered only on POSIX. The 100% coverage gate is enforced in CI, which runs on Linux.

## Commands

| Command             | What it does                                                                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`      | Install dependencies. Refuses packages younger than 14 days and blocks install scripts.                                                              |
| `pnpm check`        | The main CI check: typecheck, lint, format check, dead-code check (knip), tests with 100% coverage, build.                                           |
| `pnpm check:static` | The static part of `pnpm check`: typecheck, lint, format check and dead-code check (knip).                                                           |
| `pnpm test`         | Tests with coverage.                                                                                                                                 |
| `pnpm test:watch`   | Tests in watch mode.                                                                                                                                 |
| `pnpm format`       | Format all files with Prettier.                                                                                                                      |
| `pnpm build`        | Compile `src/` to `dist/`.                                                                                                                           |
| `pnpm generate`     | Regenerate the generated files (client docs, plugin, bundle and registry manifests, and the snapshot of the MCP lists) after changing their sources. |

## Snapshot of the MCP lists

`spec/mcp-lists.json` holds what the server answers to `tools/list`, `resources/list`, `resources/templates/list` and `prompts/list`, including the JSON Schemas the SDK writes from the zod schemas. `test/generated.test.ts` compares it with a running server, so a change to what the server lists for a tool, a resource template or a prompt (names, titles, descriptions, schemas, annotations, template addresses, prompt arguments), or an SDK update that writes the schemas differently, fails `pnpm check` until you run `pnpm generate` and commit the result; read the diff before you do. What a tool does and the text a prompt returns are not in the lists. See `spec/README.md`.

## Toolchain notes

- TypeScript is pinned to 6.0.x (`~6.0.3`) because `typescript-eslint` supports TypeScript below 6.1 only (its peer range is `>=4.8.4 <6.1.0`). Dependabot ignores TypeScript major updates.
- `@types/node` tracks the minimum supported Node line (22).
- Supply-chain settings live in `pnpm-workspace.yaml`: `minimumReleaseAge` (14 days) and `strictDepBuilds` (install scripts fail unless allowed per package). No advisory is excepted from `pnpm audit` or from the dependency review.
- Runtime dependencies (`dependencies` in `package.json`) are pinned to exact versions, the ones the lockfile resolves (owner decision, 19 December 2026, issue #127). npm reads `package.json`, not the lockfile, when someone installs the published package, so the pins are what give npm users the direct dependencies that CI tested. `test/release.test.ts` fails on a range, on a version that differs from the lockfile, on any optional, peer or bundled dependency, and on a pnpm `overrides`, `packageExtensions` or `patchedDependencies` entry or a pnpmfile (each would change what CI tests but not what npm users install). To update one, change the version in `package.json` and run `pnpm install`. A dependency fix reaches npm users only through a new release of this package. pnpm's 14-day minimum release age applies to a pin too, unless excepted under the security fix fast path (issue #132): on 20 December 2026, pinning `jose` 6.3.1 (published on 8 December 2026, UTC) made `pnpm install` fail with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`. Development dependencies stay as ranges.
- A Dependabot pull request for a runtime dependency is titled `fix(deps): ...` (`prefix` in `.github/dependabot.yml`; development dependencies keep `build(deps)`), so merging it puts the update under "Bug Fixes" in the changelog and in the next release. Each runtime update is therefore a patch release candidate; it reaches npm users only when a release that includes it is published to npm (PUBLISHING.md).
- What the pins fix, as checked on 19 December 2026: the whole production tree of a standalone npm install, because the SDK pins `@modelcontextprotocol/core` exactly and `jose`, `sax` and `zod` have no dependencies. What they do not fix: anything a dependency asks for by range. Today that is the `zod` the SDK asks for (`^4.2.0`): npm gave it our pinned `zod` in that install, and the project's copy when the package was installed inside a test project that depended on `zod` 4.2.0. When updating the SDK, pack the package, install it with npm in an empty folder and read `npm ls --all --omit=dev` (SDK 2.5.0 and 2.6.0 add `@opentelemetry/api` by range).

## Embedding the server

The package entry (`src/index.ts`) exports `createServer`, which takes the dependencies the tools use (`ToolDeps` in `src/tools/shared.ts`). `src/main.ts` (`buildDeps`) shows how the command builds them.

- `now` is required: a function returning the current time in milliseconds since the epoch. The tools use it for the time a provision was rendered and for the age of a cached result, so it must be the clock that the client and both caches use. `buildDeps` passes `Date.now`, and builds the client and the caches without a clock, so each uses its default, which is also `Date.now`. To use another clock, give the same function to all four: `ToolDeps.now`, the client's `now` option, and the `now` argument of `createResponseCache` and `createTextCache`.
- `cacheLifetimes` is optional. Pass the lifetimes the caches use so that the server instructions state them; leave it out when there is no cache.
- `list_versions` results have a `notes` field (an array of strings, empty when there is nothing to say), like the other tools.

The exact runtime pins (above) mean a host can end up with two copies of a package where ranges would share one: a host on a newer SDK gets a nested SDK 2.4.0, and a host on another `zod` 4.x can get two `zod` copies. On 19 December 2026 this was checked over stdio with hosts on `zod` 4.6.7, 4.2.0, 4.1.13 and 3.25.76, and on SDK 2.6.0: in each case the server's lists equalled `spec/mcp-lists.json`, and input validation, a tool call and a prompt worked.

## Continuous integration

All workflows pin actions to full commit SHAs and default to read-only permissions.

- `ci.yml`: the tests (with the 100% coverage gate) on Node 22 and 24, plus `pnpm check:static` and the build on Node 22 (together, `pnpm check`); `pnpm audit` from the lockfile; and a Claude Desktop bundle build.
- `container.yml`: on pull requests that touch the image, builds and scans it with Trivy; when called by `release.yml`, publishes the signed image.
- `release.yml`: release-please and publishing (npm, bundle, container). Off until the owner sets `RELEASE_ENABLED`; see PUBLISHING.md.
- `codeql.yml`: CodeQL security-extended queries for TypeScript and workflow files.
- `scorecard.yml`: OpenSSF Scorecard.
- `dependency-review.yml`: blocks vulnerable or non-permissively licensed new dependencies.
- `secret-scan.yml`: gitleaks over full history.
- `dependabot.yml`: weekly grouped updates with a 14-day cooldown.
