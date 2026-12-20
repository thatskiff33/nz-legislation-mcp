// Documentation drift checks: the docs must describe every setting the code reads.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readmeInstallLinks } from "../src/cli/clients.js";
import { ENV } from "../src/config.js";
import { HTTP_ENV } from "../src/http/config.js";
import { REPOSITORY_URL } from "../src/version.js";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

describe("docs/self-hosting.md", () => {
  const guide = read("docs/self-hosting.md");
  const table = guide.slice(
    guide.indexOf("## Configuration"),
    guide.indexOf("## Choosing a provider"),
  );

  it.each([...Object.values(ENV), ...Object.values(HTTP_ENV)])(
    "documents %s in the configuration table",
    (name) => {
      expect(table).toMatch(new RegExp(`\\|\\s*\`${name}\`\\s*\\|`, "u"));
    },
  );

  it("documents no setting that the code does not read", () => {
    const known = new Set<string>([...Object.values(ENV), ...Object.values(HTTP_ENV)]);
    const documented = [...table.matchAll(/\|\s*`(LEGISLATION_NZ_[A-Z_]+)`\s*\|/gu)].map(
      (m) => m[1],
    );
    expect(documented.filter((name) => !known.has(String(name)))).toEqual([]);
  });
});

describe("deploy/", () => {
  it("uses only settings the code reads", () => {
    const files = read("deploy/docker-compose.yml") + read("deploy/.env.example");
    const known = new Set<string>([...Object.values(ENV), ...Object.values(HTTP_ENV)]);
    const used = [...files.matchAll(/(LEGISLATION_NZ_[A-Z_]+)/gu)].map((m) => String(m[1]));
    expect(used.filter((name) => !known.has(name))).toEqual([]);
  });
});

/** Every text file the drift checks below read: the docs and the source that cites them. */
function citingFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string, extension: string): void => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path, extension);
      else if (entry.name.endsWith(extension)) out.push(path);
    }
  };
  walk("src", ".ts");
  walk("scripts", ".ts");
  walk("docs", ".md");
  out.push(...readdirSync(ROOT).filter((name) => name.endsWith(".md")));
  out.push("spec/README.md", ".github/pull_request_template.md", "deploy/secrets/README.md");
  return out;
}

describe("paths and commands cited in docs and source", () => {
  const files = citingFiles();

  it("cite only repository paths that exist", () => {
    const pattern =
      /(?<![\w./-])((?:src|docs|test|scripts|spec|deploy|packaging|plugins|\.github)\/[\w./-]*[\w-]\.(?:ts|mjs|md|json|ya?ml|sh|toml|html))(?![\w/*<])/gu;
    const missing = files.flatMap((file) =>
      [...read(file).matchAll(pattern)]
        .map((m) => String(m[1]))
        .filter((path) => !existsSync(join(ROOT, path)))
        .map((path) => `${file}: ${path}`),
    );
    expect(missing).toEqual([]);
  });

  it("mention only pnpm scripts that exist", () => {
    const scripts = new Set(
      Object.keys(
        (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts,
      ),
    );
    // pnpm's own commands (not package scripts), and "lockfile" as in prose about pnpm's lockfile.
    const builtIn = new Set([
      "install",
      "add",
      "audit",
      "pack",
      "exec",
      "dlx",
      "run",
      "why",
      "lockfile",
    ]);
    const unknown = files.flatMap((file) =>
      // Any "pnpm <word>" not inside another word or path (prose, code blocks, `corepack pnpm x`).
      [...read(file).matchAll(/(?<![\w@/-])pnpm (?:run )?([a-z][\w:-]*)/gu)]
        .map((m) => String(m[1]))
        .filter((name) => !scripts.has(name) && !builtIn.has(name))
        .map((name) => `${file}: pnpm ${name}`),
    );
    expect(unknown).toEqual([]);
  });
});

describe("README install buttons (#185)", () => {
  const readme = read("README.md");
  const hrefs = [...readme.matchAll(/<a href="([^"]+)"/gu)].map((m) => String(m[1]));
  const links = readmeInstallLinks();

  /** The JSON block of one client's section of docs/clients.md: the manual setup. */
  function manualSetup(section: string): unknown {
    const guide = read("docs/clients.md");
    const start = guide.indexOf(`## ${section}`);
    const body = guide.slice(start, guide.indexOf("\n## ", start + 1));
    const block = /```json\n([\s\S]*?)\n```/u.exec(body);
    return JSON.parse(String(block?.[1]));
  }

  it("use the links built from the client setup in src/cli/clients.ts", () => {
    expect(hrefs).toContain(links.cursor);
    expect(hrefs).toContain(links.vscode);
  });

  it("give Cursor the same server as its manual setup: no key, no version", () => {
    const url = new URL(links.cursor);
    expect(url.origin + url.pathname).toBe("https://cursor.com/install-mcp");
    expect(url.searchParams.get("name")).toBe("nz-legislation");
    const config: unknown = JSON.parse(
      Buffer.from(String(url.searchParams.get("config")), "base64").toString("utf8"),
    );
    const manual = manualSetup("Cursor") as { mcpServers: Record<string, unknown> };
    expect({ "nz-legislation": config }).toEqual(manual.mcpServers);
  });

  it("give VS Code the same server as its manual setup: no key, no version", () => {
    const url = new URL(links.vscode);
    expect(url.origin + url.pathname).toBe("https://vscode.dev/redirect");
    const inner = String(url.searchParams.get("url"));
    expect(inner.startsWith("vscode:mcp/install?")).toBe(true);
    const { name, ...server } = JSON.parse(
      decodeURIComponent(inner.slice("vscode:mcp/install?".length)),
    ) as { name: string };
    const manual = manualSetup("VS Code") as { servers: Record<string, unknown> };
    expect({ [name]: server }).toEqual(manual.servers);
  });

  it("name no version, so a release cannot leave them out of date", () => {
    // A button that pins a version needs a release step that moves it, like the plugin's
    // (scripts/sync-release-files.mjs). Until one exists, this fails if a version is added.
    const cursorConfig = Buffer.from(
      String(new URL(links.cursor).searchParams.get("config")),
      "base64",
    ).toString("utf8");
    const vscodeConfig = decodeURIComponent(String(new URL(links.vscode).searchParams.get("url")));
    for (const config of [cursorConfig, vscodeConfig]) {
      expect(config).toContain('"nz-legislation-mcp"');
      expect(config).not.toMatch(/nz-legislation-mcp@|"env"/u);
    }
  });

  it("download the bundle the release uploads, and link to the plugin section", () => {
    expect(hrefs).toContain(`${REPOSITORY_URL}/releases/latest/download/nz-legislation-mcp.mcpb`);
    expect(read(".github/workflows/release.yml")).toContain(
      'gh release upload "$TAG" assets/nz-legislation-mcp.mcpb',
    );
    expect(readme).toMatch(
      /<a href="#claude-plugin"><img src="https:\/\/img\.shields\.io\/badge\/Claude_Code-/u,
    );
    expect(readme).toMatch(/^#### Claude plugin$/mu);
  });
});
