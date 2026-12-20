// Outbound traffic from CI (issues #133 and #153): every job starts with harden-runner, and every
// job blocks outbound traffic except to its own reviewed list of hosts. Workflow files are read as
// text, with the strict parser of ./workflow.ts, which throws on any job, key or step it cannot
// place.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobKeys, jobs, stepInputs, stepKeys, steps } from "./workflow.js";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

const HARDEN_RUNNER =
  "uses: step-security/harden-runner@a0aec960f8e7f7f2a0335a089fb53d28a4bedeab # v2.24.0";

/** A job of release.yml that calls a workflow of this repository instead of running steps. */
const CALLS = { file: "release.yml", job: "container", uses: "./.github/workflows/container.yml" };

const NPM = ["github.com:443", "registry.npmjs.org:443"];

/** Docker Hub: the registry, its token service, and the two blob hosts runs have been sent to. */
const DOCKER_HUB = [
  "auth.docker.io:443",
  "docker-images-prod.s3.dualstack.us-east-1.amazonaws.com:443",
  "production.cloudfront.docker.com:443",
  "registry-1.docker.io:443",
];

/** Building the image and scanning it with Trivy (container.yml scan, release.yml container-scan). */
const IMAGE_SCAN = [
  "api.github.com:443",
  "check.trivy.dev:443",
  "gcr.io:443",
  "github.com:443",
  "mirror.gcr.io:443",
  "registry.npmjs.org:443",
  "release-assets.githubusercontent.com:443",
  ...DOCKER_HUB,
].sort();

/**
 * Each job's allow-list, as reviewed (#133 and #153; the evidence for each host is in the pull
 * requests). A host added to a workflow must be added here too, so that review sees it.
 */
const ALLOWED: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "ci.yml": { check: NPM, audit: NPM, bundle: NPM, "publish-dry-run": NPM },
  "container.yml": {
    scan: IMAGE_SCAN,
    build: [...IMAGE_SCAN, "ghcr.io:443"].sort(),
    merge: [
      ...DOCKER_HUB,
      "api.github.com:443",
      "fulcio.sigstore.dev:443",
      "ghcr.io:443",
      "github.com:443",
      "pkg-containers.githubusercontent.com:443",
      // cosign-installer's public key download, with cosign-release pinned (#145).
      "raw.githubusercontent.com:443",
      "rekor.sigstore.dev:443",
      "release-assets.githubusercontent.com:443",
      "timestamp.sigstore.dev:443",
      "tuf-repo-cdn.sigstore.dev:443",
    ].sort(),
  },
  "codeql.yml": {
    analyse: [
      "api.github.com:443",
      "github.com:443",
      "release-assets.githubusercontent.com:443",
      "uploads.github.com:443",
    ],
  },
  "dependency-review.yml": {
    review: [
      "api.deps.dev:443",
      "api.github.com:443",
      "api.securityscorecards.dev:443",
      "github.com:443",
    ],
  },
  "release.yml": {
    "release-please": ["api.github.com:443"],
    "sync-release-pr": ["api.github.com:443", "github.com:443"],
    pack: ["api.github.com:443", ...NPM],
    "bundle-build": ["api.github.com:443", ...NPM],
    "container-scan": IMAGE_SCAN,
    npm: ["fulcio.sigstore.dev:443", "registry.npmjs.org:443", "rekor.sigstore.dev:443"],
    bundle: ["api.github.com:443", "uploads.github.com:443"],
    // Inferred from #168's source and review; 1.1.1 is the first release to run them.
    sign: [
      "api.github.com:443",
      "fulcio.sigstore.dev:443",
      "github.com:443",
      "rekor.sigstore.dev:443",
      "release-assets.githubusercontent.com:443",
      "timestamp.sigstore.dev:443",
      "tuf-repo-cdn.sigstore.dev:443",
    ],
    "publish-release": ["api.github.com:443", "uploads.github.com:443"],
  },
  "scheduled-security.yml": {
    audit: NPM,
    scan: [
      "check.trivy.dev:443",
      "ghcr.io:443",
      "github.com:443",
      "mirror.gcr.io:443",
      "pkg-containers.githubusercontent.com:443",
      "release-assets.githubusercontent.com:443",
    ],
    signatures: [
      "ghcr.io:443",
      "github.com:443",
      "pkg-containers.githubusercontent.com:443",
      "release-assets.githubusercontent.com:443",
      "tuf-repo-cdn.sigstore.dev:443",
    ],
    report: ["api.github.com:443"],
  },
  "scorecard.yml": {
    analysis: [
      "api.deps.dev:443",
      "api.github.com:443",
      "api.osv.dev:443",
      "api.scorecard.dev:443",
      "fulcio.sigstore.dev:443",
      "github.com:443",
      "oss-fuzz-build-logs.storage.googleapis.com:443",
      "rekor.sigstore.dev:443",
      "tuf-repo-cdn.sigstore.dev:443",
      "www.bestpractices.dev:443",
    ],
  },
  "secret-scan.yml": {
    gitleaks: ["api.github.com:443", "github.com:443", "release-assets.githubusercontent.com:443"],
  },
};

