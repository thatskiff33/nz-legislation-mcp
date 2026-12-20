// Release pipeline guarantees that must not regress (issue #36). The workflows are read as text
// with the strict helpers in ./workflow.ts: a job, key or step they cannot place is an error. The
// last block checks what the published package asks npm to install (issue #127).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getFileInfo } from "prettier";
import { describe, expect, it } from "vitest";
import {
  commands,
  jobKeys,
  jobs,
  needs,
  nested,
  runLines,
  stepInputs,
  stepKeys,
  steps,
  topLevelKeys,
} from "./workflow.js";

const ROOT = join(import.meta.dirname, "..");
const workflow = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
const containerWorkflow = readFileSync(join(ROOT, ".github/workflows/container.yml"), "utf8");

/** The single value of a `KEY: value` line that must appear exactly once in a workflow. */
function pin(text: string, key: string): string {
  const found = [...commands(text).matchAll(new RegExp(`^\\s+${key}: (.+)$`, "gmu"))];
  if (found.length !== 1) throw new Error(`expected one ${key}, found ${String(found.length)}`);
  return String(found[0]?.[1]);
}

/** Artifact names a job uploads (upload-artifact) or downloads (download-artifact). */
function artifacts(job: string, action: "upload" | "download"): string[] {
  const steps = job.split(/\n {6}- /u).filter((s) => s.includes(`actions/${action}-artifact@`));
  return steps.map((s) => /\n {10}name: (\S+)/u.exec(s)?.[1] ?? "?");
}

