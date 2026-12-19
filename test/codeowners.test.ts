// Code owner guarantees that must not regress (issue #131). The `main` ruleset requires the owner's
// approving review on pull requests that change a path with a code owner, so taking one of the
// paths below away from the owner would let agents merge a change to it on their own.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const OWNER = "@thatskiff33";

// Owner decisions of 19 and 20 December 2026 (issue #135): the rule files, agent configuration,
// and what runs on users' and agents' machines.
/** Files and directories that exist today. Each must still exist, so a rename is noticed. */
const EXISTING_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "PUBLISHING.md"];
const EXISTING_DIRECTORIES = [".github", "plugins", ".claude-plugin", "packaging"];
/**
 * Paths that may not exist yet but must be owned when they are added: an AGENTS.md or CLAUDE.md
 * in any directory, the root `.mcp.json`, and files under the root `.claude/`. These are checked by
 * name only; `.claude/` is not read from disk, because in a main checkout it holds agents' worktrees.
 */
const PATHS_THAT_MAY_BE_ADDED = [
  "docs/AGENTS.md",
  "src/x/CLAUDE.md",
  ".mcp.json",
  ".claude/settings.json",
  ".claude/new/file",
];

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
 * Whether a pattern covers a file path. CODEOWNERS follows most gitignore rules (GitHub, "About
 * code owners"). Only wildcard-free forms are understood here, plus `*` (every path):
 * - a slash at the start or in the middle anchors the pattern at the root, and it covers that file
 *   or everything under that directory;
 * - otherwise the name matches at any depth, the root included, and covers a file of that name or
 *   everything under a directory of that name;
 * - a trailing slash limits the pattern to directories.
 * Any other form throws, so a pattern this check cannot read is never passed over in silence.
 */
function covers(pattern: string, path: string): boolean {
  if (pattern === "*") return true;
  if (!/^\/?[\w.-]+(?:\/[\w.-]+)*\/?$/u.test(pattern)) {
    throw new Error(`CODEOWNERS pattern not understood by this test: ${pattern}`);
  }
  const directoryOnly = pattern.endsWith("/");
  const body = pattern.replace(/\/$/u, "");
  if (body.includes("/")) {
    const base = body.replace(/^\//u, "");
    return (!directoryOnly && path === base) || path.startsWith(`${base}/`);
  }
  const segments = path.split("/");
  // A file path's last segment is a file, so a directory-only pattern cannot match it.
  const candidates = directoryOnly ? segments.slice(0, -1) : segments;
  return candidates.includes(body);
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

/** The protected paths: those that exist, a new file in each directory, and those that may be added. */
function protectedPaths(): string[] {
  return [
    ...EXISTING_FILES,
    ...EXISTING_DIRECTORIES.flatMap((dir) => [...filesUnder(dir), `${dir}/new/file`]),
    ...PATHS_THAT_MAY_BE_ADDED,
  ];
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

  it("names files and directories that exist", () => {
    for (const path of [...EXISTING_FILES, ...EXISTING_DIRECTORIES])
      expect(existsSync(join(ROOT, path)), path).toBe(true);
    for (const dir of EXISTING_DIRECTORIES) expect(filesUnder(dir).length, dir).toBeGreaterThan(0);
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
    ["a later pattern with no owner", `${current}/CONTRIBUTING.md\n`, "CONTRIBUTING.md"],
    [
      "a second owner, whose approval would be enough",
      current.replace("CLAUDE.md @thatskiff33", "CLAUDE.md @thatskiff33 @someone"),
      "src/x/CLAUDE.md",
    ],
    ["a later catch-all for another owner", `${current}* @someone\n`, "PUBLISHING.md"],
    [
      "a later override of a nested AGENTS.md",
      `${current}docs/AGENTS.md @someone\n`,
      "docs/AGENTS.md",
    ],
    ["a later directory name at any depth", `${current}x/ @someone\n`, "src/x/CLAUDE.md"],
  ])("would fail on %s", (_name, text, path) => {
    expect(text).not.toBe(current);
    expect(unprotected(text)).toContain(path);
  });

  it("reads each pattern form as GitHub does", () => {
    expect(covers("AGENTS.md", "AGENTS.md")).toBe(true);
    expect(covers("AGENTS.md", "docs/AGENTS.md")).toBe(true);
    expect(covers("/AGENTS.md", "docs/AGENTS.md")).toBe(false);
    expect(covers("docs/AGENTS.md", "src/docs/AGENTS.md")).toBe(false);
    expect(covers("/packaging/", "packaging/mcpb/manifest.json")).toBe(true);
    expect(covers("/packaging/", "src/packaging/x")).toBe(false);
    expect(covers("/.mcp.json", "plugins/nz-legislation-mcp/.mcp.json")).toBe(false);
    expect(covers("x/", "x")).toBe(false);
  });

  it("accepts a catch-all for the owner, and refuses a pattern form it cannot read", () => {
    expect(unprotected(`* ${OWNER}\n`)).toEqual([]);
    expect(() => unprotected(`${current}**/logs @someone\n`)).toThrow(/not understood/u);
    expect(() => unprotected(`${current}*.md @someone\n`)).toThrow(/not understood/u);
  });
});
