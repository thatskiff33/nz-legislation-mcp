// Container build guarantees that must not regress (issue #38). Files are read as text.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commands, jobKeys, jobs, nested, runLines, stepInputs, steps } from "./workflow.js";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const DIGEST = /@sha256:[0-9a-f]{64}\b/u;

describe("container workflow", () => {
  const workflow = read(".github/workflows/container.yml");

  it("uses no emulator: each architecture builds on its own native runner", () => {
    expect(workflow).not.toMatch(/setup-qemu-action|binfmt/u);
    expect(workflow).not.toMatch(/platforms: linux\/amd64,linux\/arm64/u);
    expect(workflow).toContain("runner: ubuntu-24.04-arm");
    expect(workflow).toContain("platforms: linux/${{ matrix.arch }}");
  });

  it("pins the BuildKit builder image by digest for every buildx setup", () => {
    const pinned = /BUILDKIT_IMAGE: moby\/buildkit:v[\d.]+(@sha256:[0-9a-f]{64})$/mu.exec(workflow);
    expect(pinned).not.toBeNull();
    const setups = workflow.split("docker/setup-buildx-action@").length - 1;
    const withImage = workflow.split("driver-opts: image=${{ env.BUILDKIT_IMAGE }}").length - 1;
    expect(setups).toBeGreaterThan(0);
    expect(withImage).toBe(setups);
  });

  it("verifies Trivy downloads against a pinned SHA-256 for each architecture", () => {
    for (const asset of ["Linux-64bit", "Linux-ARM64"]) {
      expect(workflow).toMatch(
        new RegExp(`trivy: ${asset}\\n\\s+trivy_sha256: [0-9a-f]{64}\\n`, "u"),
      );
    }
    expect(workflow).toContain("sha256sum --check --strict");
  });

  it("lets only the merge job mint a signing token", () => {
    const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
    const job = (name: string): string => {
      const start = jobs.indexOf(`\n  ${name}:\n`);
      const next = jobs.slice(start + 1).search(/\n {2}[a-z-]+:\n/u);
      return next < 0 ? jobs.slice(start) : jobs.slice(start, start + 1 + next);
    };
    expect(job("build")).not.toContain("id-token");
    expect(job("scan")).not.toContain("id-token");
    expect(job("merge")).toContain("id-token: write");
    // The scanner runs before any registry login in the build job.
    const build = job("build");
    expect(build.indexOf("trivy-action@")).toBeLessThan(build.indexOf("docker/login-action@"));
  });

  it("installs cosign before the registry login and before any tag is created (#136)", () => {
    // A failed installer download must stop the merge job before it tags anything, so it cannot
    // leave tags pushed and unsigned. Comment lines are left out: they are not steps.
    const jobs = workflow
      .slice(workflow.indexOf("\njobs:\n"))
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
    const merge = jobs.slice(jobs.indexOf("\n  merge:\n"));
    const at = (text: string): number => merge.indexOf(text);
    const installer = at("      - uses: sigstore/cosign-installer@");
    expect(installer).toBeGreaterThan(0);
    expect(installer).toBeLessThan(at("docker/login-action@"));
    expect(installer).toBeLessThan(at("docker buildx imagetools create"));
    expect(at("docker buildx imagetools create")).toBeLessThan(at("cosign sign "));
    // One installer, one tagging command and one signing command in the whole workflow.
    for (const once of ["sigstore/cosign-installer@", "imagetools create", "cosign sign "]) {
      expect(jobs.split(once).length - 1, once).toBe(1);
    }
  });

  it("checks the tagged index holds exactly the images just built before signing", () => {
    expect(workflow).toContain('[[ -n "$expected" && "$expected" == "$actual" ]]');
  });

  it("pushes by digest, then tags and signs the merged image by digest", () => {
    expect(workflow).toContain("push-by-digest=true");
    expect(workflow).toContain("docker buildx imagetools create");
    expect(workflow).toContain('cosign sign --yes --recursive "${IMAGE}@${DIGEST}"');
  });

  it("keeps ${{ }} expressions out of run steps", () => {
    for (const { line, text } of runLines(workflow)) {
      expect(text, `line ${String(line)}`).not.toContain("${{");
    }
  });

  describe("the digests merge tags and signs (#145)", () => {
    const job = (name: string): string => {
      const text = jobs(workflow).get(name);
      if (text === undefined) throw new Error(`container.yml has no job "${name}"`);
      return text;
    };
    const build = job("build");
    const merge = job("merge");
    /** The one step of a job whose first line starts with the given text. */
    const step = (body: string, first: string): string => {
      const found = steps(body).filter((text) => (text.split("\n")[0] ?? "").startsWith(first));
      if (found.length !== 1) throw new Error(`expected one step "${first}"`);
      return String(found[0]);
    };
    const mergeStep = step(merge, "id: merge");
    /** A step's shell lines, trimmed, without blank or comment lines (comments may change). */
    const shell = (text: string): string[] =>
      runLines(`        ${text}`)
        .map(({ text: line }) => line.trim())
        .filter((line) => line !== "" && line !== "|" && !line.startsWith("#"));

    it("has each build leg set only its own architecture's output", () => {
      // GitHub combines a matrix's outputs from every leg, in no set order, and does not set an
      // empty output, so one leg's empty value cannot overwrite the other leg's digest.
      expect(jobKeys(build).get("outputs")).toBe("");
      expect(nested(build, "outputs", 4)).toEqual([
        "      digest-amd64: ${{ matrix.arch == 'amd64' && steps.build.outputs.digest || '' }}",
        "      digest-arm64: ${{ matrix.arch == 'arm64' && steps.build.outputs.digest || '' }}",
      ]);
      // Exactly those two legs, so each output has one leg that sets it.
      expect(commands(build).match(/^ +- arch: .*$/gmu)).toEqual([
        "          - arch: amd64",
        "          - arch: arm64",
      ]);
      // The step the outputs read is the push by digest.
      expect(step(build, "id: build")).toMatch(/^id: build\n {8}name: Push by digest/u);
    });

    it("reads the outputs only through the merge step's env", () => {
      expect(nested(`        ${mergeStep}`, "env", 8)).toEqual([
        "          DIGEST_AMD64: ${{ needs.build.outputs.digest-amd64 }}",
        "          DIGEST_ARM64: ${{ needs.build.outputs.digest-arm64 }}",
        "          TAGS: ${{ steps.meta.outputs.tags }}",
        "          VERSION: ${{ steps.meta.outputs.version }}",
      ]);
      // Nowhere else in the workflow: not in a run step, an input or another env.
      expect(commands(workflow).match(/needs\.build\.outputs/gu)).toHaveLength(2);
    });

    it("checks both outputs, and the digest files against them, before tagging", () => {
      const lines = shell(mergeStep);
      // The step starts with these checks, in this order, before it uses any digest.
      expect(lines.slice(0, 9)).toEqual([
        '[[ "$DIGEST_AMD64" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "No amd64 digest from build" >&2; exit 1; }',
        '[[ "$DIGEST_ARM64" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "No arm64 digest from build" >&2; exit 1; }',
        '[[ "$DIGEST_AMD64" != "$DIGEST_ARM64" ]] || { echo "Both builds report one digest" >&2; exit 1; }',
        '[[ -f "${DIGEST_AMD64#sha256:}" && -f "${DIGEST_ARM64#sha256:}" \\',
        '&& "$(find . -mindepth 1 -maxdepth 1 -printf x)" == xx ]] || {',
        `echo "The digest files do not match the build jobs' outputs; not signing." >&2`,
        "exit 1",
        "}",
        'sources=("$IMAGE@$DIGEST_AMD64" "$IMAGE@$DIGEST_ARM64")',
      ]);
      // Those two are the only images merged: nothing else sets or adds to the list, and nothing
      // reads the file names for use.
      const rest = lines.slice(9).join("\n");
      expect(rest).not.toMatch(/\bsources\+?=|\(\*\)|\bfind\b|\bls\b/u);
      // After it is built, the list is only read: its two reads are the only uses of the name.
      expect(rest.match(/\bsources\b/gu)).toHaveLength(2);
      expect(rest.match(/"\$\{sources\[@\]\}"/gu)).toHaveLength(2);
      expect(rest.match(/imagetools create/gu)).toHaveLength(1);
      expect(rest).toContain('docker buildx imagetools create "${tags[@]}" "${sources[@]}"');
      // The files checked are the build legs' artifacts, downloaded where the step runs.
      expect(mergeStep).toContain("\n        working-directory: ${{ runner.temp }}/digests\n");
      expect(stepInputs(step(merge, "uses: actions/download-artifact@"))).toEqual([
        "pattern: digests-*",
        "merge-multiple: true",
        "path: ${{ runner.temp }}/digests",
      ]);
    });

    it("signs with a pinned cosign of at least 3.1.6", () => {
      // 3.1.6 fixes the cosign advisories of 3 December 2026. The installer's default version
      // moves with the action, so the version is pinned here.
      const inputs = stepInputs(step(merge, "uses: sigstore/cosign-installer@"));
      expect(inputs).toHaveLength(1);
      const version = /^cosign-release: v3\.(\d+)\.(\d+)$/u.exec(inputs[0] ?? "");
      expect(version, inputs[0]).not.toBeNull();
      const [minor, patch] = [Number(version?.[1]), Number(version?.[2])];
      expect(minor > 1 || (minor === 1 && patch >= 6), inputs[0]).toBe(true);
    });
  });
});

