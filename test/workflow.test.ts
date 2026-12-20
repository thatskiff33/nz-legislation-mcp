// The workflow tests rely on ./workflow.ts seeing every job, key and step (#136). These cases
// show it sees every job id GitHub accepts and refuses what it cannot place, so a job cannot be
// hidden from the release tests by how it is written.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  commands,
  jobKeys,
  jobs,
  needs,
  runLines,
  stepKeys,
  steps,
  topLevelKeys,
} from "./workflow.js";

const file = (body: string): string => `name: Test\non:\n  push:\njobs:\n${body}`;
const job = "    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";

describe("workflow helpers", () => {
  it("sees every job id GitHub accepts, with its keys and steps", () => {
    const found = jobs(file(`  a_b:\n${job}\n  _c-1:\n${job}  # a comment\n  D:\n${job}`));
    expect([...found.keys()]).toEqual(["a_b", "_c-1", "D"]);
    const body = found.get("a_b") ?? "";
    expect([...jobKeys(body).keys()]).toEqual(["runs-on", "steps"]);
    expect(steps(body)).toEqual(["run: echo hi"]);
    expect(stepKeys(steps(body)[0] ?? "")).toEqual(["run"]);
  });

  it("reads one-line values as written, so a mapping or write-all cannot pass as a name", () => {
    const body = "  x:\n    environment: { name: release }\n    permissions: write-all\n";
    const keys = jobKeys(jobs(file(body)).get("x") ?? "");
    expect(keys.get("environment")).toBe("{ name: release }");
    expect(keys.get("permissions")).toBe("write-all");
  });

  it.each([
    ["a quoted job id", `  "quoted":\n${job}`],
    ["a job written on one line", "  x: { runs-on: ubuntu-latest }\n"],
    ["a job id GitHub does not accept", `  1x:\n${job}`],
    ["a job id given twice", `  x:\n${job}  x:\n${job}`],
    ["an odd indentation", `  x:\n${job}   y: 1\n`],
    ["a tab", `  x:\n${job}\t\tz: 1\n`],
    ["a top-level key after jobs", `  x:\n${job}env:\n  A: b\n`],
  ])("refuses %s under jobs:", (_name, body) => {
    expect(() => jobs(file(body))).toThrow();
  });

  it("refuses a workflow without exactly one top-level jobs: key", () => {
    expect(() => jobs("name: Test\n")).toThrow("exactly one");
    expect(() => jobs(`jobs:\n  x:\n${job}jobs:\n`)).toThrow("exactly one");
  });

  it.each(["|", "|-", "|+", ">", ">-", "|2", "| # a comment"])(
    "reads every line of a run: %s block as shell",
    (indicator) => {
      const lines = runLines(
        `      - run: ${indicator}\n          echo one\n          echo \${{ x }}`,
      );
      expect(lines.map(({ text }) => text.trim())).toEqual([
        indicator,
        "echo one",
        "echo ${{ x }}",
      ]);
    },
  );

  it("reads the continuation lines of a one-line run: as part of the command", () => {
    const lines = runLines("      - run: sha256sum --check\n          || true\n        env:\n");
    expect(lines.map(({ text }) => text.trim())).toEqual(["sha256sum --check", "|| true"]);
  });

  it("refuses keys it cannot read plainly", () => {
    expect(() => topLevelKeys('name: Test\n"on": push\n')).toThrow("not a plain key");
    expect(() => topLevelKeys("name: a\nname: b\n")).toThrow("appears twice");
    expect(() => jobKeys('  x:\n    "if": true\n')).toThrow("not a plain key");
    expect(() => stepKeys("{ uses: a/b@c }")).toThrow("not a plain key");
    expect(() => steps("  x:\n    steps:\n      run: echo hi\n")).toThrow("not a step");
    expect(() => needs("  x:\n    needs:\n      - a\n")).toThrow("one line");
  });

  it("refuses valid YAML indented in a way it would otherwise misread", () => {
    // A step list indented further, or extra spaces after "-", would hide a step's keys.
    expect(() => steps("  x:\n    steps:\n      -   if: false\n          run: a\n")).toThrow(
      "not a step",
    );
    expect(() => steps("  x:\n    steps:\n        - if: false\n          run: a\n")).toThrow(
      "not a step",
    );
    // A job body indented further would hide the job's keys.
    expect(() => jobKeys("  x:\n      permissions: write-all\n")).toThrow("expected a key");
    expect(() => stepKeys("  if: false\n          run: a")).toThrow("expected a key");
  });

  it("finds no comment in any workflow that ends a run block early", () => {
    // The workflow tests drop comment lines before reading a workflow. In YAML a line indented less
    // than a block's text ends the block, comment or not, so such a comment would leave the tests
    // reading a script GitHub cannot parse (review of #140, 20 December 2026).
    const dir = join(import.meta.dirname, "..", ".github", "workflows");
    const names = readdirSync(dir);
    expect(names.length).toBeGreaterThan(5);
    for (const name of names) {
      const raw = readFileSync(join(dir, name), "utf8");
      // A comment at or above the run key ends the block for the helper too: the rest goes missing.
      const kept = runLines(raw)
        .map(({ text }) => text)
        .filter((text) => !/^\s*#/u.test(text));
      expect(kept, name).toEqual(runLines(commands(raw)).map(({ text }) => text));
      // A comment between the run key and the block's text: every line must be indented at least
      // as far as the block's first line.
      const rawLines = raw.split("\n");
      let indent: number | undefined;
      for (const { line, text } of runLines(raw)) {
        // Each "run:" line starts a new block (or is a one-line command).
        if (/^\s+(?:- )?run: /u.test(rawLines[line - 1] ?? "")) {
          indent = undefined;
          continue;
        }
        if (text.trim() === "") continue;
        const own = text.length - text.trimStart().length;
        indent ??= own;
        expect(own, `${name}:${String(line)}`).toBeGreaterThanOrEqual(indent);
      }
    }
  });
});
