// The whole server in-process, through the official client over an in-memory transport.
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { cacheLifetimes } from "../src/api/cache.js";
import {
  createServer,
  describeLifetime,
  SERVER_INSTRUCTIONS,
  serverInstructions,
} from "../src/server.js";
import type { ToolDeps } from "../src/tools/shared.js";
import { VERSION } from "../src/version.js";
import { fixture } from "./fixtures.js";
import { json, status, type Step } from "./api/fake-fetch.js";
import { deps as makeDeps, TEST_KEY } from "./tools/harness.js";

let client: Client | undefined;

async function connect(steps: Step[], override: Partial<ToolDeps> = {}) {
  const { deps, fake } = makeDeps(steps);
  const server = createServer({ ...deps, ...override });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientSide);
  return { client, fake };
}

afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("server", () => {
  it("identifies itself and gives usage instructions", async () => {
    const { client: c } = await connect([], { cacheLifetimes: cacheLifetimes() });
    expect(c.getServerVersion()).toMatchObject({ name: "nz-legislation-mcp", version: VERSION });
    expect(c.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(c.getInstructions()).toContain("Typical flow: search_legislation to find a work_id");
  });

  it("points to the official version, in plain words", () => {
    expect(SERVER_INSTRUCTIONS).toContain(
      "and point the user to the official version on legislation.govt.nz.",
    );
    expect(SERVER_INSTRUCTIONS).not.toMatch(/legal advice|\brely|\brelying/iu);
  });

  it("tells the model how far results can lag the live API, and what to do about it", () => {
    expect(SERVER_INSTRUCTIONS.split("\n").at(-1)).toBe(
      "Results can be behind the live API, because this server keeps them in memory: searches, version lists and version details for up to 1 day, and provision text and definitions for up to 7 days. A result that used a kept copy says when it was fetched, in its notes. If it matters whether something was published recently, repeat the call with refresh: true to ask PCO again, or tell the user to check legislation.govt.nz.",
    );
  });

  it("states the configured lifetimes in the instructions it sends", async () => {
    const { client: c } = await connect([], {
      cacheLifetimes: cacheLifetimes({ current: 1, text: 72 }),
    });
    const sent = c.getInstructions() ?? "";
    expect(sent).toContain(
      "searches, version lists and version details for up to 1 hour, and provision text and definitions for up to 3 days.",
    );
    expect(sent).not.toContain("1 day,");
    expect(sent).not.toContain("7 days");
    expect(sent).toBe(serverInstructions(cacheLifetimes({ current: 1, text: 72 })));
  });

  it("says a lifetime under a minute in words that read as a sentence", () => {
    expect(serverInstructions(cacheLifetimes({ current: 0.01, text: 0.01 }))).toContain(
      "searches, version lists and version details for less than a minute, and provision text and definitions for less than a minute.",
    );
  });

  it("says nothing about kept results when the cache is off", async () => {
    // The test harness has no cache, like a server run with LEGISLATION_NZ_CACHE=off.
    const { client: c } = await connect([]);
    const sent = c.getInstructions() ?? "";
    expect(sent).toBe(serverInstructions(undefined));
    expect(sent).not.toContain("in memory");
    expect(sent).not.toContain("refresh");
    expect(sent.split("\n")).toHaveLength(SERVER_INSTRUCTIONS.split("\n").length - 1);
    expect(sent).toContain("Each user's API key has a daily quota");
  });

  it.each([
    [24, "up to 1 day"],
    [168, "up to 7 days"],
    [1, "up to 1 hour"],
    [1.5, "up to 1.5 hours"],
    [23, "up to 23 hours"],
    [36, "up to 36 hours"],
    [47, "up to 47 hours"],
    [48, "up to 2 days"],
    [50, "up to 50 hours"],
    [8760, "up to 365 days"],
    [0.25, "up to 15 minutes"],
    [0.5, "up to 30 minutes"],
    [1 / 60, "up to 1 minute"],
    [1 / 3, "up to 20 minutes"],
    [2.345, "up to 2.35 hours"],
    [0.9, "up to 54 minutes"],
    // The unit is chosen after rounding: never "60 minutes" or "24 hours".
    [0.9999, "up to 59.99 minutes"],
    [0.99999, "up to 1 hour"],
    [23.99, "up to 23.99 hours"],
    [23.999, "up to 1 day"],
    [47.999, "up to 2 days"],
    // Anything under a minute is not given a figure.
    [0.99 / 60, "less than a minute"],
    [0.000001, "less than a minute"],
  ])("describes a lifetime of %s hours as %s", (hours, text) => {
    expect(describeLifetime(cacheLifetimes({ current: hours, text: 1 }).currentMs)).toBe(text);
  });

  it("offers refresh on every tool that reads the API or the text cache, and only those", async () => {
    const { client: c } = await connect([]);
    const { tools } = await c.listTools();
    const withRefresh = tools
      .filter((tool) => "refresh" in (tool.inputSchema.properties ?? {}))
      .map((tool) => tool.name);
    expect(withRefresh).toEqual([
      "search_legislation",
      "get_legislation",
      "list_versions",
      "get_table_of_contents",
      "get_provision_text",
      "get_definition",
      "compare_versions",
    ]);
    for (const tool of tools.filter((t) => t.name !== "get_api_quota")) {
      expect(tool.inputSchema.properties?.["refresh"], tool.name).toEqual({
        type: "boolean",
        description:
          "Set true to ask PCO again instead of using this server's cached copy. Use it when it matters whether something was published recently. Default false.",
      });
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain("refresh");
      // Every one of them has notes to carry the cache note.
      expect(tool.outputSchema?.["properties"], tool.name).toHaveProperty("notes");
      expect(tool.outputSchema?.["required"], tool.name).toContain("notes");
    }
  });

  it("does not advertise tool list changes", async () => {
    const { client: c } = await connect([]);
    expect(c.getServerCapabilities()?.tools?.listChanged).not.toBe(true);
  });

  it("emits only regex patterns that every engine understands", async () => {
    const { client: c } = await connect([]);
    const { tools } = await c.listTools();
    const text = JSON.stringify(tools);
    expect(text).not.toContain("\\\\p{");
  });

  it("lists tools in a deterministic order with schemas and read-only annotations", async () => {
    const { client: c } = await connect([]);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "search_legislation",
      "get_legislation",
      "list_versions",
      "get_table_of_contents",
      "get_provision_text",
      "get_definition",
      "compare_versions",
      "get_api_quota",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema).not.toHaveProperty("anyOf");
      expect(tool.inputSchema).not.toHaveProperty("oneOf");
      expect(tool.outputSchema?.["type"]).toBe("object");
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.description?.length).toBeGreaterThan(40);
    }
  });

  it("returns structured content plus the same JSON as text", async () => {
    const { client: c } = await connect([json(fixture("search-works"))]);
    const result = await c.callTool({
      name: "search_legislation",
      arguments: { search_term: "income tax" },
    });
    expect(result.isError).toBeFalsy();
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toMatchObject({ total: 241 });
  });

  it("turns API failures into actionable tool errors without the key", async () => {
    const { client: c } = await connect([status(401)]);
    const result = await c.callTool({
      name: "get_legislation",
      arguments: { version_id: "act_public_2007_97_en_2026-09-04" },
    });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain("rejected the API key");
    expect(text).not.toContain(TEST_KEY);
  });

  it("returns tool-level problems (e.g. no versions) as actionable errors", async () => {
    const { client: c } = await connect([json({ page: 1, per_page: 100, total: 0, results: [] })]);
    const result = await c.callTool({
      name: "get_legislation",
      arguments: { work_id: "act_public_2007_97" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "No versions were found for act_public_2007_97",
    );
  });

  it("reports invalid arguments as a tool error before calling the API", async () => {
    const { client: c, fake } = await connect([]);
    const result = await c.callTool({
      name: "search_legislation",
      arguments: { act_status: "in_force" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("act_status only applies");
    expect(fake.calls).toHaveLength(0);
  });

  it("hides unexpected internal errors behind a generic message", async () => {
    const lines: string[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (message: string) => {
        lines.push(message);
      },
    };
    const broken = {
      today: () => {
        throw new Error("secret internal detail");
      },
    };
    const { client: c } = await connect([], { logger, ...broken });
    const result = await c.callTool({
      name: "get_legislation",
      arguments: { work_id: "act_public_2007_97" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("unexpected error");
    expect(JSON.stringify(result.content)).not.toContain("secret internal detail");
    expect(lines).toContain("unexpected tool failure");
  });

  it("answers get_api_quota without calling the API", async () => {
    const { client: c, fake } = await connect([]);
    const result = await c.callTool({ name: "get_api_quota", arguments: {} });
    expect(result.structuredContent).toMatchObject({ known: false });
    expect(fake.calls).toHaveLength(0);
  });
});
