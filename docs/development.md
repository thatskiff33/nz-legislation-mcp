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
- `scheduled-security.yml`: every day, `pnpm audit` on `main`, a Trivy scan of the newest published container image, and a check that every published image tag is signed by the release; opens an issue when a check does not pass. See "Scheduled security checks".
- `dependabot.yml`: weekly grouped updates with a 14-day cooldown. The cooldown delays version updates only; Dependabot security updates are not delayed by it (see "Security fix fast path").

## Scheduled security checks

`pnpm audit` and the image scan otherwise run only when someone pushes, opens a pull request or releases, so nothing looked again at a release once it was out (issue #132). `.github/workflows/scheduled-security.yml` does, every day at 17:43 UTC, and when started by hand from the Actions page.

- Dependency audit: the same job as CI's `dependency audit` (`pnpm audit --audit-level moderate` on the lockfile), run on the newest commit of `main`.
- Image scan: the image that the `latest` tag of `ghcr.io/thatskiff33/nz-legislation-mcp` points to when the job runs, read from the registry without credentials. The tag is resolved to a digest for `linux/amd64` and for `linux/arm64`, and each is scanned with the Trivy version, checksums and settings of the release scan in `container.yml`: fixable high and critical findings fail the job. The job summary records the digests scanned.
- Signatures: every tag of the published image must point to an image that `container.yml`, run from `main`, signed (owner decision, 19 December 2026, #135). The job lists the tags from the registry without credentials (an anonymous pull token, passed from one request to the next through a pipe and never stored or printed), and fails if the list has more than one page. Tags named like `sha256-<digest>`, with or without `.sig`, `.att` or `.sbom`, hold signatures and attestations and are skipped. Every release version tag (for example `1.1.0` and `1.1`) and `latest` is resolved to its index digest and verified with the command in `docs/self-hosting.md`, using cosign 3.1.6 (which fixes GHSA-8984-84r5-8mvx in `cosign verify`), installed from its GitHub release and checked against a pinned SHA-256. Each verification is tried up to 3 times, because Sigstore's trust data downloads can fail for a moment. The job fails if the list cannot be read, there is no `latest`, there is any other tag, a tag cannot be resolved, or a verification still fails. The job summary lists each tag, its digest and the result; the names of unexpected tags are not printed, only their number. This is detection, not prevention: a tag moved by anything other than the release is found within a day, and users are still told to verify and pin a digest.
- Report: when a check does not pass on `main` (a failure, a timeout or a cancelled job), a fourth job opens an issue titled "Scheduled security checks failed", labelled `security`, or adds a comment to that issue if it is already open. It finds the issue by that exact title and by its author, the workflow's own token (`github-actions[bot]`). The text is fixed wording, the address of the run and the result of each check. Findings are not copied into the issue, because an outsider can influence what an advisory, a scan result or a tag name says; read them in the run's job logs. A new issue must carry the `security` label (GitHub drops labels without an error when the token cannot set them), or the job fails. Close the issue once a run passes.

`test/scheduled-security.test.ts` fails `pnpm check` if the audit job stops matching CI's, if the scan's Trivy version, checksums or settings stop matching the release's, if a job or step gains a condition or a variable that could switch a check off, if the signature check's cosign is older than 3.1.6 or its identity and issuer differ from `docs/self-hosting.md`, or if the report job is given more than the workflow token and the three job results. `test/supply-chain.test.ts` checks that every action in every workflow is pinned by commit SHA.

What GitHub's documentation says about scheduled workflows (read 19 December 2026):

- They run from the default branch only, on its newest commit. A change to this workflow takes effect once it is on `main`. A run started by hand on another branch runs the checks but opens no issue.
- A run can start late when GitHub Actions is busy, most of all at the start of an hour, and under enough load can be dropped. That is why the time is off the hour. Nothing reports a run that never started.
- In a public repository, scheduled workflows are turned off when the repository has had no activity for 60 days. This applies to the CodeQL and Scorecard schedules too. Turn the workflow back on from its page under Actions.

Status on 19 December 2026: the workflow has not yet run on GitHub. `latest` is 1.0.1, built on the old base image, and a local run of the same scan found 5 fixable high findings and no critical ones in each architecture's image (issue #99). The image scan is therefore expected to fail, and to open the issue, until a release built on the new base image is published.

Status on 20 December 2026: a local run of the signature check's script with cosign 3.1.6 found the tags `1.0.1`, `1.0` and `latest`, all pointing to one digest (`sha256:193250789a18...`), and verified each; five `sha256-*` tags were skipped. The same run with `release.yml` in the identity failed, as it should.

## Security fix fast path

Use this for a vulnerability that affects people who use this server: one in our own code, in a runtime dependency as this server uses it, or in the published container image. Anything else (for example a development-only dependency) takes the normal path, including the 14-day wait: its pull request stays red until the fixing version is old enough. There is no fixed target time: a fix is released as soon as practicable (owner decision, 19 December 2026; SECURITY.md).

The facts the steps rest on, checked on 19 December 2026:

- Dependabot's `cooldown` "is only available for _version_ updates, not _security_ updates" (GitHub's options reference). Dependabot security updates are on for this repository (turned on 19 December 2026, as reported in the working session; the agent's token cannot read the setting). GitHub's documentation says a security update moves a dependency "to the minimum version that includes the patch". The two pages read (the options reference and "About Dependabot security updates") give no minimum age for that version.
- pnpm's 14-day wait (`minimumReleaseAge: 20160`) does apply to such a version. Tested with pnpm 11.27.1 in a copy of this repository whose lockfile named a version published 5 days earlier: `pnpm install --frozen-lockfile` failed with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`, because the install checks every lockfile entry against the setting again (pnpm's documentation of `trustLockfile` describes that check). Listing that exact version under `minimumReleaseAgeExclude` (`name@version`, which pnpm's documentation lists as added in 10.19.0) let the install pass. An entry for another version of the same package did not.
- It follows that a pull request that moves to a fixing version younger than 14 days, Dependabot's included, fails every CI job that installs (`check`, `claude desktop bundle`, `npm publish dry run`, and the image build) until the version is 14 days old or is waived as below. The `dependency audit` job does not install, so it is not affected. This has not yet been seen in CI here, and whether Dependabot can always write the lockfile for such an update has not been tested.

Steps:

1. Record it on an issue labelled `security`: the advisory identifier (GHSA or CVE), what is affected and the fixing version. Details that are not yet public (a private report, a flaw in our own code) stay in a draft GitHub security advisory, not in the issue or the pull request (SECURITY.md).
2. Make the fix on a branch, one pull request for the issue. For a dependency, move to the lowest version that fixes the vulnerability (a Dependabot security update does this). For the image, update the base image digest in the `Dockerfile`, or the dependency. Give the pull request a `fix` title with the advisory identifier in it (for example `fix(deps): move example-package to 1.2.3 (GHSA-xxxx-xxxx-xxxx)`): the squash commit takes the title, release-please proposes a release for a `fix` commit (its documentation says a `build` or `chore` commit does not start one), and the release notes then name the advisory. Dependabot titles runtime dependency updates `fix(deps): ...` (`prefix` in `.github/dependabot.yml`, which GitHub's options reference says also applies to security update pull requests); retitle a pull request it opened if its title is different, and add the identifier.
   - A vulnerable transitive dependency (one that a runtime dependency asks for) cannot be forced to a fixed version here: `test/release.test.ts` refuses pnpm `overrides` (issue #127), because an override would change what CI tests but not what npm users install. The fix waits for a release of the dependency that asks for it, or needs an owner decision.
3. Waive the 14-day wait only if the install refuses the fixing version, and only for that version. The implementing agent decides the waiver, under the stricter review in step 4, and records it on the fix issue (owner decision, 20 December 2026, #132). Read what changed in that version first: the wait is the protection against a compromised release, and the waiver removes it for this one version. Then add one entry to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, with this line directly above it:

   ```yaml
   minimumReleaseAgeExclude:
     # Waiver: GHSA-xxxx-xxxx-xxxx, issue #123, published 2026-12-14, remove by 2026-12-29.
     - example-package@1.2.3
   ```

   - The entry is one package at one exact version. Never a bare name, a pattern, a range or a list of versions, and never a change to `minimumReleaseAge` itself. If the fixing version needs another version that is also too new, that version gets its own entry and line.
   - "published" is the day the registry says the version was published (UTC). "remove by" is at most 15 days later: 14 full days, rounded up to the end of the day.
   - Write the same on the issue: advisory, package and version, both dates.
   - `test/supply-chain.test.ts` fails `pnpm check` on an entry that breaks these rules. It cannot check the dates against the registry, so the reviewer does.
   - Nothing changes in `.github/dependabot.yml`: its cooldown does not delay security updates.
   - If Dependabot opened the pull request, pushing the waiver to its branch stops Dependabot rebasing it ("By default, Dependabot will stop rebasing a pull request once extra commits have been pushed to it", GitHub's documentation, read 20 December 2026). Keep the branch up to date by hand from then on.

4. Review as for any change: an independent review signs off, CI is green and the owner approves the pull request on GitHub (AGENTS.md, rule 6). No check is skipped or loosened, and no advisory is excepted from the audit or the scan. For a waiver, the reviewer also checks from primary sources:
   - that the advisory in the GitHub Advisory Database names this package, and lists the waived version as the first patched version for the version line in use;
   - the publish date the registry gives;
   - the diff from the locked version (`npm diff --diff=<name>@<old> --diff=<name>@<new>`), and any dependency the new version adds.
5. Release it as a normal release (PUBLISHING.md): merge the fix, then the release pull request, and the owner approves the release run in the `release` environment (required since 19 December 2026, issue #131; two prompts per release, see PUBLISHING.md, "Two approvals per release"). It is a patch release unless `main` already holds an unreleased feature; either way it carries everything on `main` since the last release.
6. For the container image, the fix is that new release. A published image is never rebuilt, replaced or re-tagged in place: people may have pinned its digest, and its signature and provenance describe that build. Images of earlier releases stay as they are; SECURITY.md says which versions get fixes.
7. Tell users. The release notes carry the fix and name the advisory. For a flaw in this project's own code or release pipeline, the owner publishes a GitHub security advisory for this repository (an agent may draft it): the affected versions, the fixed version and what users should do. For a fix in a dependency or the base image, the release notes name the upstream advisory. Until the release is out, details that are not yet public are kept in the draft advisory and nowhere public (owner decision, 20 December 2026, #132).
8. Remove the waiver. Once the version is 14 days old, and no later than the "remove by" date, delete the entry and its line (and the `minimumReleaseAgeExclude` key, if it is then empty) in a small pull request. Before then the install would refuse the version again. An overdue waiver no longer changes what can be installed; it is removed to keep the file accurate. The issue stays open until the waiver is gone. Nothing fails by itself when a waiver is overdue, so the open issue is the reminder.
