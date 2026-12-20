# Incident plan

What to do, and who does it, when a release is bad or an account or token that can change this
repository or its packages may be compromised. It rests on the release set-up in
[PUBLISHING.md](../PUBLISHING.md) and the rules in [AGENTS.md](../AGENTS.md). Anything this
plan could not confirm is marked "to confirm".

## Roles

- Owner (`thatskiff33`): the repository's only admin (read 20 December 2026), the `release`
  environment's required reviewer, the only code owner, and the owner of the npm package. The
  owner approves or rejects release runs, changes repository settings, rulesets, environments
  and collaborators, deprecates npm versions, changes or deletes container image versions, and
  creates and publishes security advisories.
- Agents (`thatskiff33-agents`, write access): investigate, write the fix and its pull request,
  draft the advisory text and the user notice, and prepare the commands below for the owner. An
  agent never approves a release run, and never publishes, replaces or removes a package, an
  image, a release or a release asset, except a recovery step the owner instructs in that
  agent's own working session (AGENTS.md, rule 6).
- A second collaborator account has write access, the same as the agent account.

## Bad release

A release is bad if it leaks a key, behaves harmfully, or was not built from reviewed code on
`main`. Work through these in order. Skip a step only if it cannot apply.

1. **Stop publishing.** If the release run is still waiting on the `release` environment, the owner
   rejects the approval or cancels the run from the Actions page (PUBLISHING.md). A job that is not
   approved publishes nothing. Each release asks for two approvals. The second, for the container
   `merge` job, comes when npm may already have published and the signatures may already be in the
   public logs, and can still be rejected then (PUBLISHING.md, "Two approvals"). Then the owner sets
   the repository variable `RELEASE_ENABLED` to anything other than `true`: every job in
   `release.yml` depends on the `release-please` job, which runs only when it is `true`, so no new
   release starts. Set it back once the fix is ready.
2. **Record it.** An agent or the owner opens an issue labelled `security` with what is known
   and public. Details that are not yet public stay in a draft security advisory (step 6), not
   in the issue (SECURITY.md). If a write account may be compromised, remove it first
   (Compromised account, step 3) before putting non-public details in the draft advisory.
