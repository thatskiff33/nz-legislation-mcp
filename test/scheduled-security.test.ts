// The scheduled security checks (issue #132) must keep running what CI and the release run, with
// no more access than they need, and must put nothing an outsider can influence into the issue
// they open. Workflow files are read as text.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobOf, runLines, stepOf } from "./workflow.js";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

const HARDEN_RUNNER =
  "      - uses: step-security/harden-runner@aebdcf6156ab6691adf63218240e476564a1ed4c # v2.23.0\n" +
  "        with:\n" +
  "          egress-policy: audit";

/** The part of a job or step from one line (the first that starts with `from`) to the end. */
function after(text: string, from: string): string {
  const at = text.indexOf(`\n${from}`);
  if (at < 0) throw new Error(`no line starting "${from}"`);
  return text.slice(at + 1);
}

/** Every ${{ }} expression in a text, in order. */
const expressions = (text: string): string[] =>
  [...text.matchAll(/\$\{\{.*?\}\}/gu)].map((m) => m[0]);

describe("scheduled security workflow", () => {
  const workflow = read(".github/workflows/scheduled-security.yml");
  const commands = workflow
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
  const audit = jobOf(workflow, "audit");
  const scan = jobOf(workflow, "scan");
  const report = jobOf(workflow, "report");

  it("runs every day off the hour and on request, and never for a pull request", () => {
    const on = /^on:\n((?: .*\n)+)/mu.exec(commands)?.[1] ?? "";
    const cron =
      /^ {2}schedule:\n {4}- cron: "(\d+) (\d+) \* \* \*"\n {2}workflow_dispatch:\n$/u.exec(on);
    expect(cron).not.toBeNull();
    // Daily at one fixed time, and not at minute 0, when GitHub's scheduled runs start late.
    expect(Number(cron?.[1])).toBeGreaterThan(0);
    expect(Number(cron?.[1])).toBeLessThan(60);
    expect(Number(cron?.[2])).toBeLessThan(24);
  });

  it("has the three jobs, each with a timeout and harden-runner as its first step", () => {
    const jobs = commands.slice(commands.indexOf("\njobs:\n"));
    expect([...jobs.matchAll(/^ {2}([a-z][a-z0-9-]*):\n/gmu)].map((m) => m[1])).toEqual([
      "audit",
      "scan",
      "report",
    ]);
    for (const job of [audit, scan, report]) {
      expect(job).toMatch(/^ {4}timeout-minutes: \d+$/mu);
      expect(after(job, "    steps:").startsWith(`    steps:\n${HARDEN_RUNNER}\n`)).toBe(true);
    }
  });

  it("gives each job only the access it needs, and no secret but the workflow token", () => {
    expect(commands).toContain("\npermissions: {}\n");
    expect(audit).toContain("\n    permissions:\n      contents: read\n    steps:\n");
    expect(scan).toContain("\n    permissions: {}\n    steps:\n");
    expect(report).toContain("\n    permissions:\n      issues: write\n    steps:\n");
    // One write permission in the whole file, and one use of the token: both in the report job.
    expect(commands.match(/: write\b/gu)).toHaveLength(1);
    expect(commands).not.toContain("secrets.");
    expect(commands.match(/github\.token|GITHUB_TOKEN/gu)).toEqual(["github.token"]);
    expect(report).toContain("          GH_TOKEN: ${{ github.token }}\n");
  });

  it("lets one run finish before the next starts, so two runs cannot open two issues", () => {
    expect(commands).toContain(
      "\nconcurrency:\n  group: scheduled-security\n  cancel-in-progress: false\n",
    );
  });

  it("keeps ${{ }} expressions out of run steps", () => {
    const lines = runLines(workflow);
    expect(lines.length).toBeGreaterThan(30);
    for (const { line, text } of lines) expect(text, `line ${String(line)}`).not.toContain("${{");
  });

  it("audits dependencies exactly as CI's dependency audit job does", () => {
    const ci = jobOf(read(".github/workflows/ci.yml"), "audit");
    expect(after(audit, "    steps:")).toBe(after(ci, "    steps:"));
    for (const line of ["    name: dependency audit", "    runs-on: ubuntu-latest"]) {
      expect(ci).toContain(`\n${line}\n`);
      expect(audit).toContain(`\n${line}\n`);
    }
    expect(/timeout-minutes: \d+/u.exec(audit)?.[0]).toBe(/timeout-minutes: \d+/u.exec(ci)?.[0]);
    expect(audit).toContain("      - run: pnpm audit --audit-level moderate\n");
  });

  describe("image scan", () => {
    const container = read(".github/workflows/container.yml");
    // The release's scan: the build job of container.yml, which scans before it pushes.
    const release = jobOf(container, "build");
    const scanStep = (job: string): string => stepOf(job, "uses: aquasecurity/trivy-action@");
    /** The step's "with:" settings, without the image it is pointed at. */
    const settings = (step: string): string[] =>
      after(step, "        with:")
        .split("\n")
        .slice(1)
        .filter((line) => !line.startsWith("          image-ref: "));

    it("uses the release's Trivy version, downloads and checksums", () => {
      const version = /^ {2}TRIVY_VERSION: "\d+\.\d+\.\d+"$/mu;
      expect(version.exec(workflow)?.[0]).toBeDefined();
      expect(version.exec(workflow)?.[0]).toBe(version.exec(container)?.[0]);
      const matrix = (job: string): string =>
        /\n {8}include:\n((?: {10,}.*\n)+)/u.exec(job)?.[1] ?? "none";
      expect(matrix(scan)).toBe(matrix(release));
      expect(matrix(scan)).toMatch(/arch: amd64\n(?:.*\n)+ {10}- arch: arm64\n/u);
      expect(matrix(scan).match(/trivy_sha256: [0-9a-f]{64}\n/gu)).toHaveLength(2);
      const install = "name: Install Trivy (pinned, checksum verified)";
      expect(stepOf(scan, install)).toBe(stepOf(release, install));
      expect(stepOf(scan, install)).toContain("sha256sum --check --strict");
    });

    it("uses the release's Trivy action and settings: fixable high and critical findings fail", () => {
      const [mine, theirs] = [scanStep(scan), scanStep(release)];
      const action = /uses: aquasecurity\/trivy-action@[0-9a-f]{40} # v[\d.]+/u;
      expect(action.exec(mine)?.[0]).toBeDefined();
      expect(action.exec(mine)?.[0]).toBe(action.exec(theirs)?.[0]);
      expect(settings(mine)).toEqual(settings(theirs));
      expect(settings(mine)).toEqual([
        "          skip-setup-trivy: true",
        "          severity: HIGH,CRITICAL",
        "          ignore-unfixed: true",
        '          exit-code: "1"',
        "          cache: false",
      ]);
      // The scan step must be able to fail the job, and nothing in it is switched off.
      expect(scan).not.toMatch(/continue-on-error|\|\| true/u);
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
      const image = /^ {2}IMAGE: ghcr\.io\/\$\{\{ github\.repository \}\}$/mu;
      expect(image.exec(workflow)?.[0]).toBeDefined();
      expect(image.exec(workflow)?.[0]).toBe(image.exec(container)?.[0]);
      const resolve = stepOf(scan, "id: resolve");
      expect(resolve).toContain('docker buildx imagetools inspect "$IMAGE:latest"');
      expect(resolve).toContain('.platform.os == "linux" and .platform.architecture == $arch');
      expect(resolve).toContain('[[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] ||');
      expect(scanStep(scan)).toContain(
        "          image-ref: ${{ env.IMAGE }}@${{ steps.resolve.outputs.digest }}\n",
      );
      expect(scan).not.toMatch(/login|checkout|GH_TOKEN|password/u);
    });
  });

  describe("report job", () => {
    const step = stepOf(report, "name: Open the issue, or comment on the open one");
    const script = runLines(`${report}\n`)
      .map(({ text }) => text)
      .join("\n");

    it("runs when either check did not pass, on main only", () => {
      expect(report).toContain("\n    needs: [audit, scan]\n");
      expect(report).toContain(
        "\n    if: ${{ always() && github.ref == 'refs/heads/main' && (needs.audit.result != 'success' || needs.scan.result != 'success') }}\n",
      );
    });

    it("checks nothing out and uses no action but harden-runner", () => {
      expect(report.match(/uses: .*/gu)).toEqual([HARDEN_RUNNER.split("\n")[0]?.trim().slice(2)]);
      expect(report).not.toMatch(/checkout|download-artifact/u);
    });

    it("takes in only the token and the two job results", () => {
      expect(after(step, "        env:").split("\n").slice(0, 6)).toEqual([
        "        env:",
        "          GH_TOKEN: ${{ github.token }}",
        "          AUDIT_RESULT: ${{ needs.audit.result }}",
        "          SCAN_RESULT: ${{ needs.scan.result }}",
        "          ISSUE_TITLE: Scheduled security checks failed",
        "        run: |",
      ]);
      // Nothing else from another job or step reaches this job: no outputs, no artifacts.
      expect(expressions(report).filter((e) => !e.includes("always()"))).toEqual([
        "${{ github.token }}",
        "${{ needs.audit.result }}",
        "${{ needs.scan.result }}",
      ]);
      expect(script).toContain('[[ "$result" =~ ^(success|failure|cancelled|skipped)$ ]] ||');
    });

    it("writes the issue from fixed wording, the run's address and the two results", () => {
      // Every shell and jq variable the script reads. The first six are set by the step or by
      // GitHub; the rest are made in the script from those and from the issue list.
      const variables = new Set([...script.matchAll(/\$\{?([A-Za-z_]+)/gu)].map((m) => m[1]));
      expect([...variables].sort()).toEqual(
        [
          "AUDIT_RESULT",
          "SCAN_RESULT",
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
      // The requests are JSON written by jq; no field flag builds one from text.
      expect(script).not.toMatch(/ -[fF] | --(?:raw-)?field /u);
    });
  });
});
