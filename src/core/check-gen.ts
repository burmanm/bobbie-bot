/**
 * The generated check (R-6 step 4; L-5 steps 1, 3, 4): a held grep detector
 * becomes a small POSIX shell script for the repository's check command and
 * CI ("a small script ... in the repository's check command"; the bot does
 * not host or run it, D-11), with a test that makes it fail on purpose and a
 * count of the files it looked at (RP §3.1). Pure: text in, text out.
 *
 * Only a pattern in a subset where pi's grep (ripgrep), `grep -E` and a
 * JavaScript RegExp agree is accepted, so the check means what the detector
 * meant and the in-process evaluation here matches the script: literal
 * characters, `.`, `[...]` without backslashes or POSIX classes, `^ $ * + ?
 * | ( ) { }` with no quantifier right after another (`+?` is lazy in ripgrep
 * and JavaScript but `(X+)?` in grep -E), and a backslash only before one of
 * `. [ ] ( ) { } * + ? | ^ $ / \`. No single quote, which delimits it in the script, and no control
 * character. Anything else is refused, never rewritten.
 *
 * Layout in the repository, under `.review/checks/<id>/` (a dot directory,
 * which Go and most linters skip, so the fixtures are not built):
 * `check.sh <root>` exits 1 on a hit; `test.sh` runs it on `must-flag/`
 * (must exit 1) and `must-not-flag/` (must exit 0). The check never scans
 * `.review/`, so its own fixtures do not trip it, nor any `.git`
 * directory; a binary file is counted but never a hit (`grep -I`).
 */
import type { GrepSpec } from "./script-census.ts";

export const CHECKS_DIR = ".review/checks";

export interface CheckSpec {
  /** ERE, the subset above. */
  pattern: string;
  /** A directory relative to the repository root; "." for all. */
  dir: string;
  /** A file-name glob for `find -name`, or undefined for every file. */
  name?: string;
  ignoreCase: boolean;
}

const ESCAPABLE = new Set([".", "[", "]", "(", ")", "{", "}", "*", "+", "?", "|", "^", "$", "/", "\\"]);
const PLAIN = /^[A-Za-z0-9 _.,:;=!<>(){}[\]^$*+?|/"&%#@~`-]$/;

/** Why a pattern is outside the safe subset, or undefined when it is in it. */
export function unsafePattern(p: string): string | undefined {
  if (p.length === 0 || p.length > 200) return "the pattern must have 1 to 200 characters";
  let inBracket = false;
  // The last token was a quantifier (`*`, `+`, `?`, `{n,m}`). Another right after it is lazy in
  // ripgrep and JavaScript (`+?`) or an error there, but `(X+)?` in grep -E: refused.
  let afterQuantifier = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "\\") {
      if (inBracket) return "a backslash inside [...] means different things to grep -E and to ripgrep";
      const n = p[i + 1];
      if (n === undefined || !ESCAPABLE.has(n)) return `\\${n ?? ""} is not in the safe subset (only escaped punctuation)`;
      i++;
      afterQuantifier = false;
      continue;
    }
    if (!PLAIN.test(c)) return `${JSON.stringify(c)} is not in the safe subset`;
    if (!inBracket) {
      const interval = c === "{" ? /^\{\d+(,\d*)?\}/.exec(p.slice(i)) : null;
      if (c === "*" || c === "+" || c === "?" || interval !== null) {
        if (afterQuantifier) return "a quantifier after a quantifier (lazy in ripgrep and JavaScript, not in grep -E)";
        afterQuantifier = true;
        if (interval !== null) i += interval[0].length - 1;
        continue;
      }
      afterQuantifier = false;
    }
    if (inBracket && c === "[" && p[i + 1] === ":") return "POSIX classes [:...:] are not in the safe subset";
    if (c === "[" && !inBracket && (p[i + 1] === "]" || p.slice(i + 1, i + 3) === "^]")) return "a ] first in [...] means different things to grep -E and to JavaScript";
    if (c === "[" && !inBracket) inBracket = true;
    else if (c === "]" && inBracket) inBracket = false;
  }
  if (inBracket) return "an unclosed [";
  try {
    new RegExp(p);
  } catch (e) {
    return `not a valid pattern: ${(e as Error).message}`;
  }
  return undefined;
}

const escapeEre = (s: string) => s.replace(/[.[\](){}*+?|^$\\/]/g, (c) => `\\${c}`);

