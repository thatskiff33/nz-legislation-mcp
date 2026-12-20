// The scheduled security checks (issue #132) must keep running what CI and the release run, with
// no more access than they need, and must put nothing an outsider can influence into the issue
// they open. Workflow files are read as text, with the strict parser of ./workflow.ts, which
// throws on any job, key or step it cannot place, so nothing can be hidden from these tests.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

// The first line of every job's first step. Its inputs (block mode and each job's allow-list,
// #133) are pinned for every workflow in ./harden-runner.test.ts.
const HARDEN_RUNNER =
  "uses: step-security/harden-runner@a0aec960f8e7f7f2a0335a089fb53d28a4bedeab # v2.24.0";

// The reviewed text of the three steps whose shell decides whether a check passes or a failure is
// reported: the cosign install, the signature verification and the report. Comment lines are left
// out (the parser drops them). The targeted checks below say what each part is for; these pin the
// whole script, because an edit to its control flow (an early exit, the loop over tags, the retry
// loop, how `failed` or `verified` is set) can keep every targeted line in place. Any such change
// must change these constants, so that review sees it.
const INSTALL_COSIGN_STEP = [
  "name: Install cosign (pinned, checksum verified)",
  "        run: |",
  '          curl -fsSL --retry 3 -o "$RUNNER_TEMP/cosign" \\',
  '            "https://github.com/sigstore/cosign/releases/download/v${COSIGN_VERSION}/cosign-linux-amd64"',
  '          echo "$COSIGN_SHA256  $RUNNER_TEMP/cosign" | sha256sum --check --strict',
  '          mkdir -p "$RUNNER_TEMP/cosign-bin"',
  '          install -m 0755 "$RUNNER_TEMP/cosign" "$RUNNER_TEMP/cosign-bin/cosign"',
  '          echo "$RUNNER_TEMP/cosign-bin" >> "$GITHUB_PATH"',
].join("\n");

const VERIFY_STEP = [
  "name: Verify the signature of every published tag",
  "        run: |",
  "          set -euo pipefail",
  '          repo="${IMAGE#ghcr.io/}"',
  '          curl -fsS --retry 3 "https://ghcr.io/token?scope=repository:$repo:pull" \\',
  "            | jq -r '.token | strings | \"Authorization: Bearer \" + .' \\",
  '            | curl -fsS --retry 3 -H @- -D "$RUNNER_TEMP/tags.headers" -o "$RUNNER_TEMP/tags.json" \\',
  '              "https://ghcr.io/v2/$repo/tags/list?n=1000"',
  "          if grep -qi '^link:' \"$RUNNER_TEMP/tags.headers\"; then",
  '            echo "The tag list has more than one page" >&2',
  "            exit 1",
  "          fi",
  '          jq -e \'.tags | type == "array" and all(type == "string")\' "$RUNNER_TEMP/tags.json" > /dev/null \\',
  '            || { echo "The registry did not return a list of tags" >&2; exit 1; }',
  "          signature='sha256-[0-9a-f]{64}(?:\\.(?:sig|att|sbom))?'",
  "          release='latest|[0-9]+\\.[0-9]+(?:\\.[0-9]+)?'",
  '          other="$(jq --arg s "$signature" --arg r "$release" \\',
  '            \'[.tags[] | select(test("\\\\A(?:" + $s + "|" + $r + ")\\\\z") | not)] | length\' "$RUNNER_TEMP/tags.json")"',
  '          mapfile -t tags < <(jq -r --arg r "$release" \'.tags[] | select(test("\\\\A(?:" + $r + ")\\\\z"))\' "$RUNNER_TEMP/tags.json")',
  "          failed=0",
  '          if [[ "$other" != 0 ]]; then',
  '            echo "The registry has $other tag(s) that are not a release version, latest or a signature" >&2',
  "            failed=1",
  "          fi",
  '          if [[ " ${tags[*]} " != *" latest "* ]]; then',
  '            echo "The registry has no latest tag" >&2',
  "            failed=1",
  "          fi",
  '          echo "| Tag | Digest | Signed by container.yml on main |" >> "$GITHUB_STEP_SUMMARY"',
  '          echo "| --- | --- | --- |" >> "$GITHUB_STEP_SUMMARY"',
  '          for tag in "${tags[@]}"; do',
  '            digest="$(docker buildx imagetools inspect "$IMAGE:$tag" --format \'{{json .Manifest}}\' | jq -r \'.digest\')" || digest=""',
  '            if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then',
  '              echo "$IMAGE:$tag could not be resolved to a digest" >&2',
  '              echo "| $tag | not resolved | no |" >> "$GITHUB_STEP_SUMMARY"',
  "              failed=1",
  "              continue",
  "            fi",
  "            verified=no",
  "            for attempt in 1 2 3; do",
  '              if cosign verify "$IMAGE@$digest" --certificate-oidc-issuer "$CERT_ISSUER" --certificate-identity "$CERT_IDENTITY" > /dev/null; then',
  "                verified=yes",
  "                break",
  "              fi",
  "              if (( attempt < 3 )); then sleep 15; fi",
  "            done",
  '            echo "| $tag | $digest | $verified |" >> "$GITHUB_STEP_SUMMARY"',
  '            if [[ "$verified" != yes ]]; then',
  '              echo "$IMAGE:$tag ($digest) did not verify" >&2',
  "              failed=1",
  "            fi",
  "          done",
  "          if (( failed )); then exit 1; fi",
].join("\n");

