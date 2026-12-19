// Container build guarantees that must not regress (issue #38). Files are read as text.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runLines } from "./workflow.js";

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
