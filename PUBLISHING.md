# Publishing a release

Releases are prepared automatically. Merging the release pull request is the decision to
release. The publishing jobs then wait 30 minutes on the `release` environment, so a mistaken
run can be cancelled from the Actions page before anything leaves GitHub.

## How a release works

1. Every merge to `main` updates a release pull request opened by release-please. It holds the
   next version number (from the conventional commit types since the last release) and the
   changelog. The version is set in `package.json` and in every generated manifest
   (`server.json`, the Claude Code plugin and the Claude Desktop bundle). A test checks that
   none is missed.
2. Merging the release pull request creates the Git tag and a **draft** GitHub release. The tag
   is public at once; the GitHub release is not visible until step 4.
3. Build, then publish:
   - `pack` (no publishing rights) runs `pnpm check` and packs the npm tarball. No new step or
     tool starts after packing other than the artifact upload. The tarball's name and SHA-256
     are passed to later jobs as job outputs, which no later job can change, and printed in the
     job summary.
   - `container-scan` (no publishing rights) starts at the same time as `pack`. It builds the
     container image from the release tag for `linux/amd64` and `linux/arm64`, each on its own
     native runner, and scans each with Trivy, using the same Trivy version, checksum check and
     settings as the scan in the publishing job (a test compares the two). Every Trivy scan
     downloads its vulnerability database in its own job; none restores one from the Actions
     cache. It pushes nothing to a registry and uploads no artifact. It does not use the
     `release` environment, so it runs before that environment's gates, and its result is on
     the workflow run page before any publishing job asks to start. npm, the bundle and the
     container each need it: if either architecture fails to build or fails its scan, none of
     them starts and nothing is published (#136; added on 19 December 2026 and not yet run in a
     release).
   - `bundle-build` (no publishing rights) verifies the tarball against that checksum and builds
     the Claude Desktop bundle from it with the standard `zip` command: no third-party tool runs
     in a release. It cannot change what npm publishes: tampering with the tarball artifact fails
     the checksum check and stops the release.
   - The publishing jobs then wait out the `release` environment's 30-minute timer: npm, the
     bundle, the two container builds and, once those finish, the container merge (which waits
     again). Cancelling the workflow run during a wait stops the release before that job
     publishes. The npm and bundle jobs install nothing, run no project tooling, and
     verify every file against the job-output checksums before using it:
     - npm: publishes the checked tarball with provenance, using trusted publishing (no npm
       token is stored).
     - Claude Desktop bundle: attached to the draft GitHub release with SHA-256 checksums.
     - Container: each architecture (`linux/amd64`, `linux/arm64`) is built from the release tag
       on its own native runner (inside BuildKit, without access to the publishing credentials),
       scanned, and pushed by digest with an SBOM and provenance. This is a second build and a
       second scan: the images `container-scan` built are not kept, so the image that is pushed
       is scanned just before its push. A merge job then installs cosign, tags the
       multi-architecture image on `ghcr.io/thatskiff33/nz-legislation-mcp` and signs it with
       cosign (keyless). The digests are printed in the job summaries.
4. `publish-release` publishes the draft GitHub release once npm, the bundle and the container
   have all succeeded.
5. After npm has the new version, publish to the MCP Registry by hand (see below).

The Claude Code plugin is served straight from this repository, so it updates when `main`
changes. It runs a pinned `npx -y nz-legislation-mcp@<version>`, so it only works once that
version is on npm. release-please cannot edit part of a string, so a small job
(`scripts/sync-release-files.mjs`) updates the pin in each release pull request.

## Known limits