3. **npm.** The owner deprecates the version, with a message that names the fixed or last good
   version:

   ```sh
   bad= good=  # fill in both before running
   npm deprecate "nz-legislation-mcp@${bad:?}" "Do not use: see the security advisory. Use ${good:?}."
   ```

   npm's documentation says only a package owner can deprecate, that a range works as well as a
   single version, and that an empty message (`""`) removes the deprecation. Whether the
   command asks for a one-time password with this package's settings is to confirm. If the bad
   version is `latest`, the owner points `latest`, which is what an install without a version
   gets, back to the last good version:

   ```sh
   good=  # fill in before running
   npm dist-tag add "nz-legislation-mcp@${good:?}" latest
   ```

   Unpublishing is limited by npm's
   [unpublish policy](https://docs.npmjs.com/policies/unpublish), and a version number can never
   be reused (PUBLISHING.md, step 4).

4. **Container image.** The tags `latest` and `<major>.<minor>` follow the newest release, so
   they may point at the bad image. The order matters, because the daily signature check
   (`scheduled-security.yml`) fails when there is no `latest` tag.
   1. Move `latest` (and the `<major>.<minor>` tag, if it points at the bad image) back to the
      last good release's index digest. There is no workflow for this, so the owner does it by
      hand, signed in to `ghcr.io` with a token that can write packages (which token is to
      confirm). Use a short-lived token and delete it afterwards.

      ```sh
      good_digest=  # sha256:… of the last good release
      docker buildx imagetools create -t ghcr.io/thatskiff33/nz-legislation-mcp:latest \
        "ghcr.io/thatskiff33/nz-legislation-mcp@${good_digest:?}"
      ```

      The digest must stay the same, because the signature is on it. A dry run
      (`--dry-run`, buildx 0.39.1, 20 December 2026) wrote the 1.1.0 index unchanged; a real
      push is to confirm. Afterwards check that the tag resolves to the good digest and that
      `cosign verify` passes ([docs/verify.md](verify.md)).

   2. Record the bad index digest on the issue first
      (`docker buildx imagetools inspect "ghcr.io/thatskiff33/nz-legislation-mcp:${bad:?}"`). Then
      delete the bad version: on the package's page, "View and manage all versions", then
      "Delete version". That its tags go with it is to confirm. GitHub's documentation says this
      needs admin access to the package, that a public version with more than 5,000 downloads
      cannot be deleted, and that a deleted version can be restored within 30 days. Making the
      package private is not an option: GitHub's documentation says a public package cannot be
      made private again.
   3. Users who pinned the bad digest keep it until they change the pin, so tell them (step 6).
5. **GitHub release.** Releases from 1.1.0 are immutable: the assets and tag of a published
   release cannot be changed, and if it is deleted its tag name cannot be used again
   (PUBLISHING.md, "If a release fails part-way"). Do not delete the release or the tag; the
   `v*` tag ruleset stops anyone but the release App deleting the tag anyway. The owner edits the
   release's title and notes to say it is withdrawn and which version to use instead; an agent
   drafts the wording. If the release is still a draft, follow "If a release fails part-way" instead.
6. **Advisory and notice.** For a flaw in this project's code or its build and release
   pipeline, the owner creates a draft repository security advisory (Security, Advisories). An
   agent may draft the text, but GitHub's documentation says only admins (and security managers)
   can create an advisory or add collaborators to it, and only admins can publish it. The owner
   creates the draft, the agent writes the text (whether the owner must first add the agent
   account as a collaborator on the draft is to confirm), and the owner publishes it once the
   fix is released (SECURITY.md). The advisory names the affected
   versions and the fixed version, and says whether users should rotate their key (step 7).
   A flaw in a dependency or the base image is named in the release notes instead.
7. **API keys.** This project holds no user's Legislation API key: each user supplies their own.
   Tell users to rotate their key if the bad release could have sent it anywhere other than
   `api.legislation.govt.nz`, written it to a log, an error or tool output, or put it in a URL
   (the commitments in SECURITY.md). Say which versions and which ways of running it (npm,
   bundle, image, plugin) were affected. A user replaces a key through the Parliamentary
   Counsel Office: keys are requested by email to contact@pco.govt.nz
   ([docs/api-notes.md](api-notes.md)). Whether PCO also offers a way to revoke or replace a key
   without email is to confirm.
8. **Fix.** The fix follows the security fix fast path in
   [docs/development.md](development.md) and ships as a new release (npm, bundle and image
   together). A published image is never rebuilt in place.

## Compromised account

Use this when an account or token that can change the repository or its packages may be in
someone else's hands: the owner's GitHub or npm account, the agent account, the other
collaborator, the release App's private key, or a token any of them made.

1. **Stop publishing.** As step 1 above: reject or cancel any waiting release run, and set
   `RELEASE_ENABLED` to anything other than `true`. While a stolen account cannot approve, no
   release run can publish: the `release` environment requires the owner's approval and
   administrators cannot bypass it (settings read 20 December 2026). If the owner's GitHub
   account is the one at risk, that approval is no longer a safeguard, so the owner secures the
   account first (step 2). A write account can still push an image tag or edit a draft release
   from a workflow on any branch, without the approval ([docs/threat-model.md](threat-model.md);
   not tested). If a write account may be compromised, the owner also disables GitHub Actions
   for the repository (Settings, Actions, General) until access is revoked. Whether that cancels
   runs already in progress is to confirm.
2. **Secure the account.** The account's holder changes its password, checks its two-factor
   settings, signs out other sessions, and revokes its personal access tokens, SSH keys and
   authorised OAuth apps in its GitHub settings. For the npm account, the owner does the same
   in npm's settings and checks the package's trusted publisher
   (`npm trust list nz-legislation-mcp`): it must name only `release.yml` and the `release`
   environment in this repository (PUBLISHING.md, step 4). The owner also checks that the
   package's Publishing access is still "Require two-factor authentication and disallow bypass
   2fa tokens (recommended)" (npm's wording as recorded in PUBLISHING.md, step 4). No npm token
   is stored for releases.
3. **Revoke access.** The owner removes a compromised collaborator, the agent account included,
   in the repository settings (Collaborators and teams); an agent's work stops until it is
   restored. For the release App:
   - Generate a new private key on the App's page, replace the `RELEASE_APP_PRIVATE_KEY` secret
     of the `release-pr` environment, then delete the old key on the App's page (PUBLISHING.md,
     step 1).
   - If the App itself may be misused, suspend or uninstall it from this repository on the
     App's installation page. Release tags can then not be created at all, since the tag
     ruleset's only bypass actor is the App (PUBLISHING.md, step 5), so no release runs until it
     is restored. Whether a suspended App keeps its bypass is to confirm.
