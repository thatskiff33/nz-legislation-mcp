// Code owner guarantees that must not regress (issues #131 and #163). The `main` ruleset requires
// the code owner's approving review on pull requests that change a path with a code owner. The
// owner is the code owner of every path (owner decision, 20 December 2026, #135), so taking a
// path away from the owner would let a change to it merge without the owner's approval.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const OWNER = "@thatskiff33";

// Owner decisions of 19 and 20 December 2026 (issue #135): the rule files, agent configuration,
// and what runs on users' and agents' machines.
/** Files and directories that exist today. Each must still exist, so a rename is noticed. */
const EXISTING_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "PUBLISHING.md"];
const EXISTING_DIRECTORIES = [".github", "plugins", ".claude-plugin", "packaging"];
/** Paths that may not exist yet but must be owned when they are added. Checked by name only. */
const PATHS_THAT_MAY_BE_ADDED = [
  "docs/AGENTS.md",
  "src/x/CLAUDE.md",
  "src/CLAUDE.local.md",
  "AGENTS.override.md",
  "src/AGENTS.override.md",
  ".mcp.json",
  "src/.mcp.json",
  ".claude/settings.json",
  "src/.claude/skills/x/SKILL.md",
  ".codex/config.toml",
  ".agents/skills/x/SKILL.md",
  ".cursor/rules/x.mdc",
  ".cursorrules",
];
/**
 * Names owned in any directory: a file of that name, or a file inside a directory of that name.
 * Each is tried in every directory of the repository, so a later pattern for a directory (for
 * example `/deploy/ @someone`) cannot take a nested instruction file away from the owner.
 */
const NAMES_IN_ANY_DIRECTORY = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".mcp.json",
  ".agents/new/file",
  ".claude/new/file",
  ".codex/new/file",
  ".cursor/new/file",
];

/**
 * The files Git tracks in this repository, as paths from the root. Taken from Git, not the disk,
 * so folders that exist only on one machine (build output, caches, agents' worktrees under
 * `.claude/`) never change the result, which is the same in CI's fresh checkout.
 */
const TRACKED = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
  .split("\0")
  .filter((path) => path !== "");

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

/** Every tracked file under a directory. */
function filesUnder(dir: string): string[] {
  return TRACKED.filter((path) => path.startsWith(`${dir}/`));
}

/** Every directory that holds a tracked file, at any depth, the root ("") included. */
function directories(): string[] {
  const found = new Set([""]);
  for (const path of TRACKED) {
    const parts = path.split("/").slice(0, -1);
    parts.forEach((_part, index) => found.add(parts.slice(0, index + 1).join("/")));
  }
  return [...found];
}

/** The protected paths: those that exist, new files in each directory, and those that may be added. */
function protectedPaths(): string[] {
  return [
    ...EXISTING_FILES,
    ...EXISTING_DIRECTORIES.flatMap((dir) => [...filesUnder(dir), `${dir}/new/file`]),
    ...PATHS_THAT_MAY_BE_ADDED,
    ...directories().flatMap((dir) =>
      NAMES_IN_ANY_DIRECTORY.map((name) => (dir === "" ? name : `${dir}/${name}`)),
    ),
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

  it("tries the names owned in any directory in every folder of the repository", () => {
    expect(directories()).toEqual(expect.arrayContaining(["", "src", "deploy", "deploy/secrets"]));
    expect(protectedPaths()).toEqual(
      expect.arrayContaining(["deploy/secrets/CLAUDE.md", "test/fixtures/api/.cursor/new/file"]),
    );
  });

  it("makes the owner the only code owner of every protected path", () => {
    expect(unprotected(current)).toEqual([]);
  });

  // Owner decision, 20 December 2026 (#135): the owner approves every pull request, so every
  // file has the owner as its only code owner and GitHub enforces the approval on every one.
  it("makes the owner the only code owner of every tracked file", () => {
    expect(rules(current)[0]).toEqual({ pattern: "*", owners: [OWNER] });
    expect(TRACKED.filter((path) => ownersOf(current, path).join(" ") !== OWNER)).toEqual([]);
    const withoutCatchAll = current.replace("* @thatskiff33\n", "");
    expect(TRACKED.filter((path) => ownersOf(withoutCatchAll, path).join(" ") !== OWNER)).toContain(
      "src/index.ts",
    );
  });

  // The check itself, tried on files that would weaken the protection. A catch-all for the owner
  // is not one of them: it would ask for the owner's review on more pull requests, not fewer.
  it.each([
    [
      "a path removed with the catch-all",
      current.replace("* @thatskiff33\n", "").replace("/plugins/ @thatskiff33\n", ""),
      "plugins/new/file",
    ],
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
    ["a later pattern for an existing folder", `${current}/deploy/ @someone\n`, "deploy/CLAUDE.md"],
    [
      "a later pattern for a nested folder",
      `${current}/test/fixtures/ @someone\n`,
      "test/fixtures/.claude/new/file",
    ],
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