describe("release workflow", () => {
  const all = jobs(workflow);
  const job = (name: string): string => {
    const text = all.get(name);
    if (text === undefined) throw new Error(`release.yml has no job "${name}"`);
    return text;
  };
  /** A job of the called workflow, container.yml. */
  const called = (name: string): string => {
    const text = jobs(containerWorkflow).get(name);
    if (text === undefined) throw new Error(`container.yml has no job "${name}"`);
    return text;
  };
  /** Every job a job waits for, directly or through another job. */
  const ancestors = (name: string): Set<string> => {
    const seen = new Set<string>();
    const visit = (current: string): void => {
      for (const parent of needs(job(current))) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        visit(parent);
      }
    };
    visit(name);
    return seen;
  };

  it("has the expected jobs", () => {
    expect([...all.keys()]).toEqual([
      "release-please",
      "sync-release-pr",
      "pack",
      "bundle-build",
      "container-scan",
      "npm",
      "bundle",
      "sign",
      "container",
      "publish-release",
    ]);
  });

  it("packs the npm tarball in a job that starts nothing after packing but the upload", () => {
    const pack = job("pack");
    expect(pack).toContain("pnpm pack");
    expect(pack).not.toMatch(/npx|mcpb/u);
    // The packing step is the last run step; only the artifact upload may follow it.
    const steps = pack.split(/\n {6}- /u);
    const packStep = steps.findIndex((s) => s.startsWith("id: pack"));
    expect(packStep).toBeGreaterThan(0);
    const after = steps.slice(packStep + 1);
    expect(after).toHaveLength(1);
    expect(after[0]?.startsWith("uses: actions/upload-artifact@")).toBe(true);
    // Within the packing step, nothing runs after `pnpm pack` except shell built-ins and hashing.
    const packLines = (steps[packStep] ?? "").split("\n");
    const afterPack = packLines.slice(packLines.findIndex((l) => l.includes("pnpm pack")) + 1);
    expect(afterPack.length).toBeGreaterThan(0);
    for (const line of afterPack.map((l) => l.trim()).filter((l) => l !== "")) {
      expect(line).toMatch(/^(?:tarball=|sha=|echo )/u);
      // No tool may be started in command position (line start, after ; & | or inside $( ).
      expect(line).not.toMatch(/(?:^|[;&|]|\$\()\s*(?:node|npx|pnpm|npm|bash|sh)\b/u);
    }
    expect(artifacts(pack, "upload")).toEqual(["npm-tarball"]);
    expect(pack).toContain("tarball: ${{ steps.pack.outputs.tarball }}");
    expect(pack).toContain("sha256: ${{ steps.pack.outputs.sha256 }}");
  });

  it("builds the bundle only in a job that cannot produce the npm tarball", () => {
    for (const [name, text] of all) {
      if (name !== "bundle-build") expect(text, name).not.toMatch(/build-mcpb|mcpb@/u);
    }
    const build = job("bundle-build");
    expect(build).toContain("scripts/build-mcpb.sh");
    expect(build).not.toContain("pnpm pack");
    expect(artifacts(build, "upload")).toEqual(["desktop-bundle"]);
  });

  it("runs no third-party bundle tool anywhere in a release (issue #37)", () => {
    expect(commands(workflow)).not.toMatch(/npx|bunx|pnpm dlx|npm exec|yarn dlx|mcpb@|check-mcpb/u);
    const build = commands(readFileSync(join(ROOT, "scripts/build-mcpb.sh"), "utf8"));
    expect(build).not.toMatch(/npx|mcpb@|pnpm dlx|npm exec/u);
    expect(build).toContain("zip -q -r -9 -X -D");
    // The official CLI checks the bundle in CI only (the claude desktop bundle job).
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("- run: scripts/check-mcpb.sh");
  });

  it("uploads the npm tarball from the pack job only", () => {
    for (const [name, text] of all) {
      if (name !== "pack") expect(artifacts(text, "upload"), name).not.toContain("npm-tarball");
    }
  });

  it("verifies every downloaded artefact against a job output, not a file in the artefact", () => {
    for (const name of ["bundle-build", "npm"]) {
      const text = job(name);
      expect(artifacts(text, "download"), name).toEqual(["npm-tarball"]);
      expect(text, name).toContain("SHA256: ${{ needs.pack.outputs.sha256 }}");
      expect(text, name).toContain("sha256sum --check --strict");
    }
    const bundle = job("bundle");
    expect(artifacts(bundle, "download")).toEqual(["npm-tarball", "desktop-bundle"]);
    expect(bundle).toContain("NPM_SHA256: ${{ needs.pack.outputs.sha256 }}");
    expect(bundle).toContain("BUNDLE_SHA256: ${{ needs.bundle-build.outputs.sha256 }}");
    expect(bundle).toContain("sha256sum --check --strict SHA256SUMS");
    // A job output cannot smuggle extra lines into SHA256SUMS.
    expect(bundle).toContain("^[0-9a-f]{64}$");
  });

  it("lets no checksum check be skipped while the publish or upload after it still runs (#146)", () => {
    // A step with `if:` can be skipped (`if: false`) while the steps after it still run, and
    // `continue-on-error` lets a failed step or job count as passed. Either, on a check or on any
    // step before the publish or upload, would let an unchecked file out. So in each job that
    // checks a file against a job output and then sends it on, every step up to and including
    // the publish or upload has exactly these keys (no `if`, no `continue-on-error`, and nothing
    // such as `shell` or `working-directory` that could turn the check into a no-op), and so has
    // the job itself, and each of those steps uses the action it uses today (any commit). The
    // check compares against the job output exactly as written here, not a literal or a file in
    // the artefact; that output is the hash its own job computed; and the publish or upload sends
    // the file it checked. The pack job's checks before packing cannot be skipped either.
    const env = (step: string): string[] =>
      nested(`        ${step}`, "env", 8).map((line) => line.trim());
    const run = (step: string): string[] =>
      runLines(`        ${step}`)
        .map(({ text }) => text.trim())
        .filter((text) => text !== "");
    // The action a step uses, without its commit (so a Dependabot bump passes), or null for a
    // run step. The commit must still be a full SHA with the version in a comment.
    const action = (step: string): string | null => {
      const uses = /(?:^|\n {8})uses: (\S+)@[0-9a-f]{40} # v\d+\.\d+\.\d+(?:\n|$)/u.exec(step);
      if (uses === null && stepKeys(step).includes("uses")) throw new Error(`not pinned: ${step}`);
      return uses?.[1] ?? null;
    };
    const tarballCheck = {
      env: [
        "TARBALL: ${{ needs.pack.outputs.tarball }}",
        "SHA256: ${{ needs.pack.outputs.sha256 }}",
      ],
      run: ['echo "$SHA256  npm-tarball/$TARBALL" | sha256sum --check --strict'],
    };
    // The bundle job and the sign job check both files and write SHA256SUMS the same way, so the
    // sign job signs the same bytes the bundle job attaches (#164).
    const sumsCheck = {
      env: [
        "TARBALL: ${{ needs.pack.outputs.tarball }}",
        "NPM_SHA256: ${{ needs.pack.outputs.sha256 }}",
        "BUNDLE_SHA256: ${{ needs.bundle-build.outputs.sha256 }}",
      ],
      run: [
        "|",
        'for sha in "$NPM_SHA256" "$BUNDLE_SHA256"; do',
        '[[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "Not a SHA-256: $sha" >&2; exit 1; }',
        "done",
        "cd assets",
        `printf '%s  %s\\n' "$NPM_SHA256" "$TARBALL" "$BUNDLE_SHA256" "nz-legislation-mcp.mcpb" > SHA256SUMS`,
        "sha256sum --check --strict SHA256SUMS",
      ],
    };
    const guarded = [
      {
        name: "bundle-build",
        jobKeys: ["needs", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"],
        stepKeys: [
          ["uses", "with"],
          ["uses", "with"],
          ["uses"],
          ["uses", "with"],
          ["uses", "with"],
          ["name", "env", "run"],
          ["id", "env", "run"],
          ["uses", "with"],
        ],
        check: tarballCheck,
        sends: (step: string): boolean => step.startsWith("uses: actions/upload-artifact@"),
        // The bundle is built from the checked tarball, and that build is what is uploaded.
        reads: (step: string): boolean => step.startsWith("id: bundle"),
        readsEnv: ["TARBALL: ${{ needs.pack.outputs.tarball }}"],
        readsRun: [
          "|",
          'scripts/build-mcpb.sh "npm-tarball/$TARBALL"',
          "mkdir -p desktop-bundle",
          "mv dist/nz-legislation-mcp.mcpb desktop-bundle/",
          `sha="$(sha256sum -- desktop-bundle/nz-legislation-mcp.mcpb | cut -d' ' -f1)"`,
          'echo "sha256=$sha" >> "$GITHUB_OUTPUT"',
          'echo "Claude Desktop bundle: nz-legislation-mcp.mcpb sha256 $sha" >> "$GITHUB_STEP_SUMMARY"',
        ],
        actions: [
          "step-security/harden-runner",
          "actions/checkout",
          "pnpm/action-setup",
          "actions/setup-node",
          "actions/download-artifact",
          null,
          null,
          "actions/upload-artifact",
        ],
      },
      {
        name: "npm",
        jobKeys: ["needs", "runs-on", "timeout-minutes", "environment", "permissions", "steps"],
        stepKeys: [
          ["uses", "with"],
          ["uses", "with"],
          ["name", "env", "run"],
          ["uses", "with"],
          ["env", "run"],
        ],
        check: tarballCheck,
        sends: (step: string): boolean => run(step).some((line) => line.startsWith("npm publish ")),
        reads: (step: string): boolean => run(step).some((line) => line.startsWith("npm publish ")),
        readsEnv: ["TARBALL: ${{ needs.pack.outputs.tarball }}"],
        readsRun: [
          'npm publish "./npm-tarball/$TARBALL" --access public --provenance --ignore-scripts',
        ],
        actions: [
          "step-security/harden-runner",
          "actions/download-artifact",
          null,
          "actions/setup-node",
          null,
        ],
      },
      {
        name: "bundle",
        jobKeys: ["needs", "runs-on", "timeout-minutes", "environment", "permissions", "steps"],
        stepKeys: [
          ["uses", "with"],
          ["uses", "with"],
          ["uses", "with"],
          ["name", "env", "run"],
          ["name", "env", "run"],
        ],
        check: sumsCheck,
        sends: (step: string): boolean =>
          run(step).some((line) => line.startsWith("gh release upload ")),
        // The upload names the checked files by path, and reads no other job output.
        reads: (step: string): boolean =>
          run(step).some((line) => line.startsWith("gh release upload ")),
        readsEnv: ["GH_TOKEN: ${{ github.token }}", "TAG: ${{ needs.release-please.outputs.tag }}"],
        readsRun: [
          'gh release upload "$TAG" assets/nz-legislation-mcp.mcpb assets/SHA256SUMS --clobber --repo "$GITHUB_REPOSITORY"',
        ],
        actions: [
          "step-security/harden-runner",
          "actions/download-artifact",
          "actions/download-artifact",
          null,
          null,
        ],
      },
      {
        // Signs only the checked files: no step before the hand-over to publish-release can be
        // skipped, and the signing step names the two files and comes after the check (#164).
        name: "sign",
        jobKeys: [
          "needs",
          "runs-on",
          "timeout-minutes",
          "environment",
          "permissions",
          "outputs",
          "steps",
        ],
        stepKeys: [
          ["uses", "with"],
          ["uses", "with"],
          ["uses", "with"],
          ["name", "env", "run"],
          ["name", "env", "run"],
          ["name", "env", "run"],
          ["id", "uses", "with"],
          ["id", "env", "run"],
          ["uses", "with"],
        ],
        check: sumsCheck,
        sends: (step: string): boolean => step.startsWith("uses: actions/upload-artifact@"),
        reads: (step: string): boolean => step.startsWith("name: Sign the bundle and SHA256SUMS"),
        readsEnv: [
          "CERT_ISSUER: https://token.actions.githubusercontent.com",
          "CERT_IDENTITY: https://github.com/thatskiff33/nz-legislation-mcp/.github/workflows/release.yml@refs/heads/main",
        ],
        readsRun: [
          "|",
          "cd assets",
          "for file in nz-legislation-mcp.mcpb SHA256SUMS; do",
          'cosign sign-blob --yes --bundle "$file.sigstore.json" "$file"',
          'cosign verify-blob --bundle "$file.sigstore.json" --certificate-oidc-issuer "$CERT_ISSUER" --certificate-identity "$CERT_IDENTITY" "$file"',
          "done",
        ],
        actions: [
          "step-security/harden-runner",
          "actions/download-artifact",
          "actions/download-artifact",
          null,
          null,
          null,
          "actions/attest",
          null,
          "actions/upload-artifact",
        ],
      },
      {
        // Attaches the signature and provenance files it checked against the sign job's outputs.
        name: "publish-release",
        jobKeys: ["needs", "runs-on", "timeout-minutes", "permissions", "steps"],
        stepKeys: [
          ["uses", "with"],
          ["uses", "with"],
          ["name", "env", "run"],
          ["name", "env", "run"],
        ],
        check: {
          env: [
            "MCPB_SIGSTORE_SHA256: ${{ needs.sign.outputs.mcpb_sigstore_sha256 }}",
            "SUMS_SIGSTORE_SHA256: ${{ needs.sign.outputs.sums_sigstore_sha256 }}",
            "INTOTO_SHA256: ${{ needs.sign.outputs.intoto_sha256 }}",
          ],
          run: [
            "|",
            'for sha in "$MCPB_SIGSTORE_SHA256" "$SUMS_SIGSTORE_SHA256" "$INTOTO_SHA256"; do',
            '[[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "Not a SHA-256: $sha" >&2; exit 1; }',
            "done",
            "cd signatures",
            `printf '%s  %s\\n' "$MCPB_SIGSTORE_SHA256" "nz-legislation-mcp.mcpb.sigstore.json" "$SUMS_SIGSTORE_SHA256" "SHA256SUMS.sigstore.json" "$INTOTO_SHA256" "nz-legislation-mcp.intoto.jsonl" > "$RUNNER_TEMP/signatures.sha256"`,
            'sha256sum --check --strict "$RUNNER_TEMP/signatures.sha256"',
          ],
        },
        sends: (step: string): boolean =>
          run(step).some((line) => line.startsWith("gh release upload ")),
        reads: (step: string): boolean =>
          run(step).some((line) => line.startsWith("gh release upload ")),
        readsEnv: ["GH_TOKEN: ${{ github.token }}", "TAG: ${{ needs.release-please.outputs.tag }}"],
        readsRun: [
          'gh release upload "$TAG" signatures/nz-legislation-mcp.mcpb.sigstore.json signatures/SHA256SUMS.sigstore.json signatures/nz-legislation-mcp.intoto.jsonl --clobber --repo "$GITHUB_REPOSITORY"',
        ],
        actions: ["step-security/harden-runner", "actions/download-artifact", null, null],
      },
    ];
    for (const expected of guarded) {
      const { name } = expected;
      const keys = jobKeys(job(name));
      expect(keys.has("if"), name).toBe(false);
      expect(keys.has("continue-on-error"), name).toBe(false);
      expect([...keys.keys()], name).toEqual(expected.jobKeys);

      const all = steps(job(name));
      const sendAt = all.findIndex(expected.sends);
      expect(all.filter(expected.sends), name).toHaveLength(1);
      const upToSend = all.slice(0, sendAt + 1);
      for (const step of upToSend) {
        expect(stepKeys(step), `${name}: ${step}`).not.toContain("if");
        expect(stepKeys(step), `${name}: ${step}`).not.toContain("continue-on-error");
      }
      expect(upToSend.map(stepKeys), name).toEqual(expected.stepKeys);
      expect(upToSend.map(action), name).toEqual(expected.actions);

      // One check, after every download and before the publish or upload, reading the job output.
      const checks = all.filter((step) => step.startsWith("name: Verify "));
      expect(checks, name).toHaveLength(1);
      const checkAt = all.indexOf(checks[0] ?? "");
      const downloads = all.flatMap((step, i) =>
        step.startsWith("uses: actions/download-artifact@") ? [i] : [],
      );
      expect(downloads.length, name).toBeGreaterThan(0);
      expect(Math.max(...downloads), name).toBeLessThan(checkAt);
      expect(checkAt, name).toBeLessThan(sendAt);
      expect(env(checks[0] ?? ""), name).toEqual(expected.check.env);
      expect(run(checks[0] ?? ""), name).toEqual(expected.check.run);

      // The step that uses the checked file reads the same job output as the check, and comes
      // after it.
      const readAt = all.findIndex(expected.reads);
      expect(readAt, name).toBeGreaterThan(checkAt);
      expect(env(all[readAt] ?? ""), name).toEqual(expected.readsEnv);
      expect(run(all[readAt] ?? ""), name).toEqual(expected.readsRun);
    }
    // The job outputs the checks compare against are the hashes computed in those jobs, not a
    // literal: bundle-build's is computed in the step pinned above, pack's in the step below.
    expect(nested(job("pack"), "outputs", 4)).toEqual([
      "      tarball: ${{ steps.pack.outputs.tarball }}",
      "      sha256: ${{ steps.pack.outputs.sha256 }}",
    ]);
    expect(nested(job("bundle-build"), "outputs", 4)).toEqual([
      "      sha256: ${{ steps.bundle.outputs.sha256 }}",
    ]);
    // The release is checked before it is packed, no pack step can be skipped, and the hash is
    // taken of the tarball just packed.
    const pack = steps(job("pack"));
    expect(pack.map(stepKeys)).toEqual([
      ["uses", "with"],
      ["uses", "with"],
      ["uses"],
      ["uses", "with"],
      ["run"],
      ["run"],
      ["run"],
      ["id", "run"],
      ["uses", "with"],
    ]);
    expect(pack.slice(4, 7).map(run)).toEqual([
      ["pnpm install --frozen-lockfile"],
      ["pnpm check"],
      ["node scripts/sync-release-files.mjs --check"],
    ]);
    expect(pack.map(action)).toEqual([
      "step-security/harden-runner",
      "actions/checkout",
      "pnpm/action-setup",
      "actions/setup-node",
      null,
      null,
      null,
      null,
      "actions/upload-artifact",
    ]);
    expect(run(pack[7] ?? "")).toEqual([
      "|",
      "mkdir -p npm-tarball",
      "pnpm pack --pack-destination npm-tarball",
      'tarball="$(cd npm-tarball && ls -- *.tgz)"',
      `sha="$(sha256sum -- "npm-tarball/$tarball" | cut -d' ' -f1)"`,
      'echo "tarball=$tarball" >> "$GITHUB_OUTPUT"',
      'echo "sha256=$sha" >> "$GITHUB_OUTPUT"',
      'echo "npm tarball: $tarball sha256 $sha" >> "$GITHUB_STEP_SUMMARY"',
    ]);
  });

  it("stops npm and the container if the bundle build fails", () => {
    expect(needs(job("npm"))).toEqual(["release-please", "pack", "bundle-build", "container-scan"]);
    expect(needs(job("container"))).toEqual([
      "release-please",
      "pack",
      "bundle-build",
      "container-scan",
    ]);
  });

  it("builds and scans both container architectures in a job that cannot publish (#136)", () => {
    const scan = job("container-scan");
    // Its own keys are exactly these: no environment (so it runs before the "release"
    // environment's gates, with nothing to approve or wait out), no continue-on-error, no outputs.
    expect([...jobKeys(scan).keys()]).toEqual([
      "name",
      "needs",
      "if",
      "strategy",
      "runs-on",
      "timeout-minutes",
      "permissions",
      "env",
      "steps",
    ]);
    // It runs on a release only, from the release tag.
    expect(needs(scan)).toEqual(["release-please"]);
    expect(jobKeys(scan).get("if")).toBe("needs.release-please.outputs.created == 'true'");
    expect(scan).toContain("          ref: ${{ needs.release-please.outputs.tag }}\n");
    expect(scan).toContain("          persist-credentials: false\n");
    // Its only permission is reading the repository.
    expect(jobKeys(scan).get("permissions")).toBe("");
    expect(nested(scan, "permissions", 4)).toEqual(["      contents: read"]);
    expect(scan).not.toMatch(/: write\b|write-all|id-token|packages|security-events/u);
    // Nothing that could publish, hold a credential, or let a failed scan pass.
    expect(scan).not.toMatch(
      /docker\/login-action|secrets\.|github\.token|push: true|push=true|upload-artifact/u,
    );
    expect(scan).not.toMatch(/continue-on-error|always\(\)|cancelled\(\)|failure\(\)/u);
    expect(scan).toContain("          load: true\n");
    // Its environment variables are the two pins and the switch that stops the build action
    // uploading a build record artifact. Nothing else: Trivy reads TRIVY_* variables as settings.
    expect(jobKeys(scan).get("env")).toBe("");
    expect(nested(scan, "env", 4).map((line) => line.replace(/: .*$/u, "").trim())).toEqual([
      "BUILDKIT_IMAGE",
      "TRIVY_VERSION",
      "DOCKER_BUILD_RECORD_UPLOAD",
    ]);
    expect(scan).toContain("      DOCKER_BUILD_RECORD_UPLOAD: false\n");
    // Both architectures, each on its own native runner, as the publishing job builds them, and
    // each reports its own result.
    const matrix = (text: string): string =>
      /\n {6}matrix:\n {8}include:\n((?: {10}.*\n)+)/u.exec(text)?.[1] ?? "";
    expect(matrix(scan)).toContain("arch: amd64");
    expect(matrix(scan)).toContain("arch: arm64");
    expect(matrix(scan)).toBe(matrix(called("build")));
    expect(nested(scan, "strategy", 4).slice(0, 2)).toEqual([
      "      fail-fast: false",
      "      matrix:",
    ]);
    expect(jobKeys(scan).get("runs-on")).toBe("${{ matrix.runner }}");
  });

  it("scans before publishing exactly as the publishing job scans (#136)", () => {
    // The publishing job (container.yml, build) scans the image it is about to push. The
    // pre-publish job must run that job's steps up to and including the scan, and nothing else:
    // the same actions at the same commits, the same Trivy install with its checksum check, and
    // the same scan settings. Only the tag reference differs (a job output here, an input there).
    const publishing = steps(called("build"));
    const scanAt = publishing.findIndex((step) => step.includes("aquasecurity/trivy-action@"));
    expect(scanAt).toBeGreaterThan(0);
    const expected = publishing
      .slice(0, scanAt + 1)
      .map((step) =>
        step.replace("ref: ${{ inputs.tag }}", "ref: ${{ needs.release-please.outputs.tag }}"),
      );
    const prePublish = steps(job("container-scan"));
    // Except the first step, harden-runner: each job has its own allow-list (#153; the publishing
    // job also pushes to ghcr.io), pinned in ./harden-runner.test.ts.
    expect(prePublish[0]?.split("\n")[0]).toBe(expected[0]?.split("\n")[0]);
    expect(prePublish[0]).toContain("step-security/harden-runner@");
    expect(prePublish.slice(1)).toEqual(expected.slice(1));
    expect(prePublish.length).toBe(expected.length);
    // Equal is not enough: both could be weakened together. So each step's own keys are pinned.
    // None has `if`, `continue-on-error` or a step-level `env`, except the Trivy install's two
    // variables, so no step can be switched off and no setting can reach Trivy another way.
    expect(prePublish.map(stepKeys)).toEqual([
      ["uses", "with"],
      ["uses", "with"],
      ["uses", "with"],
      ["name", "uses", "with"],
      ["name", "env", "run"],
      ["name", "uses", "with"],
    ]);
    const install = prePublish[4] ?? "";
    expect(install).toContain("name: Install Trivy (pinned, checksum verified)");
    expect(nested(`        ${install}`, "env", 8)).toEqual([
      "          TRIVY_ASSET: ${{ matrix.trivy }}",
      "          TRIVY_SHA256: ${{ matrix.trivy_sha256 }}",
    ]);
    expect(install).toContain("sha256sum --check --strict");
    expect(install).toContain("v${TRIVY_VERSION}/$tarball");
    expect(stepInputs(prePublish[3] ?? "")).toEqual([
      "context: .",
      "platforms: linux/${{ matrix.arch }}",
      "load: true",
      "tags: nz-legislation-mcp:release-scan",
    ]);
    // The scan is the last step. Its inputs are exactly these: it fails the job on a fixable
    // high or critical finding, and any other input (scanners, vuln-type, skip-dirs, skip-files,
    // trivyignores, ignore-policy, trivy-config and so on) would narrow it. `cache: false`: the
    // action restores nothing from the Actions cache, so no other job can hand this one a
    // vulnerability database, and Trivy downloads a fresh one.
    const scan = prePublish.at(-1) ?? "";
    expect(scan).toMatch(
      /^name: Scan before publishing .*\n {8}uses: aquasecurity\/trivy-action@[0-9a-f]{40} # v/u,
    );
    expect(stepInputs(scan)).toEqual([
      "skip-setup-trivy: true",
      "image-ref: nz-legislation-mcp:release-scan",
      "severity: HIGH,CRITICAL",
      "ignore-unfixed: true",
      'exit-code: "1"',
      "cache: false",
    ]);
    // The scanner runs before the publishing job logs in to the registry.
    expect(publishing.findIndex((step) => step.includes("docker/login-action@"))).toBeGreaterThan(
      scanAt,
    );
    // The values those steps read from the environment are the same in both workflows.
    for (const key of ["TRIVY_VERSION", "BUILDKIT_IMAGE"]) {
      expect(pin(workflow, key), key).toBe(pin(containerWorkflow, key));
    }
    expect(pin(workflow, "TRIVY_VERSION")).toMatch(/^"\d+\.\d+\.\d+"$/u);
    expect(pin(workflow, "BUILDKIT_IMAGE")).toMatch(/@sha256:[0-9a-f]{64}$/u);
  });

  it("gives Trivy no setting from the environment or from a file in the repository (#136)", () => {
    // Trivy reads every TRIVY_* variable as a setting, and the action's entrypoint reads
    // TRIVY_CMD as the program to run. The only such names in either workflow are the three the
    // install step uses.
    const names = [...commands(workflow + containerWorkflow).matchAll(/\bTRIVY_[A-Z0-9_]+/gu)];
    expect([...new Set(names.map((match) => match[0]))].sort()).toEqual([
      "TRIVY_ASSET",
      "TRIVY_SHA256",
      "TRIVY_VERSION",
    ]);
    // A step could still set a variable for the steps after it by writing to $GITHUB_ENV, with a
    // name built at run time that the check above cannot see. Neither workflow needs to.
    expect(workflow + containerWorkflow).not.toMatch(/GITHUB_ENV/u);
    // Variables can only be set where these tests look: release.yml has no workflow-level env,
    // container.yml's holds the image name and the two pins, and of all the jobs only
    // container-scan has a job-level env (pinned above).
    expect([...topLevelKeys(workflow).keys()]).toEqual([
      "name",
      "on",
      "permissions",
      "concurrency",
      "jobs",
    ]);
    expect([...topLevelKeys(containerWorkflow).keys()]).toEqual([
      "name",
      "on",
      "permissions",
      "env",
      "jobs",
    ]);
    expect(
      nested(commands(containerWorkflow), "env", 0).map((line) => line.replace(/: .*$/u, "")),
    ).toEqual(["  IMAGE", "  BUILDKIT_IMAGE", "  TRIVY_VERSION"]);
    const withEnv = (all: Map<string, string>): string[] =>
      [...all.keys()].filter((name) => jobKeys(all.get(name) ?? "").has("env"));
    expect(withEnv(all)).toEqual(["container-scan"]);
    expect(withEnv(jobs(containerWorkflow))).toEqual([]);
    // Trivy also reads .trivyignore, .trivyignore.yaml and trivy.yaml from the directory it runs
    // in, which is the checked-out repository, and the action keeps Trivy's database in
    // .cache/trivy inside it (its cache-dir default): a committed one would be used instead of a
    // fresh download. No file or directory whose name starts with "trivy" or ".trivy" may exist
    // anywhere in the repository, .cache included (build and dependency folders aside).
    const ignored = new Set([".git", "node_modules", "dist", "coverage", ".e2e-dist"]);
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue;
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (/^\.?trivy/iu.test(entry.name)) found.push(path);
        if (entry.isDirectory()) walk(path);
      }
    };
    walk("");
    expect(found).toEqual([]);
  });

  it("restores no Trivy database from the Actions cache in any scan (#136)", () => {
    // trivy-action restores and saves its cache directory through actions/cache unless
    // `cache: false`, and any job on a push to main can write that cache. Every scan, the pull
    // request scan included, turns it off, and no workflow here uses actions/cache itself.
    const scans = [
      ...steps(job("container-scan")),
      ...[...jobs(containerWorkflow).values()].flatMap(steps),
    ].filter((step) => step.includes("uses: aquasecurity/trivy-action@"));
    // The pull request scan, container-scan and the publishing scan: every use of the action.
    expect(scans).toHaveLength(3);
    expect(commands(workflow + containerWorkflow).split("aquasecurity/trivy-action@")).toHaveLength(
      4,
    );
    for (const scan of scans) expect(stepInputs(scan), scan).toContain("cache: false");
    expect(commands(workflow + containerWorkflow)).not.toMatch(/actions\/cache@|cache-dir:/u);
  });

  it("sees every job, and reads its permissions and environment however they are written", () => {
    // The parser throws on anything under `jobs:` it cannot place, so these lists are complete.
    // Every job uses only these keys, written as nested blocks where a one-line form could hide
    // something (`permissions: write-all`, `env: { ... }`, `steps: [...]`).
    const allowed = new Set([
      "name",
      "needs",
      "if",
      "strategy",
      "runs-on",
      "timeout-minutes",
      "environment",
      "permissions",
      "outputs",
      "env",
      "steps",
      "uses",
      "with",
    ]);
    const blocks = ["strategy", "permissions", "outputs", "env", "steps", "with"];
    for (const [file, text] of [
      ["release.yml", workflow],
      ["container.yml", containerWorkflow],
    ] as const) {
      // Without a job-level `permissions`, a job gets the workflow's: read-only.
      expect(topLevelKeys(text).get("permissions"), file).toBe("");
      expect(nested(commands(text), "permissions", 0), file).toEqual(["  contents: read"]);
      for (const [name, body] of jobs(text)) {
        const keys = jobKeys(body);
        expect(
          [...keys.keys()].filter((key) => !allowed.has(key)),
          `${file} ${name}`,
        ).toEqual([]);
        for (const key of blocks) expect(keys.get(key) ?? "", `${file} ${name} ${key}`).toBe("");
      }
      // No YAML anchor, alias or merge key, which could bring in keys these tests do not see.
      const shell = new Set(runLines(text).map(({ line }) => line));
      const yaml = text.split("\n").filter((line, i) => !shell.has(i + 1) && !/^\s*#/u.test(line));
      expect(
        yaml.filter((line) => /(?:^|\s)[&*][A-Za-z_]|<<:/u.test(line)),
        file,
      ).toEqual([]);
    }
  });

  it("lets no publishing job start unless both architectures were scanned (#136)", () => {
    // A publishing job is one that holds any permission beyond read (or `permissions` in a
    // one-line form such as write-all), uses an environment other than `release-pr` in any
    // form, or calls another workflow. A new one must be added here, and must wait for the scan.
    const publishes = (body: string): boolean => {
      const keys = jobKeys(body);
      const writes =
        (keys.get("permissions") ?? "") !== "" ||
        nested(body, "permissions", 4).some((line) => !/^ {6}[a-z-]+: (?:read|none)$/u.test(line));
      const environment = keys.get("environment");
      return (
        writes || (environment !== undefined && environment !== "release-pr") || keys.has("uses")
      );
    };
    const publishing = [...all.keys()].filter((name) => publishes(job(name)));
    expect(publishing).toEqual(["npm", "bundle", "sign", "container", "publish-release"]);
    // The four that publish each name the scan themselves, so none relies on another's needs.
    for (const name of ["npm", "bundle", "sign", "container"]) {
      expect(needs(job(name)), name).toContain("container-scan");
    }
    for (const name of publishing) expect([...ancestors(name)], name).toContain("container-scan");
    // Default deny: every job waits for the scan except these four, which hold no publishing
    // right, and the scan itself.
    const before = ["release-please", "sync-release-pr", "pack", "bundle-build", "container-scan"];
    for (const name of all.keys()) {
      if (before.includes(name)) continue;
      expect([...ancestors(name)], name).toContain("container-scan");
    }
    // A job runs only if every job it needs succeeded, unless its own condition says otherwise:
    // so no publishing job has a condition, and nothing in the workflow overrides a failure.
    const conditional = [...all.keys()].filter((name) => jobKeys(job(name)).has("if"));
    expect(conditional).toEqual(["release-please", "sync-release-pr", "pack", "container-scan"]);
    expect(commands(workflow)).not.toMatch(
      /always\(\)|cancelled\(\)|failure\(\)|continue-on-error/u,
    );
    // The same holds inside the called workflow for the jobs that publish, and no step of
    // theirs has a condition.
    for (const name of ["build", "merge"]) {
      expect(called(name), name).not.toMatch(
        /always\(\)|cancelled\(\)|failure\(\)|continue-on-error/u,
      );
      for (const step of steps(called(name))) expect(stepKeys(step), name).not.toContain("if");
    }
    expect([...jobs(containerWorkflow).keys()]).toEqual(["scan", "build", "merge"]);
    expect([...jobKeys(called("build")).keys()]).toEqual([
      "name",
      "if",
      "strategy",
      "runs-on",
      "timeout-minutes",
      "environment",
      "permissions",
      "outputs",
      "steps",
    ]);
    expect(jobKeys(called("build")).get("if")).toBe("github.event_name != 'pull_request'");
    expect(jobKeys(called("merge")).has("if")).toBe(false);
    expect(needs(called("merge"))).toEqual(["build"]);
  });

  it("publishes the tarball by local path, and CI dry-runs the same command (#77)", () => {
    // npm reads a bare "dir/file.tgz" as a GitHub user/repo, so a local tarball needs "./".
    const publish = (text: string): string[] =>
      runLines(text)
        .map(({ text: line }) => line.trim())
        .filter((line) => line.startsWith("npm publish "));
    const release = publish(workflow);
    expect(release).toEqual([
      'npm publish "./npm-tarball/$TARBALL" --access public --provenance --ignore-scripts',
    ]);
    const ci = publish(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
    expect(ci).toHaveLength(1);
    // The dry run is the release command without --provenance (it needs the release OIDC token).
    const words = (line: string): string[] => line.split(" ").sort();
    expect(words(ci[0] ?? "")).toEqual(
      words(`${(release[0] ?? "").replace(" --provenance", "")} --dry-run`),
    );
  });

  it("dry-runs a version npm has not published, so CI passes between releases (#82)", () => {
    // npm refuses even a dry run of a published version; the CI job moves to the next patch
    // version (without a git tag or scripts) before packing, and only there.
    const ciText = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    // The publish-dry-run job: from its key to the next top-level job, or the end of the file.
    const start = ciText.indexOf("\n  publish-dry-run:\n");
    expect(start).toBeGreaterThanOrEqual(0);
    const next = ciText.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/u);
    const job = runLines(next < 0 ? ciText.slice(start) : ciText.slice(start, start + 1 + next));
    const lines = job.map(({ text }) => text.trim());
    const at = (prefix: string): number => lines.findIndex((line) => line.startsWith(prefix));
    expect(lines).toContain("npm version patch --no-git-tag-version --ignore-scripts");
    expect(at("npm version patch")).toBeLessThan(at("pnpm pack"));
    expect(at("pnpm pack")).toBeLessThan(at("npm publish "));
    // The bump happens once in CI, and the release workflow never changes the version.
    const bump = /\bp?npm (?:version|pkg set)\b/u;
    expect(runLines(ciText).filter(({ text }) => bump.test(text))).toHaveLength(1);
    expect(workflow).not.toMatch(bump);
  });

  it("publishes npm with no install, no scripts and provenance", () => {
    const npm = job("npm");
    expect(npm).toContain("environment: release");
    expect(npm).toContain("--ignore-scripts");
    expect(npm).toContain("--provenance");
    expect(npm).not.toMatch(/pnpm|npm (?:install|ci)|npx/u);
  });

  it("writes release branches, pull requests and tags with the release App, not GITHUB_TOKEN (#53)", () => {
    const appStep =
      "uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc # v3.4.0";
    const rp = job("release-please");
    expect(rp).toContain(appStep);
    expect(rp).toContain("client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}");
    expect(rp).toContain("private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}");
    expect(rp).toContain("token: ${{ steps.app-token.outputs.token }}");
    expect(rp).toMatch(/permissions:\n {6}contents: read\n/u);
    // No job-level write permission (the App's own permission-* inputs are indented further).
    expect(rp).not.toMatch(/^ {6}(?:contents|pull-requests): write$/mu);
    // The App token is narrowed to what release-please needs.
    expect(rp).toContain("permission-contents: write");
    expect(rp).toContain("permission-pull-requests: write");

    const sync = job("sync-release-pr");
    expect(sync).toContain(appStep);
    expect(sync).toContain("client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}");
    expect(sync).toContain("private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}");
    expect(sync).toContain("token: ${{ steps.app-token.outputs.token }}");
    expect(sync).toMatch(/permissions:\n {6}contents: read\n/u);
    expect(sync).not.toContain("permission-pull-requests");
    expect(sync).not.toContain("github-actions[bot]");
    // The commit is attributed to the App's bot account: <id>+<slug>[bot]@users.noreply.github.com.
    expect(sync).toContain(
      'git config user.email "${bot_id}+${APP_SLUG}[bot]@users.noreply.github.com"',
    );
  });

  it("keeps the App key in a main-only environment and never in a shell step (#53)", () => {
    for (const name of ["release-please", "sync-release-pr"]) {
      expect(job(name), name).toContain("    environment: release-pr\n");
    }
    // The key appears exactly twice, each as the private-key input of an app-token step.
    const uses = workflow.split("secrets.RELEASE_APP_PRIVATE_KEY").length - 1;
    expect(uses).toBe(2);
    expect(workflow.split("private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}").length - 1).toBe(
      2,
    );
    for (const { line, text } of runLines(workflow)) {
      expect(text, `line ${String(line)}`).not.toContain("RELEASE_APP_PRIVATE_KEY");
    }
  });

  it("publishes the draft GitHub release only after every artefact is out", () => {
    const publish = job("publish-release");
    expect(publish).toContain("needs: [release-please, npm, bundle, sign, container]");
    expect(publish).toContain('gh release edit "$TAG" --draft=false');
  });

  it("signs and attests the checked bundle and SHA256SUMS, and attaches them before publishing (#164)", () => {
    const sign = job("sign");
    const signSteps = steps(sign);
    const run = (step: string): string[] =>
      runLines(`        ${step}`)
        .map(({ text }) => text.trim())
        .filter((text) => text !== "");
    const env = (step: string): string[] =>
      nested(`        ${step}`, "env", 8).map((line) => line.trim());
    const at = (all: string[], start: string): number => {
      const found = all.filter((step) => step.startsWith(start));
      if (found.length !== 1) throw new Error(`expected one step starting "${start}"`);
      return all.indexOf(found[0] ?? "");
    };

    // Every job's permissions, as written. Only the sign job may hold attestations: write, and
    // only npm, sign and the container may mint an OIDC token. No other job's rights changed.
    const permissions = Object.fromEntries(
      [...all.keys()].map((name) => [
        name,
        nested(job(name), "permissions", 4).map((line) => line.trim()),
      ]),
    );
    expect(permissions).toEqual({
      "release-please": ["contents: read"],
      "sync-release-pr": ["contents: read"],
      pack: ["contents: read"],
      "bundle-build": ["contents: read"],
      "container-scan": ["contents: read"],
      npm: ["contents: read", "id-token: write"],
      bundle: ["contents: write"],
      sign: ["contents: read", "id-token: write", "attestations: write"],
      container: ["contents: read", "packages: write", "id-token: write", "security-events: write"],
      "publish-release": ["contents: write"],
    });

    // It waits on the release environment with the other publishing jobs, for the same jobs.
    expect(jobKeys(sign).get("environment")).toBe("release");
    expect(needs(sign)).toEqual(["release-please", "pack", "bundle-build", "container-scan"]);

    // Order: check the files, install cosign, sign, attest, collect, hand over.
    const order = [
      at(signSteps, "name: Verify both artefacts and write SHA256SUMS"),
      at(signSteps, "name: Install cosign (pinned, checksum verified)"),
      at(signSteps, "name: Sign the bundle and SHA256SUMS"),
      at(signSteps, "id: attest"),
      at(signSteps, "id: signatures"),
      at(signSteps, "uses: actions/upload-artifact@"),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.at(-1)).toBe(signSteps.length - 1);

    // cosign comes from its GitHub release and is checked against a pinned SHA-256, exactly as
    // scheduled-security.yml installs it, at the same version and checksum.
    const install = signSteps[order[1] ?? -1] ?? "";
    const scheduled = readFileSync(join(ROOT, ".github/workflows/scheduled-security.yml"), "utf8");
    const scheduledInstall =
      steps(jobs(scheduled).get("signatures") ?? "").find((step) =>
        step.startsWith("name: Install cosign (pinned, checksum verified)"),
      ) ?? "";
    expect(run(install)).toEqual(run(scheduledInstall));
    expect(run(install)).toContain(
      'echo "$COSIGN_SHA256  $RUNNER_TEMP/cosign" | sha256sum --check --strict',
    );
    expect(env(install)).toEqual([
      `COSIGN_VERSION: ${pin(scheduled, "COSIGN_VERSION")}`,
      `COSIGN_SHA256: ${pin(scheduled, "COSIGN_SHA256")}`,
    ]);
    expect(pin(scheduled, "COSIGN_SHA256")).toMatch(/^[0-9a-f]{64}$/u);

    // The attestation's subjects are the two checked files, and nothing else is set.
    expect(stepInputs(signSteps[order[3] ?? -1] ?? "")).toEqual([
      "subject-path: |",
      "assets/nz-legislation-mcp.mcpb",
      "assets/SHA256SUMS",
    ]);

    // The files handed over are the two signatures and the attestation, and their SHA-256 are
    // the job outputs publish-release checks against.
    const collect = signSteps[order[4] ?? -1] ?? "";
    expect(env(collect)).toEqual(["PROVENANCE: ${{ steps.attest.outputs.bundle-path }}"]);
    expect(run(collect)).toEqual([
      "|",
      "mkdir -p signatures",
      "mv assets/nz-legislation-mcp.mcpb.sigstore.json assets/SHA256SUMS.sigstore.json signatures/",
      'cp -- "$PROVENANCE" signatures/nz-legislation-mcp.intoto.jsonl',
      "cd signatures",
      "{",
      `echo "mcpb_sigstore_sha256=$(sha256sum -- nz-legislation-mcp.mcpb.sigstore.json | cut -d' ' -f1)"`,
      `echo "sums_sigstore_sha256=$(sha256sum -- SHA256SUMS.sigstore.json | cut -d' ' -f1)"`,
      `echo "intoto_sha256=$(sha256sum -- nz-legislation-mcp.intoto.jsonl | cut -d' ' -f1)"`,
      '} >> "$GITHUB_OUTPUT"',
      'sha256sum -- * >> "$GITHUB_STEP_SUMMARY"',
    ]);
    expect(nested(sign, "outputs", 4)).toEqual([
      "      mcpb_sigstore_sha256: ${{ steps.signatures.outputs.mcpb_sigstore_sha256 }}",
      "      sums_sigstore_sha256: ${{ steps.signatures.outputs.sums_sigstore_sha256 }}",
      "      intoto_sha256: ${{ steps.signatures.outputs.intoto_sha256 }}",
    ]);
    expect(stepInputs(signSteps[order[5] ?? -1] ?? "")).toEqual([
      "name: release-signatures",
      "path: signatures/",
      "if-no-files-found: error",
      "retention-days: 7",
    ]);
    for (const [name, text] of all) {
      expect(artifacts(text, "upload").includes("release-signatures"), name).toBe(name === "sign");
      expect(artifacts(text, "download").includes("release-signatures"), name).toBe(
        name === "publish-release",
      );
    }

    // publish-release attaches them while the release is a draft: the upload is the step just
    // before the publish, which is the last step, and the release is published nowhere else.
    const publish = steps(job("publish-release"));
    const uploadAt = at(publish, "name: Attach the signature and provenance files to the release");
    const publishAt = at(publish, "name: Publish the release");
    expect(publishAt).toBe(publish.length - 1);
    expect(uploadAt).toBe(publishAt - 1);
    expect(run(publish[publishAt] ?? "")).toEqual([
      'gh release edit "$TAG" --draft=false --repo "$GITHUB_REPOSITORY"',
    ]);
    expect(commands(workflow).split("--draft=false")).toHaveLength(2);
    expect(needs(job("publish-release"))).toContain("sign");
    expect(needs(job("publish-release"))).toContain("bundle");
  });

  it("keeps ${{ }} expressions out of run steps, including multi-line bodies", () => {
    const lines = runLines(workflow);
    expect(lines.length).toBeGreaterThan(20);
    for (const { line, text } of lines) expect(text, `line ${String(line)}`).not.toContain("${{");
  });

  it("lets a re-run replace partly uploaded release assets", () => {
    expect(job("bundle")).toContain("gh release upload");
    expect(job("bundle")).toContain("--clobber");
  });
});