describe("Dockerfile", () => {
  const dockerfile = read("Dockerfile");

  it("pulls no unpinned frontend or base image", () => {
    expect(dockerfile).not.toMatch(/^#\s*syntax=/mu);
    const froms = dockerfile.split("\n").filter((line) => line.startsWith("FROM "));
    expect(froms.length).toBeGreaterThan(0);
    for (const from of froms) {
      if (/^FROM \w+ AS /u.test(from)) continue; // a previous stage, not an image
      expect(from, from).toMatch(DIGEST);
    }
  });

  it("has a health check that needs no shell", () => {
    expect(dockerfile).toMatch(
      /^HEALTHCHECK .*\\\n {2}CMD \["\/nodejs\/bin\/node", "-e", ".*\/healthz/mu,
    );
  });
});

describe("deploy/", () => {
  it("never builds over a published image name in the main Compose file", () => {
    const compose = read("deploy/docker-compose.yml");
    expect(compose).not.toMatch(/^\s+build:/mu);
    const build = read("deploy/docker-compose.build.yml");
    expect(build).toMatch(/^\s+build:/mu);
    expect(build).toContain("image: nz-legislation-mcp:local");
  });

  it("starts Caddy only once the server is healthy", () => {
    expect(read("deploy/docker-compose.yml")).toMatch(
      /depends_on:\n\s+mcp:\n\s+condition: service_healthy/u,
    );
  });
});