- A `.mcpb` bundle is a zip archive with `manifest.json` at its root, so `scripts/build-mcpb.sh`
  builds it with `zip`, leaving out the same files the official `@anthropic-ai/mcpb` CLI does.
  The CLI itself (2.1.2, pinned, install scripts disabled) never runs in a release, because its
  dependency tree has open audit findings and is resolved fresh by `npx`. It runs only in CI's
  `claude desktop bundle` job, which publishes nothing: `scripts/check-mcpb.sh` validates the
  manifest with it and checks that our bundle has the same files and permissions as `mcpb pack`
  would produce (#37). Install the 1.0.1 bundle in Claude Desktop by hand (#11) to confirm it
  end to end; no result is recorded yet.

## If a release fails part-way

The GitHub release stays a draft until npm, the bundle and the container are all out, so no
half-finished GitHub release is shown. npm, the bundle and the container wait for the bundle
build and for `container-scan`, so a failed build, bundle or container scan stops everything
before anything is published.

**Keep the tag.** release-please finds the previous release by its tag. Deleting the tag makes it
rebuild the changelog from the whole history. (This, and the skipped version number below, come
from reading release-please 17.6.0's code, and were confirmed on 1.0.1: the v1.0.0 tag was
kept, the next release was 1.0.1, and its changelog listed only the changes since v1.0.0 (#77).)

Each publishing job waits on its own timer, so a cancelled run may have published some jobs
already. Use the second case below if npm published, even if another job failed or was
cancelled.

Where this section says to re-run, use "Re-run failed jobs" on the workflow run, not "Re-run all
jobs". GitHub re-runs the failed jobs and the jobs that depend on them, with the same commit and
ref; the jobs that are not re-run keep their outputs, such as the tag and the checksums. "Re-run
all jobs" would run `release-please` again on the same commit. We expect it then to report no new
release, so that every later job is skipped, but this has not been tested.

- **Build, bundle or `container-scan` failed, or the run was cancelled before any publishing job
  ran:** nothing was published.
  - If re-running the failed jobs from the workflow run can fix it, do that. That can fix a
    `container-scan` that failed on a download or a runner. Do not expect it to fix one that
    failed on a vulnerability finding: a re-run scans the same source. Use the next step (the
    fix may be, for example, a newer base image digest in the `Dockerfile`).
  - Otherwise, delete only the draft release (`gh release delete <tag>`, without
    `--cleanup-tag`), fix the problem on `main`, and release again. The next release pull
    request is for the next version; the failed version number is skipped.
- **npm published, but a later job failed or was cancelled:** npm versions cannot be reused.
  Re-run the failed jobs from the workflow run; the bundle upload replaces any partly uploaded assets.
  - If a re-run is not possible, download the `npm-tarball` and `desktop-bundle` artifacts from
    the run.
  - Check each file against the SHA-256 printed in the `pack` and `bundle-build` job summaries.
  - Write `SHA256SUMS` for the two files, attach the bundle and `SHA256SUMS` to the draft, then
    publish it (`gh release edit <tag> --draft=false`).
- **A container build failed, or the merge was cancelled:** the image built by any finished leg
  is already in the registry by digest, but untagged and unsigned, so nothing points users at it.
  Re-run the failed jobs (each leg replaces its digest record; the merge checks there are exactly
  two). If the release is abandoned, delete the untagged versions from the package's page on
  GitHub.
  - The scan inside a container build can still fail after `container-scan` passed in the same
    run, for example on a finding added to Trivy's vulnerability database during the wait (the
    publishing scan downloads the database again after the wait). npm and the bundle may then
    already be out (the second case above). A re-run repeats the scan. If the finding is real,
    that version has no image, as happened to 1.0.2 on 10 November 2026 UTC (11 November NZ
    time; #99): fix it on `main` and release again.

## One-time setup (before the first release)

Do these in order. Each one is an outward-facing change, made by a maintainer or with the
owner's approval.

Status on 7 November 2026: all seven steps are done (#53, #11), and 1.0.1 is the first published
release. The step 4 Publishing access setting is as reported by the owner.

1. Release App: release-please and the plugin-pin job write with a dedicated GitHub App, not
   the workflow's own token. Only the App may then create release tags (step 5), and the release
   pull requests and commits it makes start CI like any other.
   - Your GitHub settings, Developer settings, GitHub Apps, New GitHub App: any name (for
     example `nz-legislation-mcp-release`), the repository URL as the homepage, Webhook
     "Active" unticked, repository permissions Contents read and write and Pull requests read
     and write (Metadata read-only is added automatically), installable only on this account.
   - Install it on this repository only.
   - Repository settings, Environments: create `release-pr` with no reviewers, limited to the
     `main` branch. In it, add the App's client ID as the environment variable
     `RELEASE_APP_CLIENT_ID` and a newly generated private key as the environment secret
     `RELEASE_APP_PRIVATE_KEY`. Keeping the key in this environment (not as a repository
     secret) means only the release jobs on `main` can read it, never a branch or pull request.
     Delete the downloaded `.pem` file once it is stored.
   - To rotate the key: generate a new one on the App's page, replace the environment secret,
     then delete the old key on the App's page.
   - The workflow token stays read-only for these jobs, so "Allow GitHub Actions to create and
     approve pull requests" is not needed.
2. Repository settings, Environments: create `release`, limited to the `main` branch and `v*`
   tags, with no required reviewers and a 30-minute wait timer (owner decision, 7 November 2026).
   "Allow administrators to bypass configured protection rules" is off (set by the agent on 7
   November 2026 under the owner's approval for the release settings, so the timer binds
   everyone). The timer is the cancel window. An agent may merge the release pull request once its CI is
   green and an independent review has signed off (AGENTS.md).
3. npm: sign in to the account that will own `nz-legislation-mcp` and turn on two-factor
   authentication for authorisation and writes.
4. npm trusted publisher. npm only accepts one for a package that already exists ("The package
   you're configuring must already exist on the npm registry", `npm trust` documentation), so:
   - Claim the name with a placeholder that holds a README and no code: from a folder outside
     this repository, `npm publish --access public --tag placeholder` for version
     `0.0.0-placeholder.0`, approving the two-factor prompt in the browser. On 6 November 2026
     the registry also showed a `0.0.0-stage` holding version, created a few minutes before the
     placeholder appeared (observed; cause to confirm). Deprecate both (`npm deprecate`), saying they have no
     code. Once the first release is live from CI, remove the `placeholder` dist-tag
     (`npm dist-tag rm nz-legislation-mcp placeholder`), then unpublish both versions
     (`npm unpublish nz-legislation-mcp@<version>`, naming each version), so only real releases
     remain. Unpublishing is limited by npm's
     [unpublish policy](https://docs.npmjs.com/policies/unpublish), which adds conditions once a
     package is more than 72 hours old. Done on 7 November 2026: the public registry (read at about
     00:09 UTC) lists only 1.0.1, with the single dist-tag `latest` (#11). npm keeps the removed
     version numbers in the package's `time` history, and they cannot be reused.
   - Add the trusted publisher (npm 11.15.0 or later), or use the package's settings page on
     npmjs.com with the same owner, repository, workflow and environment:

     ```sh
     npm trust github nz-legislation-mcp --file release.yml --repo thatskiff33/nz-legislation-mcp --env release --allow-publish
     ```

     Then `npm logout`, so no npm credential stays on the computer.

   - A new trusted publisher must complete a successful publish within 2 days or it expires,
     so add it shortly before releasing. If it expires, remove it (`npm trust list`, then
     `npm trust revoke --id <id>`) and add it again.
   - Trusted publishing needs npm 11.5.1 or later (the workflow publishes with Node 24's npm).
   - After the first release publishes from CI: the package's settings, Publishing access,
     "Require two-factor authentication and disallow bypass 2fa tokens (recommended)" (npm's
     wording on 7 November 2026, as reported by the owner; earlier versions of this guide said
     "disallow tokens"). Reported set by the owner on 7 November 2026; the agent could not view
     the setting (#11).
5. Repository settings, Rules, New tag ruleset: target tags matching `v*`, enforcement
   active, rules "Restrict creations", "Restrict updates" and "Restrict deletions", and add the
   release App (step 1) as the only bypass actor, with bypass mode "Always allow" ("For pull requests only" would block tag creation). Release tags can then only be created with the
   App's key (held only by the release jobs on `main`) and never moved or deleted. GitHub Actions itself cannot be a bypass actor,
   which is why the App is needed (#53). On the first release, check that the tag appears
   before the draft release and that the `pack` job checks it out; record the result on #53.
6. Only when steps 1 to 5 are done: Repository settings, Secrets and variables, Actions,
   Variables: set `RELEASE_ENABLED` to `true`. Until then the release workflow does nothing.
   This matters because GitHub creates a missing environment automatically, with no
   protection, the first time a job uses it.
7. GitHub Container Registry: after the first image is pushed, set the package's visibility to
   public and link it to this repository. After the 1.0.1 release (7 November 2026 NZ time; 6 November UTC)
   the package was already public and linked to this repository; no change was needed.

## MCP Registry (manual, after npm)

The registry checks that the npm package belongs to this server through the `mcpName` field in
`package.json`, so publish to npm first.

1. Install the official `mcp-publisher` CLI from the
   [registry releases](https://github.com/modelcontextprotocol/registry/releases) and check its
   checksum.
2. From a clean checkout of the release tag: `mcp-publisher login github`, then
   `mcp-publisher publish`. It reads `server.json`.
3. Check the listing at `https://registry.modelcontextprotocol.io/v0/servers?search=nz-legislation-mcp`.

## Checks before merging the release pull request

- The release pull request's changelog reads correctly.
- CI is green on the release commit, including the "pin the Claude Code plugin" commit. Both
  are pushed by the release App, so CI starts on its own and `main`'s required checks apply.
- `docs/clients.md` and the README quick start still match the release.
- The release pull request includes the "pin the Claude Code plugin" commit (the
  `sync-release-pr` job adds it a minute or so after release-please updates the pull request).
  If it is merged without it, the tag and a draft GitHub release are still created, but the
  `pack` job fails its pin check and nothing is published. Fix the pin on `main` and release
  again, keeping the tag (see "If a release fails part-way").
