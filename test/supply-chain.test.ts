// Supply-chain rules that must not regress: every action in every workflow is pinned by commit,
// and the 14-day wait on new package versions has no standing exception (issue #132). Files are
// read as text.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

describe("every workflow", () => {
  const files = readdirSync(join(ROOT, ".github/workflows")).filter((name) =>
    /\.ya?ml$/u.test(name),
  );
  /** Every "uses:" value in every workflow, comment included, with the file it is in. */
  const uses = files.flatMap((file) =>
    [...read(`.github/workflows/${file}`).matchAll(/^\s+(?:- )?uses: (.*)$/gmu)].map((m) => ({
      file,
      value: String(m[1]),
    })),
  );

  it("is read by these tests, the scheduled security checks included", () => {
    expect(files).toContain("ci.yml");
    expect(files).toContain("scheduled-security.yml");
    expect(uses.length).toBeGreaterThan(40);
  });

  it("pins every action by full commit SHA, with the version in a comment", () => {
    for (const { file, value } of uses) {
      // A workflow of this repository, called by path, is the only thing not pinned.
      if (value.startsWith("./.github/workflows/")) continue;
      expect(value, file).toMatch(
        /^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+$/u,
      );
    }
  });

  it("pins each action to one commit and version across all workflows", () => {
    const pins = new Map<string, Set<string>>();
    for (const { value } of uses) {
      const pinned = /^([\w.-]+\/[\w.-]+)(?:\/[\w.-]+)*(@[0-9a-f]{40} # v[\d.]+)$/u.exec(value);
      if (pinned === null) continue;
      const repository = String(pinned[1]);
      pins.set(repository, (pins.get(repository) ?? new Set<string>()).add(String(pinned[2])));
    }
    expect(pins.size).toBeGreaterThan(10);
    for (const [repository, seen] of pins) expect([...seen], repository).toHaveLength(1);
  });
});

/** Whole days from one YYYY-MM-DD date to another (NaN if either is not a real date). */
function daysBetween(from: string, to: string): number {
  const day = (text: string): number => {
    const time = Date.parse(`${text}T00:00:00Z`);
    // Date.parse accepts 2026-02-31 as 3 March; a real date writes back as itself.
    return new Date(time).toISOString().startsWith(text) ? time / 86_400_000 : Number.NaN;
  };
  return day(to) - day(from);
}

/**
 * What is wrong with the cooldown waivers in a pnpm-workspace.yaml (an empty list if nothing is).
 * The rules are those of docs/development.md, "Security fix fast path": each entry of
 * minimumReleaseAgeExclude is one package at one exact version, and the line directly above it
 * names the advisory, the issue, the day the version was published and the day the entry goes,
 * which is at most 15 days later (14 full days, rounded up to the end of the UTC day).
 */
function waiverProblems(workspace: string): string[] {
  const lines = workspace.split("\n");
  // Every top-level line is a plain key, so the setting cannot be written in a form this function
  // would not find (a quoted or escaped key, a `? ` key, a merge key, a second document).
  const unplain = lines.flatMap((line, i) =>
    /^[^\s#-]/u.test(line) && !/^[A-Za-z][A-Za-z0-9]*:(?: |$)/u.test(line) ? [i] : [],
  );
  if (unplain.length > 0) {
    return unplain.map((i) => `line ${String(i + 1)}: not a plain top-level key`);
  }
  // Any line that is not a comment and names the setting, however it is written
  // (minimumReleaseAgeExcludePrune is a different pnpm option).
  const keys = lines.flatMap((line, i) =>
    !/^\s*#/u.test(line) && /minimumReleaseAgeExclude(?!Prune)/u.test(line) ? [i] : [],
  );
  if (keys.length === 0) return [];
  const start = keys[0] ?? 0;
  if (keys.length > 1) return ["minimumReleaseAgeExclude appears more than once"];
  if (lines[start] !== "minimumReleaseAgeExclude:") {
    return ["minimumReleaseAgeExclude must be a block list: the key alone on its line"];
  }
  const WAIVER =
    /^ {2}# Waiver: (?:GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}|CVE-\d{4}-\d{4,}), issue #\d+, published (\d{4}-\d{2}-\d{2}), remove by (\d{4}-\d{2}-\d{2})\.$/u;
  const ENTRY = /^ {2}- (["']?)(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+\1$/u;
  const problems: string[] = [];
  let entries = 0;
  let pending = false; // a waiver line is waiting for its entry
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    // The list runs to the next top-level key. YAML ignores comments, so a comment does not end
    // it: one at the margin is inside the list, and refused below like any other line that is not
    // a waiver line or an entry. ("- x" at the margin is still the list.)
    if (/^[^\s#-]/u.test(line)) break;
    const at = `line ${String(i + 1)}`;
    const waiver = WAIVER.exec(line);
    if (pending && !ENTRY.test(line)) {
      problems.push(`${at}: a waiver line must have its entry on the next line`);
    }
    if (waiver !== null) {
      const days = daysBetween(String(waiver[1]), String(waiver[2]));
      if (!(days >= 1 && days <= 15)) {
        problems.push(`${at}: "remove by" must be 1 to 15 days after "published"`);
      }
    } else if (ENTRY.test(line)) {
      entries += 1;
      if (!pending) problems.push(`${at}: an entry needs its own waiver line directly above`);
    } else if (line.trim() !== "") {
      problems.push(`${at}: not a waiver line or one package at one exact version`);
    }
    pending = waiver !== null;
  }
  if (pending) problems.push("the last waiver line has no entry");
  if (entries === 0) problems.push("minimumReleaseAgeExclude has no entries: remove the key");
  return problems;
}

describe("the 14-day wait on new package versions (pnpm-workspace.yaml)", () => {
  const workspace = read("pnpm-workspace.yaml");
  const waiver = "  # Waiver: GHSA-cfgh-2345-jmpq, issue #150, published 2026-12-14, remove by";
  const one = `minimumReleaseAge: 20160\nminimumReleaseAgeExclude:\n${waiver} 2026-12-29.\n  - sax@1.8.1\n`;

  it("is 14 days, enforced, and checked again for every entry of the lockfile", () => {
    expect(workspace).toMatch(/^minimumReleaseAge: 20160$/mu);
    // The settings that would switch the check off for everything (pnpm 11 documentation), and
    // the one that lets through a version whose publish time the registry does not give (off
    // unless set to true, in pnpm 11.27.1's source).
    expect(workspace).not.toMatch(
      /^(?:minimumReleaseAgeStrict|trustLockfile|minimumReleaseAgeIgnoreMissingTime)\b/mu,
    );
  });

  it("cannot be switched off from the environment or an .npmrc", () => {
    // pnpm 11.27.1 reads settings from pnpm_config_* environment variables. On 20 December 2026
    // pnpm_config_minimum_release_age=0 let `pnpm add` install a 12-day-old version that it
    // refused without it, and pnpm_config_trust_lockfile=true set trustLockfile. npm_config_* is
    // refused too, as the same kind of override for npm. No workflow and no image build sets one.
    // (scripts/check-mcpb.sh sets npm_config_ignore_scripts for the mcpb CLI, which makes npx
    // stricter; it is not one of these files.)
    const files = [
      ...readdirSync(join(ROOT, ".github/workflows")).map((name) => `.github/workflows/${name}`),
      "Dockerfile",
    ];
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) expect(read(file), file).not.toMatch(/\b(?:pnpm|npm)_config_/iu);
    // pnpm 11.27.1 did not read minimum-release-age or trust-lockfile from a project .npmrc
    // (tested 20 December 2026), but npm, which CI also runs (npx in scripts/check-mcpb.sh, npm
    // publish --dry-run), reads its settings from one. So there is none, anywhere in the
    // repository (dependency and build folders aside).
    const ignored = new Set([".git", "node_modules", "dist", "coverage", ".e2e-dist"]);
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue;
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (entry.name.toLowerCase() === ".npmrc") found.push(path);
        if (entry.isDirectory()) walk(path);
      }
    };
    walk("");
    expect(found).toEqual([]);
  });

  it("has no waiver that is not one exact version with its advisory, issue and dates", () => {
    expect(waiverProblems(workspace)).toEqual([]);
  });

  it("accepts a waiver written as the fast path says", () => {
    expect(waiverProblems("minimumReleaseAge: 20160\nstrictDepBuilds: true\n")).toEqual([]);
    expect(waiverProblems(one)).toEqual([]);
    const two = `${one}${waiver.replace("GHSA-cfgh-2345-jmpq", "CVE-2026-12345")} 2026-12-15.\n  - "@scope/name@2.0.0"\nstrictDepBuilds: true\n`;
    expect(waiverProblems(two)).toEqual([]);
  });

  it.each([
    ["no waiver line", "minimumReleaseAgeExclude:\n  - sax@1.8.1\n"],
    ["a plain comment", "minimumReleaseAgeExclude:\n  # needed for the fix\n  - sax@1.8.1\n"],
    ["no advisory", one.replace("GHSA-cfgh-2345-jmpq", "security fix")],
    ["no issue", one.replace(", issue #150", "")],
    ["no dates", one.replace(", published 2026-12-14, remove by 2026-12-29", "")],
    ["a date that does not exist", one.replace("2026-12-14", "2026-02-31")],
    ["removal more than 15 days after publication", one.replace("2026-12-29", "2026-12-30")],
    ["removal before publication", one.replace("2026-12-29", "2026-12-13")],
    ["a bare package name", one.replace("sax@1.8.1", "sax")],
    ["a pattern", one.replace("sax@1.8.1", "'@scope/*'")],
    ["a pattern with a version", one.replace("sax@1.8.1", "'@scope/tool-*@1.2.3'")],
    ["a range", one.replace("sax@1.8.1", "sax@^1.8.1")],
    ["two versions in one entry", one.replace("sax@1.8.1", "sax@1.8.1 || 1.8.2")],
    ["two entries under one waiver line", `${one}  - zod@4.6.8\n`],
    ["a waiver line with no entry", `${one}${waiver} 2026-12-29.\n`],
    [
      "a waiver line not directly above its entry",
      one.replace(".\n  - sax", ".\n\n  # note\n  - sax"),
    ],
    ["a list written on one line", "minimumReleaseAgeExclude: [sax@1.8.1]\n"],
    ["a quoted key with a list on one line", '"minimumReleaseAgeExclude": [caniuse-lite]\n'],
    [
      "a quoted key with a block list",
      one.replace("minimumReleaseAgeExclude:", "'minimumReleaseAgeExclude':"),
    ],
    ["an escaped key", '"minimumReleaseAge\\x45xclude": [sax]\n'],
    ["a complex key", "? minimumReleaseAgeExclude\n: [sax]\n"],
    ["a merge key", "<<: { minimumReleaseAgeExclude: [sax] }\n"],
    ["a flow list on the next line", "minimumReleaseAgeExclude:\n  [sax@1.8.1]\n"],
    ["a flow list over several lines", "minimumReleaseAgeExclude: [\n  sax,\n]\n"],
    [
      "an entry that continues on the next line",
      one.replace("sax@1.8.1\n", "sax@1.8.1\n    || 1.8.2\n"),
    ],
    ["a nested list", one.replace("- sax@1.8.1", "- [sax, zod]")],
    [
      "a comment at the margin, with the list carrying on below it",
      `${one}# A comment at the margin does not end a YAML list.\n  - caniuse-lite\n`,
    ],
    ["a second document", `minimumReleaseAge: 20160\n---\nminimumReleaseAgeExclude:\n  - sax\n`],
    ["an empty list", "minimumReleaseAgeExclude:\nstrictDepBuilds: true\n"],
    ["the key twice", `${one}${one}`],
  ])("refuses %s", (_name, text) => {
    expect(waiverProblems(text)).not.toEqual([]);
  });
});