/** The check a grep detector describes, or why it cannot be one. */
export function checkSpec(g: GrepSpec): CheckSpec | { refused: string } {
  const pattern = g.literal === true ? escapeEre(g.pattern) : g.pattern;
  const bad = unsafePattern(pattern);
  if (bad !== undefined) return { refused: bad };
  const dir = (g.path ?? ".").replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
  if (!/^(\.|[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*)$/.test(dir) || dir.split("/").includes("..")) return { refused: `the search path ${JSON.stringify(g.path)} is not a plain directory` };
  if (dir === ".review" || dir.startsWith(".review/")) return { refused: "the search path is inside .review/" };
  const spec: CheckSpec = { pattern, dir, ignoreCase: g.ignoreCase === true };
  if (g.glob !== undefined) {
    const name = g.glob.replace(/^(\*\*\/)+/, "");
    if (!/^[*?A-Za-z0-9._-]+$/.test(name)) return { refused: `the glob ${JSON.stringify(g.glob)} is not a plain file-name pattern` };
    spec.name = name;
  }
  return spec;
}

/** A file-name glob (`*`, `?`) as a RegExp, as `find -name` matches it. */
function nameRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
}

/** Whether a repository-relative path is one the check scans. */
export function inScope(spec: CheckSpec, path: string): boolean {
  if (path === ".review" || path.startsWith(".review/")) return false;
  // Git's own files, at any depth (a submodule, a vendored checkout), as `find -name .git -prune`.
  if (path.split("/").includes(".git")) return false;
  if (spec.dir !== "." && !path.startsWith(`${spec.dir}/`)) return false;
  return spec.name === undefined || nameRegExp(spec.name).test(path.split("/").at(-1)!);
}

export interface CheckRun {
  checked: number;
  hits: Array<{ path: string; line: number; text: string }>;
}

/** The check run in-process over files (repository-relative path → text), with the script's semantics. */
export function runCheck(spec: CheckSpec, files: ReadonlyMap<string, string>): CheckRun {
  const re = new RegExp(spec.pattern, spec.ignoreCase ? "i" : "");
  const run: CheckRun = { checked: 0, hits: [] };
  for (const [path, text] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!inScope(spec, path)) continue;
    run.checked++;
    // A binary file is looked at but never a hit, as `grep -I`.
    if (text.includes("\u0000")) continue;
    text.split("\n").forEach((line, i) => {
      if (re.test(line.replace(/\r$/, ""))) run.hits.push({ path, line: i + 1, text: line });
    });
  }
  return run;
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** `check.sh`: scans a root (default the current directory), prints hits and the file count, exits 1 on a hit. */
export function checkScript(id: string, spec: CheckSpec, about: string): string {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Error(`invalid check id: ${JSON.stringify(id)}`);
  if (unsafePattern(spec.pattern) !== undefined) throw new Error("unsafe pattern");
  const find = `find ${sq(spec.dir)} \\( -path ./.review -o -name .git \\) -prune -o -type f${spec.name === undefined ? "" : ` -name ${sq(spec.name)}`} -print`;
  return [
    "#!/bin/sh",
    `# review-bot check ${id}: ${about.replace(/[\r\n]+/g, " ")}`,
    "# Promoted from review findings (L-5); generated by review-bot learn. Review it like any code.",
    "# Usage: check.sh [root]. Exits 1 when the pattern is found; prints how many files it checked.",
    "set -eu",
    'cd "${1:-.}"',
    `pattern=${sq(spec.pattern)}`,
    `files=$(${find} 2>/dev/null || true)`,
    'checked=$(printf "%s" "$files" | grep -c . || true)',
    `hits=$(printf "%s\\n" "$files" | while IFS= read -r f; do [ -n "$f" ] && grep -nHIE${spec.ignoreCase ? "i" : ""} -- "$pattern" "$f" || true; done)`,
    'if [ -n "$hits" ]; then',
    '  printf "%s\\n" "$hits"',
    `  echo "review-bot check ${id}: found (checked $checked file(s))" >&2`,
    "  exit 1",
    "fi",
    `echo "review-bot check ${id}: checked $checked file(s), nothing found"`,
    "",
  ].join("\n");
}

/** `test.sh`: the check must flag `must-flag/` and pass `must-not-flag/` (evidence able to fail). */
export function checkTestScript(id: string): string {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Error(`invalid check id: ${JSON.stringify(id)}`);
  return [
    "#!/bin/sh",
    `# Test of review-bot check ${id}: it must fail on purpose on must-flag/ and pass on must-not-flag/.`,
    "set -u",
    'here=$(cd "$(dirname "$0")" && pwd)',
    'if sh "$here/check.sh" "$here/must-flag" >/dev/null 2>&1; then echo "FAIL: the check found nothing in must-flag/"; exit 1; fi',
    'if ! sh "$here/check.sh" "$here/must-not-flag"; then echo "FAIL: the check flags must-not-flag/"; exit 1; fi',
    'echo "ok: the check flags must-flag/ and passes must-not-flag/"',
    "",
  ].join("\n");
}
