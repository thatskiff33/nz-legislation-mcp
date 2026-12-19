// Code owner guarantees that must not regress (issue #131). The `main` ruleset requires the owner's
// approving review on pull requests that change a path with a code owner, so taking one of the
// paths below away from the owner would let agents merge a change to it on their own.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const OWNER = "@thatskiff33";
/** Owner decision, 19 December 2026 (issue #135): the rule files, and what runs for users. */
const FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "PUBLISHING.md"];
const DIRECTORIES = [".github", "plugins", ".claude-plugin"];

interface Rule {
  readonly pattern: string;
  readonly owners: readonly string[];
}

/** The rules of a CODEOWNERS file, in order, without comments and blank lines. */
function rules(text: string): Rule[] {
  return text
    .split("\n")
    .map((line) => line.replace(/(?:^|\s)#.*$/u, "").trim())
    .filter((line) => line !== "")
    .map((line) => {
      const [pattern = "", ...owners] = line.split(/\s+/u);
      return { pattern, owners };
    });
}

/**
 * Whether a pattern covers a path. Only the forms this file needs are understood: `*` (every
 * path), and a path anchored at the root, with or without a trailing slash, which covers that file
 * or everything under that directory. Any other form throws, so a pattern this check cannot read
 * is never passed over in silence.
 */
function covers(pattern: string, path: string): boolean {
  if (pattern === "*") return true;
  if (!/^\/[\w.-]+(?:\/[\w.-]+)*\/?$/u.test(pattern)) {
    throw new Error(`CODEOWNERS pattern not understood by this test: ${pattern}`);
  }
  const base = pattern.replace(/^\/|\/$/gu, "");
  return path === base || path.startsWith(`${base}/`);
}

/** The owners GitHub would use for a path: those of the last pattern that covers it. */
function ownersOf(text: string, path: string): readonly string[] {
  return rules(text).findLast((rule) => covers(rule.pattern, path))?.owners ?? [];
}

/** Every file under a directory of this repository, as a path from the root. */
function filesUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`],
  );
}

/** The protected paths: each rule file, each file now under a protected directory, and a new one. */
function protectedPaths(): string[] {
  return [...FILES, ...DIRECTORIES.flatMap((dir) => [...filesUnder(dir), `${dir}/new/file`])];
}

/** The protected paths that the owner, alone, does not own under the given CODEOWNERS text. */
function unprotected(text: string): string[] {
  return protectedPaths().filter((path) => {
    const owners = ownersOf(text, path);
    return owners.length !== 1 || owners[0] !== OWNER;
  });
}

describe(".github/CODEOWNERS", () => {
  const current = readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8");

  it("names paths that exist", () => {
    for (const path of [...FILES, ...DIRECTORIES])
      expect(existsSync(join(ROOT, path)), path).toBe(true);
    for (const dir of DIRECTORIES) expect(filesUnder(dir).length, dir).toBeGreaterThan(0);
  });

  it("makes the owner the only code owner of every protected path", () => {
    expect(unprotected(current)).toEqual([]);
  });

  // The check itself, tried on files that would weaken the protection. A catch-all for the owner
  // is not one of them: it would ask for the owner's review on more pull requests, not fewer.
  it.each([
    ["a path removed", current.replace("/plugins/ @thatskiff33\n", ""), "plugins/new/file"],
    [
      "a later pattern with another owner",
      `${current}/.github/workflows/ @someone\n`,
      ".github/workflows/release.yml",
    ],
    ["a later pattern with no owner", `${current}/AGENTS.md\n`, "AGENTS.md"],
    [
      "a second owner, whose approval would be enough",
      current.replace("/CLAUDE.md @thatskiff33", "/CLAUDE.md @thatskiff33 @someone"),
      "CLAUDE.md",
    ],
    ["a later catch-all for another owner", `${current}* @someone\n`, "PUBLISHING.md"],
  ])("would fail on %s", (_name, text, path) => {
    expect(text).not.toBe(current);
    expect(unprotected(text)).toContain(path);
  });

  it("accepts a catch-all for the owner, and refuses a pattern form it cannot read", () => {
    expect(unprotected(`* ${OWNER}\n`)).toEqual([]);
    expect(() => unprotected(`${current}**/logs @someone\n`)).toThrow(/not understood/u);
  });
});
