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
