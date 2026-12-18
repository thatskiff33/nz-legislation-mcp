/**
 * Runtime configuration, parsed once from environment variables at start-up.
 *
 * Error messages name the variable at fault but never echo its value.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { z } from "zod";
import { DEFAULT_CACHE_HOURS } from "./api/cache.js";
import { Secret } from "./secret.js";

/** @internal Exported for tests. */
export const ENV = {
  apiKey: "LEGISLATION_NZ_API_KEY",
  apiKeyFile: "LEGISLATION_NZ_API_KEY_FILE",
  timeoutMs: "LEGISLATION_NZ_TIMEOUT_MS",
  cache: "LEGISLATION_NZ_CACHE",
  cacheHours: "LEGISLATION_NZ_CACHE_HOURS",
  cacheTextHours: "LEGISLATION_NZ_CACHE_TEXT_HOURS",
  logLevel: "LEGISLATION_NZ_LOG_LEVEL",
} as const;

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Response caching modes. `memory` (the default) keeps results in this process only, for the
 * lifetimes below; `off` asks the API every time. PCO replied by email on 17 December 2026
 * that it has no concerns with caching responses; the default and the lifetimes are this
 * project's own choices (docs/api-notes.md, issue #3).
 */
const CACHE_MODES = ["off", "memory"] as const;
type CacheMode = (typeof CACHE_MODES)[number];

/** Longest cache lifetime a setting accepts: one year. */
const MAX_CACHE_HOURS = 8760;

/**
 * A cache lifetime in hours: a plain decimal number greater than 0 and at most one year. Other
 * number spellings (1e3, 0x10, a sign) are refused, so a typing slip is not read as a lifetime.
 */
const CacheHoursSchema = z.string().transform((raw, ctx) => {
  const text = raw.trim();
  const hours = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  if (hours > 0 && hours <= MAX_CACHE_HOURS) return hours;
  ctx.addIssue({
    code: "custom",
    message: `it must be a number of hours greater than 0 and at most ${String(MAX_CACHE_HOURS)} (one year). Decimals are allowed: 0.25 is 15 minutes.`,
  });
  return z.NEVER;
});