const REPORT_STEP = [
  "name: Open the issue, or comment on the open one",
  "        env:",
  "          GH_TOKEN: ${{ github.token }}",
  "          AUDIT_RESULT: ${{ needs.audit.result }}",
  "          SCAN_RESULT: ${{ needs.scan.result }}",
  "          SIGNATURES_RESULT: ${{ needs.signatures.result }}",
  "          ISSUE_TITLE: Scheduled security checks failed",
  "        run: |",
  "          set -euo pipefail",
  '          for result in "$AUDIT_RESULT" "$SCAN_RESULT" "$SIGNATURES_RESULT"; do',
  '            [[ "$result" =~ ^(success|failure|cancelled|skipped)$ ]] || { echo "Unexpected job result" >&2; exit 1; }',
  "          done",
  "          body=\"$(printf '%s\\n' \\",
  '            "The scheduled security checks (.github/workflows/scheduled-security.yml) did not pass." \\',
  '            "" \\',
  '            "- Dependency audit of main: $AUDIT_RESULT" \\',
  '            "- Scan of the newest published container image (linux/amd64 and linux/arm64): $SCAN_RESULT" \\',
  '            "- Signatures of the published image tags: $SIGNATURES_RESULT" \\',
  '            "" \\',
  '            "Run: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \\',
  '            "" \\',
  '            "The findings are in that run\'s job logs. They are not copied here on purpose. What to do next is in docs/development.md (\\"Security fix fast path\\"). Close this issue once a run passes; until then each run that does not pass adds a comment.")"',
  '          numbers="$(gh api --paginate "repos/$GITHUB_REPOSITORY/issues?state=open&sort=created&direction=asc&per_page=100" \\',
  '            | jq -r --arg title "$ISSUE_TITLE" \'.[] | select(has("pull_request") | not) | select(.title == $title and .user.login == "github-actions[bot]") | .number\')"',
  "          number=\"${numbers%%$'\\n'*}\"",
  '          if [[ -n "$number" ]]; then',
  '            [[ "$number" =~ ^[0-9]+$ ]] || { echo "Not an issue number" >&2; exit 1; }',
  "            jq -n --arg body \"$body\" '{body: $body}' \\",
  "              | gh api --method POST \"repos/$GITHUB_REPOSITORY/issues/$number/comments\" --input - --jq '.html_url'",
  "          else",
  '            jq -n --arg title "$ISSUE_TITLE" --arg body "$body" \'{title: $title, body: $body, labels: ["security"]}\' \\',
  '              | gh api --method POST "repos/$GITHUB_REPOSITORY/issues" --input - \\',
  '                --jq \'if any(.labels[]; .name == "security") then .html_url else error("opened without the security label") end\'',
  "          fi",
].join("\n");

