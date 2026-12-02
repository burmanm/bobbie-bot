/**
 * `review-bot compare` (R-7 step 5, L-7): an independently produced review,
 * in GitHub's review payload shape, against the bot's for the same PR: a
 * dry run's or live run's output, or the eval's captured
 * `run-<n>.review.json` files of one case. Mechanical (E-0): no model, no
 * network; the judging stays with whoever reads the diff.
 *
 * Exit codes: 0 compared, 1 a file could not be read or is not a review
 * payload, 2 usage error.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { BOT_VERSION, diffReviews, type ImportedReview, parseReviewPayload, renderReviewDiffMarkdown, ReviewImportError } from "../core/index.ts";
import type { Io } from "./main.ts";

export const COMPARE_USAGE = `  review-bot compare <imported.json> <bot.json | case dir> [--tolerance 0]
                  [--format md|json]
                  An independently produced review (GitHub review payload,
                  or a dry run's output) against the bot's: a review file, or
                  an eval case directory with run-<n>.review.json files.
                  Inline comments matched by file and overlapping lines:
                  what only one side raised, and per imported comment in how
                  many runs the bot raised it too (L-7). Markdown (default) or
                  JSON on stdout; no network
`;

const RUN_FILE = /^run-(\d+)\.review\.json$/;
const MAX_BYTES = 16 * 1024 * 1024;

function readReview(path: string): ImportedReview {
  const st = statSync(path);
  if (!st.isFile() || st.size > MAX_BYTES) throw new ReviewImportError(`${basename(path)} is not a readable file of at most 16 MiB`);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ReviewImportError(`${basename(path)} is not JSON`);
  }
  return parseReviewPayload(data, basename(path));
}

export async function runCompareCommand(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { tolerance: { type: "string" }, format: { type: "string" } }, strict: true, allowPositionals: true });
  } catch (e) {
    io.stderr(`compare: ${(e as Error).message}\n\n${COMPARE_USAGE}`);
    return 2;
  }
  const a = parsed.values;
  const [importedPath, botPath, ...extra] = parsed.positionals;
  const format = a.format ?? "md";
  const tolerance = a.tolerance === undefined ? 0 : /^\d{1,3}$/.test(a.tolerance) ? Number(a.tolerance) : NaN;
  const problems: string[] = [];
  if (importedPath === undefined || botPath === undefined || extra.length > 0) problems.push("give the imported review and the bot's review (or case directory)");
  if (Number.isNaN(tolerance)) problems.push("--tolerance must be a number of lines, 0 to 999");
  if (format !== "md" && format !== "json") problems.push(`--format must be md or json: ${JSON.stringify(format)}`);
  if (problems.length > 0) {
    io.stderr(`compare: ${problems.join("; ")}\n\n${COMPARE_USAGE}`);
    return 2;
  }
  try {
    const imported = readReview(importedPath!);
    let bot: ImportedReview[];
    let botName: string;
    if (statSync(botPath!).isDirectory()) {
      const files = readdirSync(botPath!)
        .map((f) => ({ f, m: RUN_FILE.exec(f) }))
        .filter((x): x is { f: string; m: RegExpExecArray } => x.m !== null)
        .sort((x, y) => Number(x.m[1]) - Number(y.m[1]));
      if (files.length === 0) throw new ReviewImportError(`${basename(botPath!)} has no run-<n>.review.json`);
      bot = files.map(({ f }) => readReview(join(botPath!, f)));
      botName = `${basename(botPath!)} (${files.length} run${files.length === 1 ? "" : "s"})`;
    } else {
      bot = [readReview(botPath!)];
      botName = basename(botPath!);
    }
    const diff = diffReviews({ imported, importedName: basename(importedPath!), bot, botName, tolerance, toolVersion: BOT_VERSION });
    io.stdout(format === "json" ? `${JSON.stringify(diff, null, 2)}\n` : renderReviewDiffMarkdown(diff));
    const missed = diff.importedComments.filter((c) => c.matchedRuns === 0).length;
    io.stderr(`compare: ${diff.imported.comments} imported comment(s), ${missed} the bot did not make; ${diff.botOnly.length} bot place(s) the imported review did not comment on\n`);
    return 0;
  } catch (e) {
    if (e instanceof ReviewImportError || (e as NodeJS.ErrnoException).code !== undefined) {
      io.stderr(`compare: ${(e as Error).message}\n`);
      return 1;
    }
    throw e;
  }
}