4. **Look for changes.** Check what the account did while it may have been misused (see
   "Afterwards"). Anything it published is a bad release: work through that section.
5. **Tell people.** If anything was published or changed, publish an advisory as in step 6 of
   "Bad release".

## Afterwards

Once publishing is stopped and access revoked, the owner, with an agent's help for the
read-only checks, confirms that nothing else was changed:

- The `main` ruleset (`protect-main`) still requires a pull request with 1 approving review,
  approval of the most recent push by someone other than the pusher, dismissal of stale
  approvals, resolved review threads and code owner review, and its 8 required status checks
  with the branch up to date (strict); and the `v*` tag ruleset (`protect-release-tags`) still restricts
  creation, update and deletion with only the release App as bypass actor. Read with
  `gh api repos/thatskiff33/nz-legislation-mcp/rulesets` and each ruleset's id; bypass actors
  show only to an admin.
- The `release` environment still requires the owner's approval, has the 30-minute timer,
  admits only `main` and `v*`, and does not let administrators bypass it; `release-pr` still
  admits only `main` (`gh api repos/thatskiff33/nz-legislation-mcp/environments`).
- `.github/CODEOWNERS`, the workflows, AGENTS.md and the other code-owned files on `main` match
  what was reviewed: `git log` on those paths since the incident began.
- Collaborators, deploy keys, webhooks, installed Apps and Actions secrets and variables are as
  expected, and `RELEASE_ENABLED` is back to `true` only when it should be.
- The owner's security log (GitHub settings) shows no unexplained events. Whether it, or
  anything else open to a personal account, lists changes to this repository's settings,
  rulesets and environments is to confirm.
- Immutable releases, secret scanning, push protection and Dependabot security updates are
  still on (PUBLISHING.md, step 8).
- npm: `npm view nz-legislation-mcp versions dist-tags` lists only real releases with the
  expected `latest`, `npm audit signatures` passes for the current version
  ([docs/verify.md](verify.md)), and the package's Publishing access is still "Require
  two-factor authentication and disallow bypass 2fa tokens (recommended)" (PUBLISHING.md, step 4).
- Workflow runs: no unexplained runs on branches other than `main` since the incident began.
  Keep pull request runs in the review: a pull request from a branch in this repository runs
  with the token permissions its workflow file sets, and only a fork's pull request is held to
  read-only ([docs/threat-model.md](threat-model.md)).

  ```sh
  since=  # date the incident began, YYYY-MM-DD
  gh run list -R thatskiff33/nz-legislation-mcp --created ">=${since:?}" --limit 1000 --json headBranch,workflowName,event,createdAt
  ```

- Draft releases: none that the release workflow did not make
  (`gh release list -R thatskiff33/nz-legislation-mcp`).
- Container: start `scheduled-security.yml` by hand from the Actions page. It checks that every
  tag points to an image signed by `container.yml` on `main` and that there is no other tag.
- GitHub releases: each release's assets match its `SHA256SUMS`, and `gh release verify`
  passes for releases from 1.1.0.
- The issue and the advisory record what happened, what users must do, and what changes to
  this plan or to the release set-up follow from it.
