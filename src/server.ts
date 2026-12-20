/**
 * Builds the MCP server: identity, instructions and the tool registry (deterministic order).
 */
import {
  McpServer,
  type ServerContext,
  type StandardSchemaWithJSON,
  type ToolCallback,
} from "@modelcontextprotocol/server";
import type { z } from "zod";
import { cacheLifetimes, type CacheLifetimes } from "./api/cache.js";
import { compareVersions } from "./tools/compare-versions.js";
import { getApiQuota } from "./tools/get-api-quota.js";
import { getDefinition } from "./tools/get-definition.js";
import { getLegislation } from "./tools/get-legislation.js";
import { getProvisionText } from "./tools/get-provision-text.js";
import { getTableOfContents } from "./tools/get-table-of-contents.js";
import { listVersions } from "./tools/list-versions.js";
import { searchLegislation } from "./tools/search-legislation.js";
import {
  countOf,
  toErrorResult,
  toResult,
  type ToolDefinition,
  type ToolDeps,
} from "./tools/shared.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { SERVER_NAME, SERVER_TITLE, VERSION } from "./version.js";

/** Every tool, in the order clients see them (spec: deterministic tools/list order). */
export const TOOLS = [
  searchLegislation,
  getLegislation,
  listVersions,
  getTableOfContents,
  getProvisionText,
  getDefinition,
  compareVersions,
  getApiQuota,
] as const;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/** A count to at most two decimal places. */
const rounded = (value: number): number => Math.round(value * 100) / 100;

/**
 * How long a result is kept, in the unit that reads best: "less than a minute", minutes under
 * an hour ("up to 15 minutes"), whole days ("up to 1 day", "up to 7 days"), otherwise hours
 * ("up to 1 hour", "up to 36 hours", "up to 1.5 hours"). The unit is chosen after rounding, so
 * it never reads "60 minutes" or "24 hours".
 *
 * @internal Exported for tests.
 */
export function describeLifetime(ms: number): string {
  if (ms < MINUTE_MS) return "less than a minute";
  const minutes = rounded(ms / MINUTE_MS);
  if (minutes < 60) return `up to ${countOf(minutes, "minute")}`;
  const hours = rounded(ms / HOUR_MS);
  return `up to ${hours % 24 === 0 ? countOf(hours / 24, "day") : countOf(hours, "hour")}`;
}

/**
 * The instructions sent to the client. The sentence about cached results states the configured
 * lifetimes, and is left out when the cache is off (`lifetimes` undefined): nothing is kept then.
 *
 * @internal Exported for tests.
 */
export function serverInstructions(lifetimes: CacheLifetimes | undefined): string {
  return [
    "Tools for New Zealand legislation from the official legislation.govt.nz API (Parliamentary Counsel Office).",
    "Typical flow: search_legislation to find a work_id; get_legislation (with as_at for a past date) for the version and links; get_table_of_contents for section labels; get_provision_text to read a section; get_definition for what a defined term means (every definition of it, without reading a whole definitions section); compare_versions to see what changed; list_versions for the amendment history.",
    "Cite the title, version date and the dated permalink (it does not change when the law is amended), and point the user to the official version on legislation.govt.nz.",
    "Provisions usually have a provision_id (null where the XML gives none; every section in the Acts this project checked had one). It is a DLM or LMS ID, and PCO says an ID stays with its element across versions. get_provision_text and compare_versions accept it in place of labels: it picks one provision where a label repeats, and compare_versions matches a provision by its ID in both versions, also where its label differs. PCO says the website redirects a provision's latest_url to the newest version that contains it; for a citation of what was read, use the dated links (permalink or provision_permalink).",
    "Each user's API key has a daily quota (get_api_quota), so prefer specific searches over many broad ones.",
    ...(lifetimes === undefined
      ? []
      : [
          `Results can be behind the live API, because this server keeps them in memory: searches, version lists and version details for ${describeLifetime(lifetimes.currentMs)}, and provision text and definitions for ${describeLifetime(lifetimes.textMs)}. A result that used a kept copy says when it was fetched, in its notes. If it matters whether something was published recently, repeat the call with refresh: true to ask PCO again, or tell the user to check legislation.govt.nz.`,
        ]),
  ].join("\n");
}

/** The instructions with the cache on and the default lifetimes. */
export const SERVER_INSTRUCTIONS = serverInstructions(cacheLifetimes());

/** Registers one tool, keeping its input/output types tied to its schemas. */
function register<
  I extends z.ZodType & StandardSchemaWithJSON,
  O extends z.ZodType & StandardSchemaWithJSON,
>(server: McpServer, tool: ToolDefinition<I, O>, deps: ToolDeps): void {
  // The SDK types the callback as a conditional type that TypeScript cannot resolve for a
  // generic I, so the handler is written against the SDK's own callback type explicitly.
  const handler = (async (args: z.output<I>, ctx: ServerContext) => {
    try {
      // The SDK has already validated args against inputSchema.
      const output = await tool.run(args, deps, ctx.mcpReq.signal);
      return toResult(output as Record<string, unknown>);
    } catch (error) {
      return toErrorResult(error, deps.logger, tool.name);
    }
  }) as ToolCallback<I>;

  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: { title: tool.title, ...tool.annotations },
    },
    handler,
  );
}

export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: VERSION },
    // The tool, resource and prompt lists never change at runtime, so do not advertise
    // list-changed notifications.
    {
      instructions: serverInstructions(deps.cacheLifetimes),
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
    },
  );
  register(server, searchLegislation, deps);
  register(server, getLegislation, deps);
  register(server, listVersions, deps);
  register(server, getTableOfContents, deps);
  register(server, getProvisionText, deps);
  register(server, getDefinition, deps);
  register(server, compareVersions, deps);
  register(server, getApiQuota, deps);
  registerResources(server, deps);
  registerPrompts(server);
  return server;
}