/** What a job's harden-runner step allows, or why it does not block. */
type Egress =
  { readonly policy: "audit" } | { readonly policy: "block"; readonly hosts: readonly string[] };

/**
 * The egress settings of a job's harden-runner step, read strictly: the step must be the job's
 * first, have only `uses` and `with`, and have exactly `egress-policy: audit`, or exactly
 * `egress-policy: block` then `allowed-endpoints: >` with one host:port per line. Any other
 * input (a policy from StepSecurity's store, a deny list, telemetry switched off) is an error,
 * because each can change what is allowed without the list here changing.
 */
function egressOf(job: string): Egress {
  const first = steps(job)[0] ?? "";
  if (first.split("\n")[0] !== HARDEN_RUNNER)
    throw new Error("harden-runner is not the first step");
  if (stepKeys(first).join(",") !== "uses,with") throw new Error("unexpected harden-runner keys");
  const [policy, list, ...hosts] = stepInputs(first);
  if (policy === "egress-policy: audit" && list === undefined) return { policy: "audit" };
  if (policy !== "egress-policy: block" || list !== "allowed-endpoints: >") {
    throw new Error(`unexpected harden-runner inputs: ${stepInputs(first).join(" | ")}`);
  }
  for (const host of hosts) {
    // A name and a port; no wildcard, no scheme, no path, no second entry on the line.
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{1,5}$/u.test(host)) {
      throw new Error(`not a host:port: "${host}"`);
    }
  }
  return { policy: "block", hosts };
}

