# Publishing a release

Releases are prepared automatically. Merging the release pull request starts a release but publishes
no package, bundle or image: each publishing job waits on the `release` environment until the owner
has approved it and a 30-minute timer has run (owner decision, 19 December 2026). The owner approves
twice in each release (see "Two approvals"). A waiting run can be cancelled, or its approval
rejected, from the Actions page before anything leaves GitHub. The merge does make the Git tag
public and moves the Claude Code plugin's pin on `main` to the new version, which is not on npm
until the approved `npm` job has run.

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
     them starts and nothing is published (#136; it first ran, and passed, in release 1.1.0, and
     again in 1.1.1).
   - `bundle-build` (no publishing rights) verifies the tarball against that checksum and builds
     the Claude Desktop bundle from it with the standard `zip` command: no third-party tool runs
     in a release. It cannot change what npm publishes: tampering with the tarball artifact fails
     the checksum check and stops the release.
   - The publishing jobs use the `release` environment: `npm`, `bundle` and `sign` in
     `release.yml`, and in `container.yml` the two `build` jobs (one for each architecture) and `merge`. Each
     waits there for the owner's approval and the 30-minute timer, and publishes nothing until
     both have passed (see "Approving the release run"). `merge` starts only when both builds
     have finished, so it reaches the gate after the others, with its own 30-minute timer, and
     needs a second approval. Cancelling the workflow run, or rejecting the approval, while a job
     waits stops that job before it publishes. The npm and
     bundle jobs install nothing, run no project tooling, and verify every file against the
     job-output checksums before using it (the sign job verifies them too, and installs only
     cosign):
     - npm: publishes the checked tarball with provenance, using trusted publishing (no npm
       token is stored).
     - Claude Desktop bundle: attached to the draft GitHub release with SHA-256 checksums.
     - Signatures (#164): `sign` checks the bundle and the tarball against the job outputs and
       writes `SHA256SUMS` exactly as the bundle job does. It installs cosign 3.1.6 from its
       GitHub release (checked against a pinned SHA-256), signs the bundle and `SHA256SUMS` with
       cosign (keyless, as `release.yml` on `main`), and checks each signature straight away.
       It then attests their SLSA build provenance with `actions/attest`, which stores the
       attestation in GitHub's attestation store. It is the only job with `attestations: write`,
       and it cannot write to the release (`contents: read`): it hands
       `nz-legislation-mcp.mcpb.sigstore.json`, `SHA256SUMS.sigstore.json` and
       `nz-legislation-mcp.intoto.jsonl` to `publish-release` as an artifact, with their SHA-256
       as job outputs. Signing writes to Sigstore's public transparency log and to GitHub's
       attestation store, and neither can be undone, so it waits for the same approval as npm and
       the bundle.
     - Container: each architecture (`linux/amd64`, `linux/arm64`) is built from the release tag
       on its own native runner (inside BuildKit, without access to the publishing credentials),
       scanned, and pushed by digest with an SBOM and provenance. This is a second build and a
       second scan: the images `container-scan` built are not kept, so the image that is pushed
       is scanned just before its push. A merge job then installs cosign (pinned to 3.1.6), tags
       the multi-architecture image on `ghcr.io/thatskiff33/nz-legislation-mcp` and signs it with
       cosign (keyless). It takes the two digests from the build jobs' outputs, which a later job
       cannot change, and stops before tagging unless both are set and the digest files the builds
       uploaded name exactly those two (#145). The digests are printed in the job summaries.
4. `publish-release` runs once npm, the bundle, the signatures and the container have all
   succeeded. It checks the three signature and provenance files against the `sign` job's
   outputs, attaches them to the draft, and then publishes it. They are attached first because a
   published release is immutable. It does not use the `release` environment itself.
5. After npm has the new version, publish to the MCP Registry by hand (see below).

The Claude Code plugin is served straight from this repository, so it updates when `main`
changes. It runs a pinned `npx -y nz-legislation-mcp@<version>`, so it only works once that
version is on npm. release-please cannot edit part of a string, so a small job
(`scripts/sync-release-files.mjs`) updates the pin in each release pull request.

## Approving the release run

Approval is the owner's act, given on the workflow run's page on GitHub. An agent never approves a
release deployment (AGENTS.md, rule 6). The required reviewer is the owner's account, and
administrators cannot bypass the environment's rules (settings read on 19 December 2026).

Before approving, check:

- The run is the `Release` workflow on `main` for the release pull request's merge commit, and
  the waiting jobs are the publishing jobs named in step 3 (the first prompt) or the container
  `merge` job (the second prompt).
- The tag points at that merge commit.
- That pull request records an independent review that signed off, the owner's approval, shown by GitHub on its final commit, and the merge decision
  (AGENTS.md, rule 6).
- CI is green on that commit.
- You know of every change under `.github/`, `scripts/` and `packaging/`, and to the
  `Dockerfile`, `package.json` and `pnpm-workspace.yaml`, since the last tag
  (`git diff <last tag> <new tag> -- .github scripts packaging Dockerfile package.json pnpm-workspace.yaml`).

A job that is not approved does not start, so it publishes nothing. GitHub's documentation says
a workflow may wait up to 30 days on environment approvals, and that rejecting a job fails the
workflow (both read 19 December 2026). The tag and the draft release exist by then, so follow
"If a release fails part-way". GitHub's documentation also says the timer delays a job "for a
specific amount of time after the job is initially triggered", so an approval given more than 30
minutes after the job was triggered may start it at once (read 19 December 2026). Release 1.1.1
fits this: `merge` was queued about 53 minutes after its timer ended (inferred, see below).

### Two approvals

Expect two "Review deployments" prompts on the run's page in each release:

1. The first, for `npm`, `bundle`, `sign` and the two container `build` jobs. They reach the
   `release` environment together, once `pack`, `bundle-build` and `container-scan` have passed.
2. The second, for the container `merge` job, which tags and signs the multi-architecture image.
   It reaches the environment only after both builds have finished, and has its own 30-minute
   timer.

Until the second is approved and `merge` has run, `publish-release` does not start: the GitHub
release stays a draft, and `latest` stays on the previous release's image. By then npm may
already have the new version, the bundle is attached to the draft release, the signatures are in
Sigstore's public log and GitHub's attestation store, and both architecture images are pushed by
digest. So approve the second prompt soon after the first jobs finish, or follow "If a release
fails part-way" if you reject it.

Seen in release 1.1.1 (run 50591144611, 20 December 2026; read from the run's approvals, jobs and
deployments through GitHub's API):

- The five jobs of the first prompt began waiting at 06:29:52 to 06:29:53 UTC. The owner approved
  them in one approval, and they were queued at 06:59:53 UTC, when the timer ended.
- The builds finished at 07:01:03 and 07:01:17 UTC. `merge` began waiting at 07:01:18 UTC, as a
  separate deployment with its own timer, and needed a second approval from the owner. It was
  queued at 08:24:33 UTC and ran, then `publish-release` published the release at 08:25:54 UTC.
- The approvals API lists the owner's two approvals (one covering five pending `release` deployments
  (the first prompt's jobs), one covering one (`merge`)) and six timer entries, but gives no times.
  The rest is inferred from the queue times: the first five jobs started when their timer ended, so
  the owner had approved them by then; `merge` was queued about 53 minutes after its timer ended,
  which fits an approval given then.

Still to be confirmed: whether re-running a failed publishing job asks for approval again.

## Known limits

- A `.mcpb` bundle is a zip archive with `manifest.json` at its root, so `scripts/build-mcpb.sh`
  builds it with `zip`, leaving out the same files the official `@anthropic-ai/mcpb` CLI does.
  The CLI itself (2.1.2, pinned, install scripts disabled) never runs in a release, because its
  dependency tree has open audit findings and is resolved fresh by `npx`. It runs only in CI's
  `claude desktop bundle` job, which publishes nothing: `scripts/check-mcpb.sh` validates the
  manifest with it and checks that our bundle has the same files and permissions as `mcpb pack`
  would produce (#37). Install the 1.0.1 bundle in Claude Desktop by hand (#11) to confirm it
  end to end; no result is recorded yet.

## Outbound traffic in a release

Every job in `release.yml` and `container.yml` starts with harden-runner in block mode (#153): it
refuses outbound traffic to any host not on that job's own list (`allowed-endpoints` in the
workflow; the reviewed lists are in `test/harden-runner.test.ts`). The lists were built from the
hosts the 1.1.0 release run (20 December 2026), earlier release runs and pull request runs of the
container scan recorded in audit mode. Two parts are inferred from #168's source and review
instead, not proved by a log, and 1.1.1 is their first run: the `sign` job's list (GitHub's
release downloads for cosign; Sigstore's TUF, Fulcio, Rekor and timestamp hosts; GitHub's
attestation API), and `uploads.github.com` in `publish-release`, which attaches the signature
files. A refused host is logged as `domain not allowed: <host>` in harden-runner's post step. The
job fails only if the step that needed the host fails. harden-runner always allows GitHub's own
hosts, and it fails open (the job runs with no restriction) if StepSecurity reports it
unavailable, its agent fails its checksum, or a listed host cannot be resolved when it starts (see
`docs/threat-model.md`, residual risks).

The first release after #153 merged is the first under block mode. The release jobs only run in a
release, so their lists could not be tested on a pull request (only container.yml's `scan` job,
which runs the same build and scan steps, was). Before approving that release run:

1. Check that the `container-scan` jobs, which run before the approval, passed, and that their
   harden-runner post steps show no `domain not allowed` line, and that the agent did not revert:
   the post step must not contain `Error resolving allowed domain`, and must contain
   `Allowed domains:`. Also check `pack`, `bundle-build` and `release-please`.
2. If any shows a refused host the job needed, do not approve. Reject the run, delete the draft
   release, fix the list on `main`, and release again (the first case under "If a release fails
   part-way").
3. After approving, check the post step of each publishing job (`npm`, `bundle`, both `build`
   jobs, `merge`, `sign`, `publish-release`) for `domain not allowed` lines, even if the job passed, and
   that the agent did not revert: the post step must not contain `Error resolving allowed domain`,
   and must contain `Allowed domains:`. Record the result on #153.

## If a release fails part-way

The GitHub release stays a draft until npm, the bundle, the signatures and the container are all out, so no
half-finished GitHub release is shown. npm, the bundle and the container wait for the bundle
build and for `container-scan`, so a failed build, bundle or container scan stops everything
before anything is published.

**Keep the tag.** release-please finds the previous release by its tag. Deleting the tag makes it
rebuild the changelog from the whole history. (This, and the skipped version number below, come
from reading release-please 17.6.0's code, and were confirmed on 1.0.1: the v1.0.0 tag was
kept, the next release was 1.0.1, and its changelog listed only the changes since v1.0.0 (#77).)

The steps below that change a release or a package by hand (deleting a draft release, attaching
files to a release, publishing the draft, deleting package versions) are the owner's, or an
agent's with its own login only on the owner's instruction in its own working session for that
release, recorded on its issue or pull request (AGENTS.md, rule 6).

Immutable releases are on for this repository (turned on on 19 December 2026, #135). GitHub's
documentation (read 20 December 2026) says a published immutable release's assets and tag cannot
be changed, its title and notes can still be edited, and if it is deleted its tag name cannot be
used again. It recommends attaching all assets to the draft before publishing, as the steps below
do. So check the draft's assets before publishing it: after that, a wrong asset needs a new
version. v1.0.1 and v1.0.2 were published before the setting and are not immutable (read 20
December 2026).

A run that reached `sign` leaves its signatures in Sigstore's log and its attestation in
GitHub's store, even if the draft is deleted; a re-run adds another.

The publishing jobs do not all start together (the container `merge` job waits for both builds, then
on the `release` environment in its turn, for the second approval), so a cancelled run may have
published some jobs already. Use the second case below if npm published, even if another job failed
or was cancelled.

Where this section says to re-run, use "Re-run failed jobs" on the workflow run, not "Re-run all
jobs". GitHub re-runs the failed jobs and the jobs that depend on them, with the same commit and
ref; the jobs that are not re-run keep their outputs, such as the tag and the checksums. "Re-run
all jobs" would run `release-please` again on the same commit. We expect it then to report no new
release, so that every later job is skipped, but this has not been tested.

- **Build, bundle or `container-scan` failed, or the run was cancelled or its approval rejected
  before any publishing job ran:** nothing was published.
  - If re-running the failed jobs from the workflow run can fix it, do that. That can fix a
    `container-scan` that failed on a download or a runner. Do not expect it to fix one that
    failed on a vulnerability finding: a re-run scans the same source. Use the next step (the
    fix may be, for example, a newer base image digest in the `Dockerfile`).
  - Otherwise, delete only the draft release (`gh release delete <tag>`, without
    `--cleanup-tag`), fix the problem on `main`, and release again. The next release pull
    request is for the next version; the failed version number is skipped.
- **npm published, but a later job failed or was cancelled:** npm versions cannot be reused.
  Re-run the failed jobs from the workflow run; the bundle and signature uploads replace any
  partly uploaded assets. The signatures can only be made by the release workflow on `main`, so
  re-run `sign` rather than signing by hand.
  - If a re-run is not possible, download the `npm-tarball` and `desktop-bundle` artifacts from
    the run.
  - Check each file against the SHA-256 printed in the `pack` and `bundle-build` job summaries.
  - Write `SHA256SUMS` for the two files, attach the bundle and `SHA256SUMS` to the draft, then
    publish it (`gh release edit <tag> --draft=false`). If `sign` did not finish, that release
    has no signature or provenance files; say so in its release notes. If it did, use the
    `SHA256SUMS` the bundle job attached if it is on the draft; otherwise write it exactly as the
    job does, tarball line first, after setting the three variables from the `pack` and
    `bundle-build` job summaries:

    ```sh
    tarball_name=...   # the tarball's file name, from the pack job summary
    tarball_sha=...    # its SHA-256, from the pack job summary
    bundle_sha=...     # the bundle's SHA-256, from the bundle-build job summary
    printf '%s  %s\n' "$tarball_sha" "$tarball_name" "$bundle_sha" nz-legislation-mcp.mcpb > SHA256SUMS
    ```

    Download `release-signatures`, check each file against the SHA-256 in the sign job's
    summary, then run the README's `cosign verify-blob` for both files and
    `gh attestation verify … --bundle nz-legislation-mcp.intoto.jsonl`. Attach the three files
    only if every check passes; otherwise publish without them and say so in the release notes.
- **A container build failed, or the merge was cancelled:** the image built by any finished leg
  is already in the registry by digest, but untagged and unsigned, so nothing points users at it.
  Re-run the failed jobs (each leg replaces its digest record). The merge signs only the digests
  in the build jobs' outputs and checks the records against them. GitHub's documentation does not
  say how a re-run leg's output combines with the output the other leg kept from the earlier
  attempt, so after a re-run of one leg the merge may stop with `No amd64 digest from build` (or
  arm64), or with `The digest files do not match the build jobs' outputs`, before it tags
  anything. If it does, re-running single jobs will not help: each re-run is a new attempt, and the
  job not re-run keeps its output from the attempt before. Treat that version as having no image
  (as for 1.0.2): delete the untagged versions, fix on `main` and release again. With
  `fail-fast`, a leg still running when the other fails is cancelled, so "Re-run failed jobs" then
  re-runs both legs in one attempt. The problem arises only when one leg had already finished. If
  the release is abandoned, delete the untagged versions
  from the package's page on GitHub.
  - The scan inside a container build can still fail after `container-scan` passed in the same
    run, for example on a finding added to Trivy's vulnerability database during the wait (the
    publishing scan downloads the database again after the wait). npm and the bundle may then
    already be out (the second case above). A re-run repeats the scan. If the finding is real,
    that version has no image, as happened to 1.0.2 on 10 November 2026 UTC (11 November NZ
    time; #99): fix it on `main` and release again.
- **A job failed because a host was refused (block mode, see "Outbound traffic in a release"):**
  the job's harden-runner post step shows `domain not allowed: <host>`. Read which step failed
  and whether that host is one it should use. If it is not, treat the run as a possible
  compromise: do not re-run it, and look into it before releasing again.
  - A re-run uses the run's commit (GitHub's documentation, read 20 December 2026), so we expect
    it to run the workflows as they were at that commit, with the same lists (not yet tested). A
    list fixed on `main` does not reach a re-run. Re-run only if the refusal looks transient (for
    example a Docker Hub download sent to a blob host that is not listed; a later attempt may be
    sent to a listed one).
  - Otherwise fix the list on `main` (it changes `.github/`, so it needs the owner's approving
    review), then follow the case above that matches what was published. If nothing was
    published, delete the draft release and release again. If npm published, finish the bundle
    and the GitHub release by hand as in the second case. If the container did not publish, that
    version has no image (as in the last case), or has untagged and unsigned digests: delete
    those from the package's page and release again with the fix.
  - If `merge` failed after "Create the multi-architecture image" (for example at "Sign the
    image"), the version tag and `latest` already point to an image with no signature. Re-run the
    failed jobs if the refusal looks transient: the merge signs the image it tags. Otherwise,
    the owner points `latest` back to the previous release's signed digest, deletes the new
    version from the package's page, and releases again with the fix. Until then the scheduled
    signature check fails. The command, to confirm before use:

    ```sh
    prev=sha256:REPLACE_WITH_PREVIOUS_RELEASE_INDEX_DIGEST  # set first
    [[ "$prev" =~ ^sha256:[0-9a-f]{64}$ ]] && docker buildx imagetools create \
      -t ghcr.io/thatskiff33/nz-legislation-mcp:latest "ghcr.io/thatskiff33/nz-legislation-mcp@${prev}"
    ```

  - release-please has already made the tag and the draft release. Keep the tag. The draft is
    not yet immutable, so it can still be deleted or have files attached; once published,
    its assets and tag cannot change.

## One-time setup (before the first release)

Do these in order. Each one is an outward-facing change: the owner makes it, or, for a
repository setting, an agent session makes it on the owner's instruction in that session
(AGENTS.md, rule 6).

Status on 7 November 2026: steps 1 to 7 were done (#53, #11), and 1.0.1 is the first published
release. The step 4 Publishing access setting is as reported by the owner. Step 2's required
reviewer and step 8 follow owner decisions of 19 and 20 December 2026 (#131, #135). Step 8 is
done when the pull request for #131 has merged and code owner review is turned on for `main`.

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
   tags, with the owner's account as the required reviewer (self-review prevention off) and a
   30-minute wait timer (owner decision, 19 December 2026; from 7 November 2026 until then it
   had the timer and no required reviewer, by the owner's decision of that date).
   "Allow administrators to bypass configured protection rules" is off, so the rules bind
   everyone. Agent sessions made both settings: the bypass setting on 7 November 2026, under the
   owner's approval for the release settings (this guide's record of that date), and the required
   reviewer on 19 December 2026, using the owner's login on the owner's instruction in that
   session and limited to settings (#135). The agent account itself cannot change either (it has
   write access, not admin; read 19 December 2026). An agent may merge the release pull request
   once its CI is green, an independent review has signed off and the owner has approved it (see
   "Checks before merging the release pull request"), but never approves the release run
   (AGENTS.md).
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
8. Other repository settings (owner decisions of 19 and 20 December 2026, #135):
   - Immutable releases: on since 19 December 2026. A release published from then on cannot
     have its assets or tag changed (see "If a release fails part-way").
   - Code owner review: the `main` ruleset requires a review from code owners, turned on when
     the pull request for #131 merged. That pull request changed `.github/CODEOWNERS` from every
     file to the owner for these paths: in any directory, `AGENTS.md`, `AGENTS.override.md`,
     `CLAUDE.md`, `CLAUDE.local.md`, `.mcp.json`, `.agents/`, `.claude/`, `.codex/` and
     `.cursor/`; at the root, `.cursorrules`, CONTRIBUTING.md, PUBLISHING.md, `.github/`,
     `.claude-plugin/`, `plugins/` and `packaging/`. A pull request that changes any of them, the release pull
     request included (it changes `plugins/`), cannot merge without the owner's approving
     review. Until 20 December 2026 the required number of approving reviews was 0, so other
     pull requests needed none (see the next item). An approval is dismissed when a new commit
     is pushed. GitHub's documentation (read 20 December 2026) did not say either way how code
     owner review behaves when that number is 0. On release pull request #121, on 20 December
     2026, with 0 approvals required, `reviewDecision` was empty and the merge state was
     `BLOCKED` until the owner's code owner review. Now that 1 approval is required,
     `gh pr view <number> -R thatskiff33/nz-legislation-mcp --json reviewDecision,mergeStateStatus`
     should show `REVIEW_REQUIRED` and `BLOCKED` on an open pull request until the owner
     approves it.
   - Approval of every pull request: since 20 December 2026 the `main` ruleset (`protect-main`)
     requires 1 approving review on every pull request, approval of the most recent reviewable push by
     someone other than the pusher, and resolved review threads. Its 8 required status checks
     are strict, so a branch must be up to date with `main` before it merges. The owner approves
     every pull request, release-please and Dependabot pull requests included (owner decision,
     20 December 2026, #135; AGENTS.md, rule 6). The ruleset was changed and read back that day.
     The ruleset's default extra approval for unattributed Copilot pull requests is on; this
     repository does not use Copilot's cloud agent. Updating a branch is a push. When the agent
     updated a branch from `main` after the owner approved, GitHub kept the approval (seen on
     #160, 20 December 2026), so no new approval was needed. GitHub may still dismiss it if the
     update changes the pull request's own diff; if GitHub shows the pull request as needing
     review again, the owner approves the new head.
   - `.github/CODEOWNERS` names the owner for every path (a catch-all above the listed paths), so
     the code owner review is the owner's on every pull request.
   - Dependabot security updates, secret scanning and push protection: on since 19 December 2026.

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

- GitHub shows the owner's approval on the release pull request's final commit, as for every pull
  request, and its branch is up to date with `main` (AGENTS.md, rule 6; step 8 above). It also
  changes `plugins/`, so that approval is the required code owner review too.
- The owner is ready to approve the run. From the merge until npm has the new version, the
  plugin on `main` pins a version that npm does not have, so do not merge and leave the run
  waiting.
- The release pull request's changelog reads correctly.
- CI is green on the release commit, including the "pin the Claude Code plugin" commit. Both
  are pushed by the release App, so CI starts on its own and `main`'s required checks apply.
- `docs/clients.md` and the README quick start still match the release.
- The release pull request includes the "pin the Claude Code plugin" commit (the
  `sync-release-pr` job adds it a minute or so after release-please updates the pull request).
  If it is merged without it, the tag and a draft GitHub release are still created, but the
  `pack` job fails its pin check and nothing is published. Fix the pin on `main` and release
  again, keeping the tag (see "If a release fails part-way").