/** Every ${{ }} expression in a text, in order. */
const expressions = (text: string): string[] =>
  [...text.matchAll(/\$\{\{.*?\}\}/gu)].map((m) => m[0]);

/** One job of a parsed workflow, by id. */
function jobIn(all: Map<string, string>, id: string): string {
  const text = all.get(id);
  if (text === undefined) throw new Error(`no job "${id}"`);
  return text;
}

/** The one step of a job that contains a line, so a test cannot pick up the wrong one. */
function stepWith(job: string, containing: string): string {
  const found = steps(job).filter((step) => step.includes(containing));
  if (found.length !== 1) {
    throw new Error(`expected one step containing "${containing}", found ${String(found.length)}`);
  }
  return String(found[0]);
}

/** The `KEY: value` entries of an `env:` block, in order. */
const envOf = (lines: readonly string[]): [string, string][] =>
  lines.map((line) => {
    const entry = /^\s*([A-Z_][A-Z0-9_]*): (.*)$/u.exec(line);
    if (entry === null) throw new Error(`not an env entry: "${line}"`);
    return [String(entry[1]), String(entry[2])];
  });

describe("scheduled security workflow", () => {
  const workflow = read(".github/workflows/scheduled-security.yml");
  const text = commands(workflow);
  const all = jobs(workflow);
  const audit = jobIn(all, "audit");
  const scan = jobIn(all, "scan");
  const signatures = jobIn(all, "signatures");
  const report = jobIn(all, "report");

  it("runs every day off the hour and on request, and never for a pull request", () => {
    const on = /^on:\n((?: .*\n)+)/mu.exec(text)?.[1] ?? "";
    const cron =
      /^ {2}schedule:\n {4}- cron: "(\d+) (\d+) \* \* \*"\n {2}workflow_dispatch:\n$/u.exec(on);
    expect(cron).not.toBeNull();
    // Daily at one fixed time, and not at minute 0, when GitHub's scheduled runs start late.
    expect(Number(cron?.[1])).toBeGreaterThan(0);
    expect(Number(cron?.[1])).toBeLessThan(60);
    expect(Number(cron?.[2])).toBeLessThan(24);
  });

  it("has the four jobs, each with a timeout and harden-runner as its first step", () => {
    // jobs() throws on anything under jobs: it cannot place, so this list is complete.
    expect([...all.keys()]).toEqual(["audit", "scan", "signatures", "report"]);
    expect([...topLevelKeys(workflow).keys()]).toEqual([
      "name",
      "on",
      "permissions",
      "concurrency",
      "env",
      "jobs",
    ]);
    for (const job of all.values()) {
      expect(jobKeys(job).get("timeout-minutes")).toMatch(/^\d+$/u);
      expect(steps(job)[0]?.split("\n")[0]).toBe(HARDEN_RUNNER);
      expect(stepInputs(steps(job)[0] ?? "")[0]).toBe("egress-policy: block");
    }
  });

  it("lets no check be switched off or pass when it fails", () => {
    // Each job's keys are exactly these: no `if` on a check, no `continue-on-error`, no `env`
    // except the signature check's (pinned below), and block values written as blocks.
    expect([...jobKeys(audit).keys()]).toEqual([
      "name",
      "runs-on",
      "timeout-minutes",
      "permissions",
      "steps",
    ]);
    expect([...jobKeys(scan).keys()]).toEqual([
      "name",
      "strategy",
      "runs-on",
      "timeout-minutes",
      "permissions",
      "steps",
    ]);
    expect([...jobKeys(signatures).keys()]).toEqual([
      "name",
      "runs-on",
      "timeout-minutes",
      "permissions",
      "env",
      "steps",
    ]);
    expect([...jobKeys(report).keys()]).toEqual([
      "name",
      "needs",
      "if",
      "runs-on",
      "timeout-minutes",
      "permissions",
      "steps",
    ]);
    // Each step's keys too: none has `if` or `continue-on-error`, and only these have `env`.
    expect(steps(audit).map(stepKeys)).toEqual([
      ["uses", "with"],
      ["uses", "with"],
      ["uses"],
      ["uses", "with"],
      ["run"],
    ]);
    expect(steps(scan).map(stepKeys)).toEqual([
      ["uses", "with"],
      ["id", "name", "env", "run"],
      ["name", "env", "run"],
      ["name", "uses", "with"],
    ]);
    expect(steps(signatures).map(stepKeys)).toEqual([
      ["uses", "with"],
      ["name", "run"],
      ["name", "run"],
    ]);
    expect(steps(report).map(stepKeys)).toEqual([
      ["uses", "with"],
      ["name", "env", "run"],
    ]);
    expect(text).not.toMatch(/continue-on-error|\|\| true|set \+e|set -x/u);
    // always() only in the report job's condition.
    expect(text.match(/always\(\)|cancelled\(\)|failure\(\)/gu)).toEqual(["always()"]);
    expect(jobKeys(report).get("if")).toContain("always()");
  });

  it("sets variables only where these tests look", () => {
    // The workflow-level env is the image name and the Trivy version.
    expect(envOf(nested(text, "env", 0))).toEqual([
      ["IMAGE", "ghcr.io/${{ github.repository }}"],
      ["TRIVY_VERSION", '"0.70.0"'],
    ]);
    // Trivy reads every TRIVY_* variable as a setting (TRIVY_PKG_TYPES=library hides the image's
    // operating system packages), and cosign reads COSIGN_*, SIGSTORE_* and TUF_* variables (a
    // repository to look for signatures in, a trust root). The only such names are these.
    const names = [...text.matchAll(/\b(?:TRIVY|COSIGN|SIGSTORE|TUF)_[A-Z0-9_]*/gu)];
    expect([...new Set(names.map((m) => m[0]))].sort()).toEqual([
      "COSIGN_SHA256",
      "COSIGN_VERSION",
      "TRIVY_ASSET",
      "TRIVY_SHA256",
      "TRIVY_VERSION",
    ]);
    // A step could set a variable for the steps after it by writing to $GITHUB_ENV, with a name
    // built at run time that the check above cannot see. No step needs to.
    expect(workflow).not.toMatch(/GITHUB_ENV/u);
    // No YAML anchor, alias or merge key, which could bring in keys these tests do not see.
    const shell = new Set(runLines(workflow).map(({ line }) => line));
    const yaml = workflow
      .split("\n")
      .filter((line, i) => !shell.has(i + 1) && !/^\s*#/u.test(line));
    expect(yaml.filter((line) => /(?:^|\s)[&*][A-Za-z_]|<<:/u.test(line))).toEqual([]);
  });

  it("gives each job only the access it needs, and no secret but the workflow token", () => {
    expect(topLevelKeys(workflow).get("permissions")).toBe("{}");
    expect(jobKeys(audit).get("permissions")).toBe("");
    expect(nested(audit, "permissions", 4)).toEqual(["      contents: read"]);
    expect(jobKeys(scan).get("permissions")).toBe("{}");
    expect(jobKeys(signatures).get("permissions")).toBe("{}");
    expect(jobKeys(report).get("permissions")).toBe("");
    expect(nested(report, "permissions", 4)).toEqual(["      issues: write"]);
    // One write permission in the whole file, and one use of the token: both in the report job.
    expect(text.match(/: write\b|write-all/gu)).toHaveLength(1);
    expect(text).not.toContain("secrets.");
    expect(text.match(/github\.token|GITHUB_TOKEN/gu)).toEqual(["github.token"]);
    expect(report).toContain("          GH_TOKEN: ${{ github.token }}\n");
  });

  it("lets one run on each branch finish before the next starts, so two cannot open two issues", () => {
    // Keyed by branch: a run started by hand on another branch cannot displace a pending
    // scheduled run on main (a group holds one running and one pending run).
    expect(nested(text, "concurrency", 0)).toEqual([
      "  group: scheduled-security-${{ github.ref }}",
      "  cancel-in-progress: false",
    ]);
  });

  it("keeps ${{ }} expressions out of run steps", () => {
    const lines = runLines(workflow);
    expect(lines.length).toBeGreaterThan(60);
    for (const { line, text: shell } of lines) {
      expect(shell, `line ${String(line)}`).not.toContain("${{");
    }
  });

  it("audits dependencies exactly as CI's dependency audit job does", () => {
    const ci = jobIn(jobs(read(".github/workflows/ci.yml")), "audit");
    expect(steps(audit)).toEqual(steps(ci));
    for (const key of ["name", "runs-on", "timeout-minutes"]) {
      expect(jobKeys(audit).get(key), key).toBe(jobKeys(ci).get(key));
    }
    expect(jobKeys(audit).get("name")).toBe("dependency audit");
    expect(steps(audit).at(-1)).toBe("run: pnpm audit --audit-level moderate");
  });

  describe("image scan", () => {
    const container = read(".github/workflows/container.yml");
    // The release's scan: the build job of container.yml, which scans before it pushes.
    const release = jobIn(jobs(container), "build");
    const scanStep = (job: string): string => stepWith(job, "uses: aquasecurity/trivy-action@");
    /** The step's inputs, without the image it is pointed at. */
    const settings = (step: string): string[] =>
      stepInputs(step).filter((line) => !line.startsWith("image-ref: "));

    it("uses the release's Trivy version, downloads and checksums", () => {
      const version = (file: string): string | undefined =>
        envOf(nested(commands(file), "env", 0)).find(([name]) => name === "TRIVY_VERSION")?.[1];
      expect(version(workflow)).toMatch(/^"\d+\.\d+\.\d+"$/u);
      expect(version(workflow)).toBe(version(container));
      const matrix = (job: string): string => nested(job, "strategy", 4).join("\n");
      expect(matrix(scan)).toContain("      fail-fast: false\n");
      // The release's matrix, with the release's own fail-fast setting set aside.
      const include = (job: string): string => matrix(job).replace(/^ {6}fail-fast: .*\n/mu, "");
      expect(include(scan)).toBe(include(release));
      expect(include(scan)).toMatch(/arch: amd64\n(?:.*\n)+ {10}- arch: arm64\n/u);
      expect(include(scan).match(/trivy_sha256: [0-9a-f]{64}(?:\n|$)/gu)).toHaveLength(2);
      const install = "name: Install Trivy (pinned, checksum verified)";
      expect(stepWith(scan, install)).toBe(stepWith(release, install));
      expect(stepWith(scan, install)).toContain("sha256sum --check --strict");
    });

    it("uses the release's Trivy action and settings: fixable high and critical findings fail", () => {
      const [mine, theirs] = [scanStep(scan), scanStep(release)];
      const action = /uses: aquasecurity\/trivy-action@[0-9a-f]{40} # v[\d.]+/u;
      expect(action.exec(mine)?.[0]).toBeDefined();
      expect(action.exec(mine)?.[0]).toBe(action.exec(theirs)?.[0]);
      // Every input but the image, `cache` included (#139 turned the cache off in container.yml).
      expect(settings(mine)).toEqual(settings(theirs));
      expect(settings(mine)).toEqual([
        "skip-setup-trivy: true",
        "severity: HIGH,CRITICAL",
        "ignore-unfixed: true",
        'exit-code: "1"',
        "cache: false",
      ]);
      // A run on main would otherwise save a Trivy database to the default branch's Actions
      // cache, where a later scan could restore it. Asserted on its own, so that it still holds
      // if the release's scan ever changes.
      expect(stepInputs(mine)).toContain("cache: false");
      expect(text).not.toMatch(/actions\/cache@|cache-dir:/u);
    });

    it("has no ignore or configuration file that one scan would read and the other not", () => {
      // The release scans in a checkout; this job has none. Neither has a finding excepted.
      for (const name of [".trivyignore", ".trivyignore.yaml", ".trivyignore.yml", "trivy.yaml"]) {
        expect(existsSync(join(ROOT, name)), name).toBe(false);
      }
      expect(container).not.toMatch(/trivyignores|trivy-config|ignore-policy/u);
      expect(workflow).not.toMatch(/trivyignores|trivy-config|ignore-policy/u);
    });

    it("scans the image the latest tag points to, by digest, without credentials or a checkout", () => {
      expect(envOf(nested(commands(container), "env", 0))[0]).toEqual([
        "IMAGE",
        "ghcr.io/${{ github.repository }}",
      ]);
      const resolve = stepWith(scan, "id: resolve");
      expect(resolve).toContain('docker buildx imagetools inspect "$IMAGE:latest"');
      expect(resolve).toContain('.platform.os == "linux" and .platform.architecture == $arch');
      expect(resolve).toContain('[[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] ||');
      expect(stepInputs(scanStep(scan))).toContain(
        "image-ref: ${{ env.IMAGE }}@${{ steps.resolve.outputs.digest }}",
      );
      expect(scan).not.toMatch(/login|checkout|GH_TOKEN|password/u);
    });
  });

  describe("signature check", () => {
    const env = new Map(envOf(nested(signatures, "env", 4)));
    const install = String(steps(signatures)[1]);
    const verify = String(steps(signatures)[2]);
    const docs = read("docs/self-hosting.md");

    it("installs a pinned cosign of at least 3.1.6 from its release, checksum verified", () => {
      expect([...env.keys()]).toEqual([
        "COSIGN_VERSION",
        "COSIGN_SHA256",
        "CERT_ISSUER",
        "CERT_IDENTITY",
      ]);
      // 3.1.6 fixes GHSA-8984-84r5-8mvx in `cosign verify`; earlier versions are affected.
      const version = /^"(\d+)\.(\d+)\.(\d+)"$/u.exec(env.get("COSIGN_VERSION") ?? "");
      expect(version).not.toBeNull();
      const [major, minor, patch] = (version ?? []).slice(1).map(Number);
      expect(
        Number(major) * 1e6 + Number(minor) * 1e3 + Number(patch),
        "COSIGN_VERSION",
      ).toBeGreaterThanOrEqual(3_001_006);
      expect(env.get("COSIGN_SHA256")).toMatch(/^[0-9a-f]{64}$/u);
      expect(install).toMatch(/^name: Install cosign \(pinned, checksum verified\)\n/u);
      expect(install).toContain(
        '"https://github.com/sigstore/cosign/releases/download/v${COSIGN_VERSION}/cosign-linux-amd64"',
      );
      expect(install).toContain(
        'echo "$COSIGN_SHA256  $RUNNER_TEMP/cosign" | sha256sum --check --strict',
      );
      // No installer action: its default cosign may be an affected version.
      expect(text).not.toContain("cosign-installer");
      expect(docs).toContain("Use cosign v3.1.6 or later.");
    });

    it("checks the identity and issuer that docs/self-hosting.md tells users to check", () => {
      // The flags of the verification command users are given, read from the documentation.
      const flag = (name: string): string[] =>
        [...docs.matchAll(new RegExp(`^ +--${name} (\\S+)(?: \\\\)?$`, "gmu"))].map((m) =>
          String(m[1]),
        );
      expect(flag("certificate-oidc-issuer")).toEqual([env.get("CERT_ISSUER")]);
      expect(flag("certificate-identity")).toEqual([env.get("CERT_IDENTITY")]);
      expect(env.get("CERT_IDENTITY")).toBe(
        "https://github.com/thatskiff33/nz-legislation-mcp/.github/workflows/container.yml@refs/heads/main",
      );
      // One verification, with exactly these flags, and nothing that loosens it.
      expect(verify.match(/cosign /gu)).toHaveLength(1);
      expect(verify).toContain(
        'cosign verify "$IMAGE@$digest" --certificate-oidc-issuer "$CERT_ISSUER" --certificate-identity "$CERT_IDENTITY" > /dev/null; then',
      );
      expect(text).not.toMatch(
        /certificate-identity-regexp|certificate-oidc-issuer-regexp|--insecure|--offline|--allow-insecure|--private-infrastructure|--trusted-root|--key\b/u,
      );
    });

    it("runs exactly the reviewed install and verification scripts", () => {
      expect(install).toBe(INSTALL_COSIGN_STEP);
      expect(verify).toBe(VERIFY_STEP);
    });

    it("lists the tags anonymously, never keeping the token, and reads one whole page", () => {
      expect(verify).toMatch(/^name: Verify the signature of every published tag\n/u);
      expect(verify).toContain("set -euo pipefail");
      // The token passes from the first request to the second through a pipe.
      expect(verify).toContain(
        'curl -fsS --retry 3 "https://ghcr.io/token?scope=repository:$repo:pull" \\\n' +
          "            | jq -r '.token | strings | \"Authorization: Bearer \" + .' \\\n" +
          '            | curl -fsS --retry 3 -H @- -D "$RUNNER_TEMP/tags.headers" -o "$RUNNER_TEMP/tags.json" \\\n' +
          '              "https://ghcr.io/v2/$repo/tags/list?n=1000"\n',
      );
      // Those are the only two mentions: no variable or file holds the token.
      expect(verify.match(/token/giu)).toHaveLength(2);
      expect(verify).toContain(`if grep -qi '^link:' "$RUNNER_TEMP/tags.headers"; then`);
      expect(verify).not.toMatch(/add-mask|--verbose|curl -v|\bcat\b/u);
    });

    it("checks every release tag and latest, and fails on any other tag", () => {
      // Matched as whole strings, so a name with a line break cannot pass as two.
      expect(verify).toContain("signature='sha256-[0-9a-f]{64}(?:\\.(?:sig|att|sbom))?'");
      expect(verify).toContain("release='latest|[0-9]+\\.[0-9]+(?:\\.[0-9]+)?'");
      expect(verify).toContain(
        `'[.tags[] | select(test("\\\\A(?:" + $s + "|" + $r + ")\\\\z") | not)] | length'`,
      );
      expect(verify).toContain(
        `mapfile -t tags < <(jq -r --arg r "$release" '.tags[] | select(test("\\\\A(?:" + $r + ")\\\\z"))'`,
      );
      expect(verify).toContain('if [[ "$other" != 0 ]]; then');
      expect(verify).toContain('if [[ " ${tags[*]} " != *" latest "* ]]; then');
      // Each tag is resolved as the documentation resolves it, and must give a digest.
      expect(verify).toContain(
        `docker buildx imagetools inspect "$IMAGE:$tag" --format '{{json .Manifest}}' | jq -r '.digest'`,
      );
      expect(verify).toContain('if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then');
      // Three tries, then a failure; any failure fails the job at the end.
      expect(verify).toContain("for attempt in 1 2 3; do");
      expect(verify.match(/failed=1/gu)).toHaveLength(4);
      expect(verify.trimEnd().endsWith("if (( failed )); then exit 1; fi")).toBe(true);
    });
  });

  describe("report job", () => {
    const step = stepWith(report, "name: Open the issue, or comment on the open one");
    const script = runLines(`${report}\n`)
      .map(({ text: line }) => line)
      .join("\n");

    it("runs exactly the reviewed script", () => {
      expect(step).toBe(REPORT_STEP);
    });

    it("runs when any check did not pass, on main only", () => {
      expect(needs(report)).toEqual(["audit", "scan", "signatures"]);
      expect(jobKeys(report).get("if")).toBe(
        "${{ always() && github.ref == 'refs/heads/main' && (needs.audit.result != 'success' || needs.scan.result != 'success' || needs.signatures.result != 'success') }}",
      );
    });

    it("checks nothing out and uses no action but harden-runner", () => {
      expect(report.match(/uses: .*/gu)).toEqual([HARDEN_RUNNER]);
      expect(report).not.toMatch(/checkout|download-artifact/u);
    });

    it("takes in only the token and the three job results", () => {
      expect(nested(`        ${step}`, "env", 8)).toEqual([
        "          GH_TOKEN: ${{ github.token }}",
        "          AUDIT_RESULT: ${{ needs.audit.result }}",
        "          SCAN_RESULT: ${{ needs.scan.result }}",
        "          SIGNATURES_RESULT: ${{ needs.signatures.result }}",
        "          ISSUE_TITLE: Scheduled security checks failed",
      ]);
      // Nothing else from another job or step reaches this job: no outputs, no artifacts.
      expect(expressions(report).filter((e) => !e.includes("always()"))).toEqual([
        "${{ github.token }}",
        "${{ needs.audit.result }}",
        "${{ needs.scan.result }}",
        "${{ needs.signatures.result }}",
      ]);
      expect(script).toContain(
        'for result in "$AUDIT_RESULT" "$SCAN_RESULT" "$SIGNATURES_RESULT"; do',
      );
      expect(script).toContain('[[ "$result" =~ ^(success|failure|cancelled|skipped)$ ]] ||');
    });

    it("writes the issue from fixed wording, the run's address and the three results", () => {
      // Every shell and jq variable the script reads. The first seven are set by the step or by
      // GitHub; the rest are made in the script from those and from the issue list.
      const variables = new Set([...script.matchAll(/\$\{?([A-Za-z_]+)/gu)].map((m) => m[1]));
      expect([...variables].sort()).toEqual(
        [
          "AUDIT_RESULT",
          "SCAN_RESULT",
          "SIGNATURES_RESULT",
          "ISSUE_TITLE",
          "GITHUB_SERVER_URL",
          "GITHUB_REPOSITORY",
          "GITHUB_RUN_ID",
          "result",
          "body",
          "numbers",
          "number",
          "title",
        ].sort(),
      );
      expect(script).toContain(
        '"Run: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"',
      );
      expect(script).toContain('"- Signatures of the published image tags: $SIGNATURES_RESULT"');
      // Two command substitutions only: one builds the text, one reads the list of open issues.
      expect(script.match(/\$\(/gu)).toHaveLength(2);
    });

    it("finds its own open issue by exact title and author, and labels a new one security", () => {
      expect(script).toContain("issues?state=open&sort=created&direction=asc&per_page=100");
      expect(script).toContain('select(.title == $title and .user.login == "github-actions[bot]")');
      expect(script).toContain('select(has("pull_request") | not)');
      expect(script).toContain('{title: $title, body: $body, labels: ["security"]}');
      expect(script).toContain('"repos/$GITHUB_REPOSITORY/issues/$number/comments" --input -');
      expect(script).toContain('"repos/$GITHUB_REPOSITORY/issues" --input -');
      // GitHub drops a new issue's labels without an error when the token cannot set them, so
      // the step fails unless the issue it opened has the label.
      expect(script).toContain(
        `--jq 'if any(.labels[]; .name == "security") then .html_url else error("opened without the security label") end'`,
      );
      // The requests are JSON written by jq; no field flag builds one from text.
      expect(script).not.toMatch(/ -[fF] | --(?:raw-)?field /u);
    });
  });
});
