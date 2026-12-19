// Helpers for tests that read GitHub Actions workflow files as text.

/**
 * Every line of every `run:` step (the one-line form and each line of a `run: |` block), with its
 * 1-based line number, so tests can check what shell code a workflow runs.
 */
export function runLines(workflow: string): { readonly line: number; readonly text: string }[] {
  const lines = workflow.split("\n");
  const found: { line: number; text: string }[] = [];
  lines.forEach((line, i) => {
    const run = /^(\s+)(?:- )?run: (.*)$/u.exec(line);
    if (run === null) return;
    found.push({ line: i + 1, text: run[2] ?? "" });
    if (run[2] !== "|") return;
    // The block body is every following line indented deeper than the "run:" key.
    const keyIndent = (run[1] ?? "").length + (line.trimStart().startsWith("- ") ? 2 : 0);
    for (let j = i + 1; j < lines.length; j += 1) {
      const body = lines[j] ?? "";
      if (body.trim() !== "" && body.length - body.trimStart().length <= keyIndent) break;
      found.push({ line: j + 1, text: body });
    }
  });
  return found;
}

/** A workflow without its comment lines (comments are not commands). */
export function commands(workflow: string): string {
  return workflow
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * The keys at one indentation level of a block, in order, each with the value written on its own
 * line ("" when the value is a nested block). Strict: a line at that level that is not a plain
 * `key:` or `key: value` (a quoted key, a merge key, a list item) is an error, so nothing at that
 * level can go unseen.
 */
function keysAt(lines: readonly string[], indent: number): Map<string, string> {
  const found = new Map<string, string>();
  // The first line at or below this level must be at it: a block indented deeper (valid YAML)
  // would otherwise read as having no keys.
  const first = lines.find((line) => line.trim() !== "" && indentOf(line) >= indent);
  if (first !== undefined && indentOf(first) !== indent) {
    throw new Error(`expected a key at indent ${String(indent)}: "${first}"`);
  }
  for (const line of lines) {
    if (line.trim() === "" || indentOf(line) !== indent) continue;
    const key = /^ *([A-Za-z_][A-Za-z0-9_-]*):(?: (.*))?$/u.exec(line);
    if (key === null) throw new Error(`not a plain key at indent ${String(indent)}: "${line}"`);
    const name = String(key[1]);
    if (found.has(name)) throw new Error(`"${name}" appears twice at indent ${String(indent)}`);
    found.set(name, key[2] ?? "");
  }
  return found;
}

/** The top-level keys of a workflow file (name, on, permissions, jobs and so on), with values. */
export function topLevelKeys(workflow: string): Map<string, string> {
  return keysAt(commands(workflow).split("\n"), 0);
}

/**
 * The lines nested under a key that sits at the given indentation (for example the entries of a
 * job's `permissions:`), up to the next line at that indentation or shallower.
 */
export function nested(block: string, key: string, indent: number): string[] {
  const lines = block.split("\n");
  const start = lines.findIndex(
    (line) => line.startsWith(`${" ".repeat(indent)}${key}:`) && indentOf(line) === indent,
  );
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim() !== "" && indentOf(line) <= indent);
  return (end < 0 ? rest : rest.slice(0, end)).filter((line) => line.trim() !== "");
}

/**
 * Every job of a workflow, by id, without comment lines: each is its `  id:` line and everything
 * under it. Strict, so that no job can go unseen: the file must have exactly one top-level
 * `jobs:` key, it must be the last top-level key, and every line indented by two spaces under it
 * must be a job id as GitHub defines one (a letter or "_", then letters, digits, "-" or "_")
 * with its body as a nested block. Anything else (a quoted id, a job written on one line, a tab,
 * an odd indentation) is an error.
 */
export function jobs(workflow: string): Map<string, string> {
  const lines = commands(workflow).split("\n");
  const start = lines.indexOf("jobs:");
  if (start < 0 || lines.lastIndexOf("jobs:") !== start) {
    throw new Error("expected exactly one top-level jobs: key");
  }
  const result = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") {
      current?.push(line);
      continue;
    }
    const indent = /^ */u.exec(line)?.[0].length ?? 0;
    const id = /^ {2}([A-Za-z_][A-Za-z0-9_-]*):$/u.exec(line)?.[1];
    if (id !== undefined && !result.has(id)) {
      current = [line];
      result.set(id, current);
    } else if (indent >= 4 && indent === indentOf(line) && current !== undefined) {
      current.push(line);
    } else {
      throw new Error(`cannot place this line under jobs: "${line}"`);
    }
  }
  return new Map([...result].map(([id, body]) => [id, `${body.join("\n").trimEnd()}\n`]));
}

/** A job's own keys (needs, if, permissions, steps and so on), each with its one-line value. */
export function jobKeys(job: string): Map<string, string> {
  return keysAt(job.split("\n"), 4);
}

/** The steps of a job, in order: each is the text after its "- ", without trailing blank lines. */
export function steps(job: string): string[] {
  const at = job.indexOf("\n    steps:\n");
  if (at < 0) return [];
  const body = nested(job, "steps", 4);
  // Every line is a step's first line ("- " then the key, at indent 6), a step's key (indent 8)
  // or nested deeper; a list indented further, or extra spaces after "-", is refused.
  for (const line of body) {
    if (indentOf(line) < 10 && !/^ {6}- \S/u.test(line) && !/^ {8}[^\s-]/u.test(line)) {
      throw new Error(`not a step: "${line}"`);
    }
  }
  return `\n${body.join("\n")}`
    .split(/\n {6}- /u)
    .slice(1)
    .map((step) => step.trimEnd());
}

/** A step's own keys (name, if, uses, with, env, run and so on), in order. */
export function stepKeys(step: string): string[] {
  // The first key follows the "- ", so it is written as if indented with the others.
  return [...keysAt(`        ${step}`.split("\n"), 8).keys()];
}

/** The inputs of a step's `with:`, as written, one `name: value` per entry. */
export function stepInputs(step: string): string[] {
  return nested(`        ${step}`, "with", 8).map((line) => line.trim());
}

/** The jobs a job names in its own `needs` (one name, or a one-line list). */
export function needs(job: string): string[] {
  const value = jobKeys(job).get("needs");
  if (value === undefined) return [];
  if (value === "") throw new Error("needs must be written on one line");
  return value
    .replace(/^\[|\]$/gu, "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

/**
 * One top-level job of a workflow, by its key: the text from its "  <key>:" line up to the next
 * job (or the end of the file), without comment lines (comments are not commands).
 */
export function jobOf(workflow: string, key: string): string {
  const body = workflow
    .slice(workflow.indexOf("\njobs:\n"))
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
  const start = body.indexOf(`\n  ${key}:\n`);
  if (start < 0) throw new Error(`the workflow has no job "${key}"`);
  const next = body.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/u);
  return next < 0 ? body.slice(start + 1) : body.slice(start + 1, start + 2 + next);
}

/**
 * One step of a job (as returned by jobOf), found by a line it contains: the text from its
 * "      - " line up to the next step, or the end of the job.
 */
export function stepOf(job: string, containing: string): string {
  const steps = job.split(/\n(?= {6}- )/u).slice(1);
  const found = steps.filter((step) => step.includes(containing));
  if (found.length !== 1) {
    throw new Error(`expected one step containing "${containing}", found ${String(found.length)}`);
  }
  return String(found[0]).replace(/\n+$/u, "");
}