describe("release-please configuration", () => {
  const config = JSON.parse(readFileSync(join(ROOT, "release-please-config.json"), "utf8")) as {
    packages: Record<string, Record<string, unknown>>;
  };

  it("creates draft releases with their tags created at once", () => {
    expect(config.packages["."]).toMatchObject({ draft: true, "force-tag-creation": true });
  });

  it("leaves the generated CHANGELOG.md to release-please (Prettier ignores it)", async () => {
    const info = await getFileInfo(join(ROOT, "CHANGELOG.md"), {
      ignorePath: join(ROOT, ".prettierignore"),
    });
    expect(info.ignored).toBe(true);
  });
});

/** package.json fields, other than `dependencies`, that put packages in front of npm users. */
const OTHER_KINDS = [
  "optionalDependencies",
  "peerDependencies",
  "bundleDependencies",
  "bundledDependencies",
] as const;

describe("runtime dependencies (issue #127)", () => {
  // npm reads package.json, not pnpm-lock.yaml, when someone installs the published package. An
  // exact version there is what makes an npm install fetch the direct dependencies that CI tested.
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  } & Partial<Record<(typeof OTHER_KINDS)[number], unknown>>;

  /**
   * The root importer's `dependencies` in pnpm-lock.yaml (lockfile version 9), read as text so
   * that no YAML parser is needed: name, then `specifier` and `version` on the next two lines.
   * pnpm writes "(peer@version)" after the version of a package that has peers; that is dropped.
   */
  function lockedDependencies(): Record<string, { specifier: string; version: string }> {
    const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
    // From the root importer's "dependencies:" key to the next key at the same depth, or less.
    const block = /^ {2}\.:\n {4}dependencies:\n((?: {6,}.*\n)*)/mu.exec(lock)?.[1] ?? "";
    const entries = block.matchAll(
      /^ {6}'?([^':\n]+)'?:\n {8}specifier: (.+)\n {8}version: (.+)$/gmu,
    );
    return Object.fromEntries(
      [...entries].map((m) => [
        String(m[1]),
        { specifier: String(m[2]), version: String(m[3]).replace(/\(.*$/u, "") },
      ]),
    );
  }

  it("are exact versions in package.json: no range, tag, alias or address", () => {
    const names = Object.keys(pkg.dependencies);
    expect(names.length).toBeGreaterThan(0);
    // Three numbers and nothing else. A pre-release is not allowed: none is used, and allowing one
    // would be a decision to make when the need comes up.
    for (const name of names) expect(pkg.dependencies[name], name).toMatch(/^\d+\.\d+\.\d+$/u);
  });

  it("are the versions the lockfile resolves, so npm users get what CI tested", () => {
    // Same names, and for each one the lockfile's specifier and resolved version are both the
    // version in package.json. A lockfile these checks cannot read gives no names, and fails.
    const expected = Object.fromEntries(
      Object.entries(pkg.dependencies).map(([name, version]) => [
        name,
        { specifier: version, version },
      ]),
    );
    expect(lockedDependencies()).toEqual(expected);
  });

  it("has no other kind of dependency that npm installs or ships for users", () => {
    // Optional and peer dependencies are installed too, and bundled ones ship inside the tarball;
    // the checks above do not read any of them.
    for (const kind of OTHER_KINDS) expect(pkg[kind], kind).toBeUndefined();
  });

  it("has no pnpm overrides or hooks, so CI, the bundle and the container get the tree npm users get", () => {
    // An override, a package extension, a patch or a pnpmfile hook changes what pnpm installs (and
    // so what CI tests, and what the mcpb bundle and the container ship) but not what npm installs
    // from the published package. pnpm 11 reads these from pnpm-workspace.yaml and a pnpmfile, and
    // records them in the lockfile (overrides as `overrides:`, a package extension as
    // `packageExtensionsChecksum:`, a pnpmfile as `pnpmfileChecksum:`); it ignores the "pnpm",
    // "overrides" and "resolutions" fields of package.json (pnpm 11.27.1, checked on 20 December
    // 2026). A dev-only one is refused too: none is needed today, and allowing one would mean
    // telling dev-only from runtime packages here, a decision for when one is needed.
    expect(readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8")).not.toMatch(
      /^(?:overrides|packageExtensions|patchedDependencies|pnpmfile|globalPnpmfile):/mu,
    );
    expect(readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8")).not.toMatch(
      /^(?:overrides|packageExtensionsChecksum|patchedDependencies|pnpmfileChecksum):/mu,
    );
    expect(readdirSync(ROOT).filter((name) => name.startsWith(".pnpmfile."))).toEqual([]);
  });
});
