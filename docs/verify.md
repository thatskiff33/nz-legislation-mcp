# Verification

How to check that the npm package, the container image or the Claude Desktop bundle you run is
the one this repository's release workflow built. Each section ends with the result of running
its commands against release 1.1.0 on 20 December 2026 (NZDT), after it was published at 15:38
NZDT in workflow run
[50564984553](https://github.com/thatskiff33/nz-legislation-mcp/actions/runs/50564984553).
The bundle section also has the result for release 1.1.1, the first with signed bundle files,
published at 21:25 NZDT the same day in workflow run
[50591144611](https://github.com/thatskiff33/nz-legislation-mcp/actions/runs/50591144611).

## npm

The package is published from `release.yml` with trusted publishing and provenance
([PUBLISHING.md](../PUBLISHING.md)). npm's documentation says `npm audit signatures` "checks the
registry signatures and provenance attestations" of what is installed, and needs npm 9.5.0 or
later.

1. Install the package in an empty folder:

   ```sh
   mkdir nzlm-check && cd nzlm-check
   npm install nz-legislation-mcp@1.1.0 --ignore-scripts
   npm audit signatures
   ```

   It fails if a package has a missing or invalid signature or attestation.

2. See where the package came from. The provenance statement names the repository, the workflow
   file, the branch, the commit and the workflow run:

   ```sh
   npm view nz-legislation-mcp@1.1.0 dist.attestations
   curl -fsSL https://registry.npmjs.org/-/npm/v1/attestations/nz-legislation-mcp@1.1.0 \
     | jq -r '.attestations[] | select(.predicateType == "https://slsa.dev/provenance/v1")
         | .bundle.dsseEnvelope.payload' \
     | base64 -d \
     | jq '{workflow: .predicate.buildDefinition.externalParameters.workflow,
            commit: .predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit,
            run: .predicate.runDetails.metadata.invocationId}'
   ```

   Expect the repository `https://github.com/thatskiff33/nz-legislation-mcp`, the path
   `.github/workflows/release.yml` and the ref `refs/heads/main`.

3. On npmjs.com: npm's documentation says to open the package's page, look for a green check mark
   in the Version field to the right of the README, click it, then "View more details". That
   shows the build environment, a link to the workflow run, the source commit, the build file
   and the public ledger entry.

Result for 1.1.0, 20 December 2026, npm 11.12.1:

- `npm audit signatures` passed: "6 packages have verified registry signatures" and "5 packages
  have verified attestations". The sixth package is the dependency `sax` 1.6.1, which has a
  registry signature but no attestation; `nz-legislation-mcp` 1.1.0 has both.
- The provenance statement named `.github/workflows/release.yml` on `refs/heads/main` in this
  repository, commit `4b966e9953d0612ab82c03de3e749d5769be56e3` (the merge of release pull
  request #121), and run 50564984553.
- The npmjs.com page could not be read by the checking tool (HTTP 403), so the steps in point 3
  come from npm's documentation and were not seen on the page.

## Container

Release images are signed with Sigstore cosign (keyless) by this repository's `container.yml`
workflow, run from `main` by the release workflow. Use cosign 3.1.6 or later. cosign published
four security advisories on 3 December 2026 (UTC), all fixed in 3.1.6. One of them,
[GHSA-8984-84r5-8mvx](https://github.com/sigstore/cosign/security/advisories/GHSA-8984-84r5-8mvx),
is a flaw in `cosign verify` itself, affecting 3.1.5 and earlier. Releases are signed with cosign
v3, and on 7 November 2026 cosign 2.4.1 reported "no signatures found" for 1.0.1.

1. Download cosign from its
   [GitHub release](https://github.com/sigstore/cosign/releases/tag/v3.1.6) and check it against
   the release's `cosign_checksums.txt`. For Linux on amd64:

   ```sh
   curl -fsSLO https://github.com/sigstore/cosign/releases/download/v3.1.6/cosign-linux-amd64
   echo "318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6  cosign-linux-amd64" \
     | sha256sum --check --strict
   ```

2. Look up the digest of the version you want, then verify the signature of that digest (the
   same command as [docs/self-hosting.md](self-hosting.md#using-a-published-image)):

   ```sh
   digest="$(docker buildx imagetools inspect ghcr.io/thatskiff33/nz-legislation-mcp:1.1.0 \
     --format '{{json .Manifest}}' | jq -r .digest)"
   cosign verify "ghcr.io/thatskiff33/nz-legislation-mcp@$digest" \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
     --certificate-identity https://github.com/thatskiff33/nz-legislation-mcp/.github/workflows/container.yml@refs/heads/main
   ```

   Do not loosen the identity (for example with `--certificate-identity-regexp`). If it fails on
   the identity, cosign's error names the identity it found
   (`expected SAN value "...", got "..."`).

3. Pin that digest. A tag can be moved later; a digest cannot. For Docker Compose, set
   `NZLM_IMAGE` in `deploy/.env`:

   ```sh
   echo "NZLM_IMAGE=ghcr.io/thatskiff33/nz-legislation-mcp:1.1.0@$digest"
   ```

   Copy the line it prints into `deploy/.env`. For 1.1.0 it is
   `NZLM_IMAGE=ghcr.io/thatskiff33/nz-legislation-mcp:1.1.0@sha256:be78f5c945b69fe969f30f98c3ab06ae1f3ab53e02c3b8816956d066d23374d5`.

   Docker pulled by the digest in this form (Docker 29.10.2, 20 December 2026). Never use an
   unpinned `latest`.

Result for 1.1.0, 20 December 2026, cosign 3.1.6 (checksum matched both the value above and
`cosign_checksums.txt`):

- `1.1.0`, `1.1` and `latest` all resolved to the image index
  `sha256:be78f5c945b69fe969f30f98c3ab06ae1f3ab53e02c3b8816956d066d23374d5`, which holds images
  for `linux/amd64` and `linux/arm64` (and their attestation manifests).
- `cosign verify` with the command above passed (exit 0): "The cosign claims were validated",
  "Existence of the claims in the transparency log was verified offline", "The code-signing
  certificate was verified using trusted certificate authority certificates".
- The same command with `release.yml` in place of `container.yml` in the identity failed, as it
  should, naming the identity it found (`container.yml@refs/heads/main`).
- `docker pull ghcr.io/thatskiff33/nz-legislation-mcp:1.1.0@sha256:be78f5c9...` pulled that
  digest.

## Bundle

Releases made after #164 (from 1.1.1) also sign the Claude Desktop bundle (`nz-legislation-mcp.mcpb`) and `SHA256SUMS`; check them as in the README's [Bundle verification](../README.md#bundle-verification). Releases without `.sigstore.json` files, including 1.1.0, have a checksum only. Each release lists its
SHA-256, and the npm tarball's, in a `SHA256SUMS` file attached to the release.

1. Download both files from the release and check the bundle:

   ```sh
   gh release download v1.1.0 -R thatskiff33/nz-legislation-mcp \
     --pattern nz-legislation-mcp.mcpb --pattern SHA256SUMS
   sha256sum --check --ignore-missing SHA256SUMS
   ```

   Without the GitHub CLI, download both files from the
   [release page](https://github.com/thatskiff33/nz-legislation-mcp/releases/tag/v1.1.0) and
   compare the bundle's SHA-256 with its line in `SHA256SUMS`.

2. `SHA256SUMS` comes from the same release as the bundle, so this check finds a damaged or
   swapped download, not a changed release. Releases from 1.1.0 are immutable: GitHub's
   documentation says a published immutable release's assets and tag cannot be changed. The
   GitHub CLI can check that the release is immutable and that your file is one of its assets:

   ```sh
   gh release verify v1.1.0 -R thatskiff33/nz-legislation-mcp
   gh release verify-asset v1.1.0 nz-legislation-mcp.mcpb -R thatskiff33/nz-legislation-mcp
   ```

   These commands need you to be signed in to the GitHub CLI. They do not work for 1.0.1 or
   1.0.2, which were published before immutable releases were turned on.

Result for 1.1.0, 20 December 2026, GitHub CLI 2.107.0:

- `sha256sum --check` reported `nz-legislation-mcp.mcpb: OK`
  (`73cdca47a4b686511fd9073a81561f43ae1ac481330990e57bd757761758d14b`).
- The npm tarball (`npm pack nz-legislation-mcp@1.1.0`) also matched its line in `SHA256SUMS`
  (`09a94748ee2f40b520c9440fac01d0608663e858e984b25cce068544be304333`).
- `gh release verify v1.1.0` reported "Release v1.1.0 verified!", resolving the tag to commit
  `4b966e9953d0612ab82c03de3e749d5769be56e3` and listing both assets with their digests.
- `gh release verify-asset` passed for the bundle and failed for a file that was not an asset.
- Signed out, `gh release verify-asset` stopped and asked for `gh auth login`.
- `gh release verify v1.0.1` failed with
  `no attestations for tag v1.0.1 (sha1:00bb0a698cf1b0b8564387fb30eacbe819a13a67)`. v1.0.2 gives
  the same.

Result for 1.1.1, 20 December 2026, cosign 3.1.6 (downloaded from its GitHub release; checksum
matched `318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6`) and GitHub CLI
2.107.0. The README's [Bundle verification](../README.md#bundle-verification) commands ran as
written:

- `gh release download v1.1.1` fetched `nz-legislation-mcp.mcpb`, `SHA256SUMS`, both
  `.sigstore.json` files and `nz-legislation-mcp.intoto.jsonl`.
- `sha256sum --check --ignore-missing SHA256SUMS` reported `nz-legislation-mcp.mcpb: OK`
  (`5cd5e4efb84f3107e0ad45151c8938c6bfd77dab164d20f753b13d6cba635094`).
- The npm tarball (`npm pack nz-legislation-mcp@1.1.1`) also matched its line in `SHA256SUMS`
  (`f992a331619ab7a6b07bfba39937294ca7299982cca471a38064835c210f626a`).
- `cosign verify-blob` reported `Verified OK` (exit 0) for the bundle and for `SHA256SUMS`, with
  the identity `release.yml@refs/heads/main` and the issuer
  `https://token.actions.githubusercontent.com`.
- The same command with `container.yml` in place of `release.yml` in the identity failed, as it
  should, naming the identity it found (`release.yml@refs/heads/main`). Checking `SHA256SUMS`
  against the bundle's signature file also failed (`invalid signature`).
- `gh attestation verify` for the bundle passed, both from GitHub's attestation store and with
  `--bundle nz-legislation-mcp.intoto.jsonl` ("Verification succeeded!", 1 attestation, build
  and signer workflow `.github/workflows/release.yml@refs/heads/main`). The same check for
  `SHA256SUMS` with `--bundle` also passed. The attestation is SLSA provenance v1 for both files,
  from commit `9aa346a63a29ec8d95f6a2e984ee8b101ebfd495` in release run 50591144611.
- `gh release verify v1.1.1` reported "Release v1.1.1 verified!", resolving the tag to commit
  `9aa346a63a29ec8d95f6a2e984ee8b101ebfd495`.