export interface Config {
  readonly apiKey: Secret;
  /** Where the key came from, for messages (never the key itself). */
  readonly keySource: string;
  readonly timeoutMs: number;
  readonly cache: CacheMode;
  /**
   * Lifetime, in hours, of the "what is current" tier: search results, a work's version list
   * and a dated version's record. Not used when `cache` is `off` (but still checked).
   */
  readonly cacheHours: number;
  /**
   * Lifetime, in hours, of the "fixed text" tier: provision text rendered from a dated
   * version's XML. Not used when `cache` is `off` (but still checked).
   */
  readonly cacheTextHours: number;
  readonly logLevel: LogLevel;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** Placeholder values people paste from setup instructions by mistake. */
const PLACEHOLDER_KEYS = new Set([
  "your_key",
  "your-key",
  "your-key-here",
  "your_key_here",
  "your_api_key",
  "your-api-key",
  "your_api_key_here",
  "your-api-key-here",
  "changeme",
  "xxx",
]);
/** Unexpanded variables (`${VAR}`, `$VAR`, `%VAR%`) and template markers (`<your key>`). */
const PLACEHOLDER_PATTERN =
  /^\$\{.*\}$|^\$[A-Za-z_][A-Za-z0-9_]*$|^%[A-Za-z_][A-Za-z0-9_]*%$|^<.*>$/;

/** Upper bound for a key file; anything larger is not a key. */
const MAX_KEY_FILE_BYTES = 4096;

const MIN_KEY_LENGTH = 8;
const MAX_KEY_LENGTH = 512;
/** Printable ASCII with no spaces: rules out pasted whitespace, quotes and control characters. */
const KEY_CHARSET = /^[\x21-\x7e]+$/;

/** Validates a key's format (placeholders, length, characters). Shared with `setup`. */
export function validateKey(raw: string, source: string): string | Error {
  const key = raw.trim();
  if (key.length === 0) return new Error(`${source} is empty.`);
  if (PLACEHOLDER_KEYS.has(key.toLowerCase()) || PLACEHOLDER_PATTERN.test(key)) {
    return new Error(
      `${source} contains placeholder text or an unexpanded variable. Replace it with your API key.`,
    );
  }
  if (key.length < MIN_KEY_LENGTH || key.length > MAX_KEY_LENGTH) {
    return new Error(
      `${source} must be ${String(MIN_KEY_LENGTH)} to ${String(MAX_KEY_LENGTH)} characters.`,
    );
  }
  // Quotes and backslashes are refused: they are never in real keys, and JSON escaping of a
  // backslash would stop the log redactor from recognising the key.
  if (!KEY_CHARSET.test(key) || /["'\\]/u.test(key)) {
    return new Error(`${source} contains spaces, quotes, backslashes or non-printable characters.`);
  }
  return key;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Parses one optional variable; records a problem (without the value) and falls back if invalid. */
function parseOption<T>(
  env: Env,
  name: string,
  schema: z.ZodType<T>,
  fallback: T,
  problems: string[],
): T {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  problems.push(`${name} is invalid: ${result.error.issues.map((i) => i.message).join("; ")}`);
  return fallback;
}

interface ReadOptions {
  /** Refuse files that other users can read (POSIX only). */
  readonly requirePrivate: boolean;
  /** Return undefined instead of failing when the file does not exist. */
  readonly allowMissing: boolean;
}

type FileReader = (path: string, options: ReadOptions) => string | undefined;

/** A key-file problem whose message is safe to show (it never includes file contents). */
class KeyFileError extends Error {}

/**
 * Where `nz-legislation-mcp setup` stores the key, and where the server looks when no key
 * variable is set: $XDG_CONFIG_HOME (or ~/.config) on Linux and macOS, %APPDATA% on Windows.
 */
export function defaultKeyFilePath(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  // Empty or relative values are ignored (as the XDG spec requires), so the key file is never
  // resolved against the current directory, where it could be committed or supplied by a repo.
  // Path rules come from the target platform, not the host, so the result is the same wherever
  // this runs (and tests for one platform pass on another).
  const paths = platform === "win32" ? win32 : posix;
  const absolute = (value: string | undefined): string | undefined =>
    value !== undefined && paths.isAbsolute(value) ? value : undefined;
  const base =
    platform === "win32"
      ? (absolute(env["APPDATA"]) ?? paths.join(home, "AppData", "Roaming"))
      : (absolute(env["XDG_CONFIG_HOME"]) ?? paths.join(home, ".config"));
  return paths.join(base, "nz-legislation-mcp", "key");
}

/**
 * Why a key file must not be read, or undefined if it is acceptable. Pure, so every rule can be
 * tested on any platform; the private-mode rule applies only off Windows, where the user
 * profile's permissions protect the file instead.
 *
 * @internal Exported for tests.
 */
export function keyFileProblem(
  stats: { isFile(): boolean; readonly mode: number },
  path: string,
  requirePrivate: boolean,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!stats.isFile()) return "is not a regular file";
  if (requirePrivate && platform !== "win32" && (stats.mode & 0o077) !== 0) {
    return `can be read by other users; run: chmod 600 ${path}`;
  }
  return undefined;
}

/**
 * Reads a key file, refusing anything that is not a small regular file. This prevents, for
 * example, pointing at /dev/stdin (which would swallow MCP stdio traffic) or a huge file.
 */
const defaultReader: FileReader = (path, options) => {
  // Open once and check/read through the same descriptor (no check-then-use race). O_NONBLOCK
  // stops a FIFO from blocking the open; the regular-file check then rejects it.
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (options.allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw new KeyFileError("cannot be read");
  }
  try {
    const problem = keyFileProblem(fstatSync(fd), path, options.requirePrivate);
    if (problem !== undefined) throw new KeyFileError(problem);
    // Read at most one byte more than the limit, so oversized files are detected without
    // trusting the size reported by stat.
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > MAX_KEY_FILE_BYTES) {
        throw new KeyFileError(`is larger than ${String(MAX_KEY_FILE_BYTES)} bytes`);
      }
    }
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
};

/**
 * Loads configuration from the environment.
 *
 * The key comes from `LEGISLATION_NZ_API_KEY`, or from a file named by
 * `LEGISLATION_NZ_API_KEY_FILE` (Docker/Kubernetes secrets pattern), or else from the private
 * key file written by `nz-legislation-mcp setup`. Setting both variables is an error.
 */
export function loadConfig(
  env: Env = process.env,
  readFile: FileReader = defaultReader,
  keyFilePath: string = defaultKeyFilePath(env),
): Config {
  const problems: string[] = [];
  const direct = env[ENV.apiKey];
  const file = env[ENV.apiKeyFile];

  let key: string | undefined;
  let keySource: string | undefined;
  if (direct !== undefined && direct !== "" && file !== undefined && file !== "") {
    problems.push(`Set only one of ${ENV.apiKey} or ${ENV.apiKeyFile}, not both.`);
  } else if (file !== undefined && file !== "") {
    let contents: string | undefined;
    try {
      contents = readFile(file, { requirePrivate: false, allowMissing: false });
    } catch (error) {
      const reason = error instanceof KeyFileError ? error.message : "cannot be read";
      problems.push(`${ENV.apiKeyFile} points to a file that ${reason}.`);
    }
    if (contents !== undefined) {
      const result = validateKey(contents, `The file named by ${ENV.apiKeyFile}`);
      if (result instanceof Error) problems.push(result.message);
      else {
        key = result;
        keySource = `the file named by ${ENV.apiKeyFile} (${file})`;
      }
    }
  } else if (direct !== undefined && direct !== "") {
    const result = validateKey(direct, ENV.apiKey);
    if (result instanceof Error) problems.push(result.message);
    else {
      key = result;
      keySource = `the environment variable ${ENV.apiKey}`;
    }
  } else {
    let contents: string | undefined;
    try {
      contents = readFile(keyFilePath, { requirePrivate: true, allowMissing: true });
    } catch (error) {
      const reason = error instanceof KeyFileError ? error.message : "cannot be read";
      problems.push(`The key file ${keyFilePath} ${reason}.`);
    }
    if (contents === undefined && problems.length === 0) {
      problems.push(
        `No API key found. Run "npx nz-legislation-mcp setup", or set ${ENV.apiKey} (request a key by email to contact@pco.govt.nz).`,
      );
    } else if (contents !== undefined) {
      const result = validateKey(contents, `The key file ${keyFilePath}`);
      if (result instanceof Error) problems.push(result.message);
      else {
        key = result;
        keySource = `the key file saved by setup (${keyFilePath})`;
      }
    }
  }

  const timeoutMs = parseOption(
    env,
    ENV.timeoutMs,
    z.coerce.number().int().min(1_000).max(120_000),
    15_000,
    problems,
  );
  const cache = parseOption(env, ENV.cache, z.enum(CACHE_MODES), "memory", problems);
  const cacheHours = parseOption(
    env,
    ENV.cacheHours,
    CacheHoursSchema,
    DEFAULT_CACHE_HOURS.current,
    problems,
  );
  const cacheTextHours = parseOption(
    env,
    ENV.cacheTextHours,
    CacheHoursSchema,
    DEFAULT_CACHE_HOURS.text,
    problems,
  );
  const logLevel = parseOption(env, ENV.logLevel, z.enum(LOG_LEVELS), "info", problems);

  if (key === undefined || keySource === undefined || problems.length > 0) {
    throw new ConfigError(problems);
  }
  return {
    apiKey: new Secret(key),
    keySource,
    timeoutMs,
    cache,
    cacheHours,
    cacheTextHours,
    logLevel,
  };
}