describe("harden-runner in every workflow", () => {
  const files = readdirSync(join(ROOT, ".github/workflows")).filter((name) =>
    /\.ya?ml$/u.test(name),
  );
  const all = files.map((file) => ({ file, jobs: jobs(read(`.github/workflows/${file}`)) }));

  it("covers every workflow", () => {
    expect([...files].sort()).toEqual(Object.keys(ALLOWED).sort());
  });

  it("starts every job with harden-runner, except the one that calls container.yml", () => {
    for (const { file, jobs: found } of all) {
      for (const [id, job] of found) {
        if (file === CALLS.file && id === CALLS.job) {
          expect(jobKeys(job).get("uses")).toBe(CALLS.uses);
          expect(steps(job)).toEqual([]);
          continue;
        }
        expect(steps(job)[0]?.split("\n")[0], `${file} ${id}`).toBe(HARDEN_RUNNER);
      }
    }
  });

  it("blocks outbound traffic in every job, to its own list", () => {
    for (const [file, expected] of Object.entries(ALLOWED)) {
      const found = new Map(
        [...(all.find((workflow) => workflow.file === file)?.jobs ?? [])].filter(
          ([id]) => !(file === CALLS.file && id === CALLS.job),
        ),
      );
      expect([...found.keys()], file).toEqual(Object.keys(expected));
      for (const [id, job] of found) {
        const egress = egressOf(job);
        expect(egress.policy, `${file} ${id}`).toBe("block");
        const hosts = egress.policy === "block" ? egress.hosts : [];
        expect(hosts.length, `${file} ${id}`).toBeGreaterThan(0);
        // Sorted and without repeats, so a diff shows exactly what was added or taken away.
        expect(hosts, `${file} ${id}`).toEqual([...new Set(hosts)].sort());
        expect(hosts, `${file} ${id}`).toEqual(expected[id]);
      }
    }
  });

  it("reads each allow-list from the raw file: every line is one host:port at the list's indent", () => {
    // The parser drops comment lines, but inside a `>` block a line starting with "#" is text,
    // and harden-runner would allow it as a host. So the lists are also read from the file as it
    // is, comments included: each line under `allowed-endpoints: >` must be one host:port, at
    // exactly two spaces deeper than the key, up to the first line at the key's indent or less.
    let lists = 0;
    for (const file of files) {
      const lines = read(`.github/workflows/${file}`).split("\n");
      lines.forEach((line, i) => {
        const key = /^( *)allowed-endpoints: >$/u.exec(line);
        if (key === null) return;
        lists += 1;
        const indent = (key[1] ?? "").length;
        const host = new RegExp(
          `^ {${String(indent + 2)}}[a-z0-9-]+(?:\\.[a-z0-9-]+)+:\\d{1,5}$`,
          "u",
        );
        for (const body of lines.slice(i + 1)) {
          if (body.trim() !== "" && body.length - body.trimStart().length <= indent) break;
          expect(body, `${file} line ${String(i + 1)}`).toMatch(host);
        }
      });
    }
    // One list per job in block mode, so none is read only by the parser.
    expect(lists).toBe(Object.values(ALLOWED).flatMap((byJob) => Object.keys(byJob)).length);
  });
});

describe("egressOf", () => {
  const job = (...inputs: string[]): string =>
    [
      "  job:",
      "    steps:",
      `      - ${HARDEN_RUNNER}`,
      "        with:",
      ...inputs.map((line) => `          ${line}`),
      "      - run: true",
      "",
    ].join("\n");

  it("reads audit mode, and block mode with its hosts", () => {
    expect(egressOf(job("egress-policy: audit"))).toEqual({ policy: "audit" });
    expect(
      egressOf(job("egress-policy: block", "allowed-endpoints: >", "  github.com:443")),
    ).toEqual({ policy: "block", hosts: ["github.com:443"] });
  });

  it.each([
    ["a list on one line", ["egress-policy: block", 'allowed-endpoints: "github.com:443"']],
    ["a wildcard", ["egress-policy: block", "allowed-endpoints: >", "  *.github.com:443"]],
    ["no port", ["egress-policy: block", "allowed-endpoints: >", "  github.com"]],
    ["two on a line", ["egress-policy: block", "allowed-endpoints: >", "  a.com:443 b.com:443"]],
    ["a policy from the store", ["egress-policy: block", "use-policy-store: true"]],
    ["audit with a list", ["egress-policy: audit", "allowed-endpoints: >", "  github.com:443"]],
    ["telemetry off", ["egress-policy: audit", "disable-telemetry: true"]],
    ["no policy", ["allowed-endpoints: >", "  github.com:443"]],
  ])("refuses %s", (_name, inputs) => {
    expect(() => egressOf(job(...inputs))).toThrow();
  });

  it("refuses a job whose first step is not harden-runner, or has other keys", () => {
    expect(() => egressOf(job("egress-policy: audit").replace(HARDEN_RUNNER, "run: true"))).toThrow(
      "not the first step",
    );
    expect(() =>
      egressOf(
        job("egress-policy: audit").replace("        with:", "        if: false\n        with:"),
      ),
    ).toThrow("unexpected harden-runner keys");
  });
});
