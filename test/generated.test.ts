// Generated files must match their source of truth. To regenerate after a change: pnpm generate
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { format, resolveConfig } from "prettier";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHORT_DESCRIPTION, generatedFiles } from "../scripts/distribution.js";
import { createHttpApp } from "../src/http/app.js";
import { loadHttpConfig } from "../src/http/config.js";
import { silentLogger } from "../src/logger.js";
import { createServer } from "../src/server.js";
import * as version from "../src/version.js";
import { deps } from "./tools/harness.js";

const ROOT = join(import.meta.dirname, "..");

/** What the server lists for a client, as the official client receives it (see spec/README.md). */
const MCP_LISTS = "spec/mcp-lists.json";

describe("generated files", () => {
  it.each(Object.entries(generatedFiles()))("%s is up to date", async (path, content) => {
    const file = join(ROOT, path);
    // Markdown is Prettier-formatted; JSON is kept exactly as generated (see .prettierignore).
    const expected = path.endsWith(".md")
      ? await format(content, { ...((await resolveConfig(file)) ?? {}), filepath: file })
      : content;
    await expect(expected).toMatchFileSnapshot(file);
  });

  it("keeps the registry description within 100 characters", () => {
    expect(SHORT_DESCRIPTION.length).toBeLessThanOrEqual(100);
  });
});

describe("MCP lists", () => {
  let closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    // Newest first: a client closes before the app it talks to.
    for (const close of closers.reverse()) await close();
    closers = [];
    // Undo the stand-in version of one test below, so that no later import sees it.
    vi.doUnmock("../src/version.js");
    vi.resetModules();
  });

  /** The result of every list request, under the protocol version the client negotiated. */
  async function lists(client: Client) {
    return {
      protocolVersion: client.getNegotiatedProtocolVersion(),
      "tools/list": await client.listTools(),
      "resources/list": await client.listResources(),
      "resources/templates/list": await client.listResourceTemplates(),
      "prompts/list": await client.listPrompts(),
    };
  }

  /**
   * A client with its default settings, connected to the whole server in process as in
   * test/server.test.ts. The harness builds the dependencies itself and reads no environment
   * variable, so a developer's own LEGISLATION_NZ_* settings cannot change what is listed.
   * `create` is createServer, or the copy of it that a test loaded.
   */
  async function connectedByDefault(create = createServer) {
    const server = create(deps([]).deps);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    closers.push(() => client.close());
    await client.connect(clientSide);
    return client;
  }

  const listedByDefault = async () => lists(await connectedByDefault());

  /** Kept exactly as JSON.stringify writes it (see .prettierignore): one value per line. */
  const serialised = (listed: unknown): string => `${JSON.stringify(listed, null, 2)}\n`;

  /**
   * The HTTP app in process (its fetch is the app itself), asked by a client pinned to `revision`.
   * Over HTTP because a server on the in-memory transport does not offer 2026-07-28: a client
   * pinned to it there fails to connect.
   */
  async function listedOverHttp(revision: string) {
    const app = createHttpApp({
      config: loadHttpConfig({}),
      deps: deps([]).deps,
      logger: silentLogger,
    });
    closers.push(() => app.close());
    const transport = new StreamableHTTPClientTransport(new URL("http://localhost:8080/mcp"), {
      fetch: (input, init) => {
        // In-memory requests lack the Host header a real HTTP request always carries; add it.
        const request = new Request(input, init);
        request.headers.set("host", "localhost:8080");
        return app.fetch(request, { remoteAddress: "127.0.0.1" });
      },
    });
    const client = new Client(
      { name: "test-client", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: revision } } },
    );
    closers.push(() => client.close());
    await client.connect(transport);
    return lists(client);
  }

  it(`${MCP_LISTS} is up to date`, async () => {
    await expect(serialised(await listedByDefault())).toMatchFileSnapshot(join(ROOT, MCP_LISTS));
  });

  it("lists the same whatever the package version, so a release leaves the snapshot as it is", async () => {
    // release-please does not bump this file: lists that changed with the version would fail the
    // release pull request. So load the server again with another version and compare.
    const standIn = "999.888.777";
    // Every export that carries the version (VERSION, and USER_AGENT built from it) gets it.
    const facts = Object.fromEntries(
      Object.entries(version).map(([name, value]) => [
        name,
        typeof value === "string" ? value.replaceAll(version.VERSION, standIn) : value,
      ]),
    );
    vi.resetModules();
    vi.doMock("../src/version.js", () => facts);
    const reloaded = await import("../src/server.js");
    const client = await connectedByDefault(reloaded.createServer);
    // The stand-in is in effect: this server reports it as its own version.
    expect(client.getServerVersion()?.version).toBe(standIn);
    expect(serialised(await lists(client))).toBe(serialised(await listedByDefault()));
  });

  it("lists the same tools, resources and prompts on the 2026-07-28 protocol revision", async () => {
    const listed = await listedByDefault();
    const modern = await listedOverHttp("2026-07-28");
    expect(modern.protocolVersion).toBe("2026-07-28");
    // That revision puts result metadata beside each list (the server's name and version, and
    // cache hints) and orders some keys differently, so the lists are compared, not the results.
    expect(modern["tools/list"].tools).toEqual(listed["tools/list"].tools);
    expect(modern["resources/list"].resources).toEqual(listed["resources/list"].resources);
    expect(modern["resources/templates/list"].resourceTemplates).toEqual(
      listed["resources/templates/list"].resourceTemplates,
    );
    expect(modern["prompts/list"].prompts).toEqual(listed["prompts/list"].prompts);
  });
});

describe("release-please", () => {
  const read = (path: string): unknown => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
  const pkg = read("package.json") as { version: string };
  const config = read("release-please-config.json") as {
    packages: { ".": { "extra-files": { path: string; jsonpath: string }[] } };
  };
  const bumped = new Set(config.packages["."]["extra-files"].map((f) => `${f.path} ${f.jsonpath}`));

  /** JSONPaths of every string equal to the package version. */
  function versionPaths(value: unknown, path = "$"): string[] {
    if (value === pkg.version) return [path];
    if (Array.isArray(value))
      return value.flatMap((item, i) => versionPaths(item, `${path}[${String(i)}]`));
    if (typeof value === "object" && value !== null) {
      return Object.entries(value).flatMap(([key, item]) => versionPaths(item, `${path}.${key}`));
    }
    return [];
  }

  it("bumps every version field in the generated files", () => {
    const found = Object.entries(generatedFiles())
      .filter(([path]) => path.endsWith(".json"))
      .flatMap(([path, content]) => versionPaths(JSON.parse(content)).map((p) => `${path} ${p}`));
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((entry) => !bumped.has(entry))).toEqual([]);
  });

  it("pins the plugin to the package version (scripts/sync-release-files.mjs agrees)", () => {
    const result = spawnSync(process.execPath, ["scripts/sync-release-files.mjs", "--check"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const mcp = JSON.parse(generatedFiles()["plugins/nz-legislation-mcp/.mcp.json"] ?? "{}") as {
      mcpServers: Record<string, { args: string[] }>;
    };
    expect(mcp.mcpServers["nz-legislation"]?.args).toContain(`nz-legislation-mcp@${pkg.version}`);
  });

  it("tracks the package.json version", () => {
    expect(read(".release-please-manifest.json")).toEqual({ ".": pkg.version });
  });
});
