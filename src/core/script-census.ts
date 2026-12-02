/**
 * The census of saved codemode scripts (R-6 step 1; A-6, L-5 "a possible
 * further input"): which scripts could be the start of a deterministic
 * check, by mechanical rules on what the model wrote. Pure: the store
 * supplies the run records and their `scripts.json`.
 *
 * Classes:
 *
 * - `unreplayable`: the saved source was cut or redacted, or the script
 *   did not finish with a result. What would run is not what ran.
 * - `detector`: a search that could run over any tree. Its only nested
 *   calls are `grep`, `find` and `ls`; every tool call in the source has
 *   literal arguments; at least one `grep` has a literal pattern and
 *   searches a directory (or the whole tree), not a named file.
 * - `one-off`: reads named files, greps one file, or builds its arguments
 *   at run time: an investigation of this PR, not a rule.
 * - `other`: calls no tool (arithmetic, string handling).
 *
 * A script is linked to the findings it produced: a published finding
 * keeps the `scriptId` of the script that reported it (A-6). The source is
 * model output and PR-influenced: it is parsed, never run, here.
 */
import { Type, type Static } from "typebox";
import type { Cluster } from "./learn.ts";
import type { RunRecord } from "./run-record.ts";
import type { SavedScript, SavedScripts } from "./saved-scripts.ts";

export const SCRIPT_CLASSES = ["detector", "one-off", "other", "unreplayable"] as const;
export type ScriptClass = (typeof SCRIPT_CLASSES)[number];

const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);

export const GrepSpec = Type.Object(
  {
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Type.String()),
    glob: Type.Optional(Type.String()),
    ignoreCase: Type.Optional(Type.Boolean()),
    literal: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type GrepSpec = Static<typeof GrepSpec>;

export const CensusScript = Type.Object(
  {
    prNumber: Type.Integer({ minimum: 1 }),
    runId: Type.String(),
    scriptId: Type.String(),
    step: Type.String(),
    class: Type.Enum(SCRIPT_CLASSES),
    reason: Type.String(),
    /** Fingerprints of the published findings it produced. */
    findings: Type.Array(Type.String()),
    /** A detector's directory searches, in source order. */
    greps: Type.Array(GrepSpec),
  },
  { additionalProperties: false },
);
export type CensusScript = Static<typeof CensusScript>;

const Count = Type.Integer({ minimum: 0 });
export const ClassCounts = Type.Object(
  { detector: Count, "one-off": Count, other: Count, unreplayable: Count },
  { additionalProperties: false },
);
export type ClassCounts = Static<typeof ClassCounts>;

export const ScriptCensus = Type.Object(
  {
    runs: Count,
    /** Runs whose records list saved scripts. */
    runsWithScripts: Count,
    /** Scripts left out by the file's cap, over all runs. */
    dropped: Count,
    total: ClassCounts,
    /** Scripts that produced a published finding. */
    producedFindings: ClassCounts,
    scripts: Type.Array(CensusScript),
  },
  { additionalProperties: false },
);
export type ScriptCensus = Static<typeof ScriptCensus>;

// ---- reading tool calls out of a source --------------------------------------------

type Literal = string | number | boolean;
export interface ParsedCall {
  tool: string;
  /** Literal arguments; absent when the argument is not one object literal of literals. */
  args?: Record<string, Literal>;
}

/** A JS string literal starting at `i` (its quote), or undefined when it is not a plain one. */
function stringAt(src: string, i: number): { value: string; end: number } | undefined {
  const q = src[i];
  if (q !== '"' && q !== "'" && q !== "`") return undefined;
  let out = "";
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j]!;
    if (c === q) return { value: out, end: j + 1 };
    if (q === "`" && c === "$" && src[j + 1] === "{") return undefined;
    if (c === "\n" && q !== "`") return undefined;
    if (c === "\\") {
      const n = src[++j];
      if (n === undefined) return undefined;
      const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", b: "\b", f: "\f", v: "\v" };
      if (n === "u") {
        const hex = /^[0-9a-fA-F]{4}/.exec(src.slice(j + 1));
        if (hex === null) return undefined;
        out += String.fromCharCode(parseInt(hex[0], 16));
        j += 4;
      } else if (n === "x") {
        const hex = /^[0-9a-fA-F]{2}/.exec(src.slice(j + 1));
        if (hex === null) return undefined;
        out += String.fromCharCode(parseInt(hex[0], 16));
        j += 2;
      } else if (n === "\n") {
        // line continuation
      } else {
        out += map[n] ?? n;
      }
      continue;
    }
    out += c;
  }
  return undefined;
}

/** An object literal of literal values starting at `i` (its `{`). */
function objectAt(src: string, i: number): { value: Record<string, Literal>; end: number } | undefined {
  const value: Record<string, Literal> = {};
  let j = i + 1;
  const ws = () => {
    while (j < src.length && /\s/.test(src[j]!)) j++;
  };
  for (;;) {
    ws();
    if (src[j] === "}") return { value, end: j + 1 };
    let key: string;
    const ks = stringAt(src, j);
    if (ks !== undefined) {
      key = ks.value;
      j = ks.end;
    } else {
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(j));
      if (m === null) return undefined;
      key = m[0];
      j += key.length;
    }
    ws();
    if (src[j] !== ":") return undefined;
    j++;
    ws();
    const vs = stringAt(src, j);
    if (vs !== undefined) {
      value[key] = vs.value;
      j = vs.end;
    } else {
      const m = /^(true|false|-?\d+(?:\.\d+)?)(?![\w$.])/.exec(src.slice(j));
      if (m === null) return undefined;
      value[key] = m[1] === "true" ? true : m[1] === "false" ? false : Number(m[1]);
      j += m[0].length;
    }
    ws();
    if (src[j] === ",") j++;
    else if (src[j] !== "}") return undefined;
  }
}

/** Every `tools.<name>(…)` call in a source, with its arguments when they are one literal object. */
export function parseToolCalls(source: string): ParsedCall[] {
  const out: ParsedCall[] = [];
  const re = /\btools\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    let j = m.index + m[0].length;
    while (j < source.length && /\s/.test(source[j]!)) j++;
    const call: ParsedCall = { tool: m[1]! };
    if (source[j] === "{") {
      const o = objectAt(source, j);
      if (o !== undefined) {
        let k = o.end;
        while (k < source.length && /\s/.test(source[k]!)) k++;
        if (source[k] === ")") call.args = o.value;
      }
    }
    out.push(call);
  }
  return out;
}

/** A path that names a directory rather than a file: no extension on its last segment. */
function directoryLike(path: string | undefined): boolean {
  if (path === undefined || path === "" || path === "." || path === "./") return true;
  const last = path.replace(/\/+$/, "").split("/").at(-1) ?? "";
  return !/\.[A-Za-z0-9]{1,6}$/.test(last) && !/[*?[\]{}]/.test(last);
}

function grepSpec(args: Record<string, Literal>): GrepSpec | undefined {
  if (typeof args.pattern !== "string" || args.pattern === "") return undefined;
  const g: GrepSpec = { pattern: args.pattern };
  if (typeof args.path === "string") g.path = args.path;
  if (typeof args.glob === "string") g.glob = args.glob;
  if (typeof args.ignoreCase === "boolean") g.ignoreCase = args.ignoreCase;
  if (typeof args.literal === "boolean") g.literal = args.literal;
  return g;
}

export function classifyScript(s: SavedScript): { class: ScriptClass; reason: string; greps: GrepSpec[] } {
  if (s.sourceTruncated || s.sourceRedacted) return { class: "unreplayable", reason: `its source was ${s.sourceTruncated ? "cut" : "redacted"}`, greps: [] };
  if (s.outcome !== "ok") return { class: "unreplayable", reason: `it ended ${s.outcome}`, greps: [] };
  const calls = parseToolCalls(s.source);
  const nested = new Set(s.nestedCalls.map((c) => c.tool));
  if (calls.length === 0 && nested.size === 0) return { class: "other", reason: "it calls no tool", greps: [] };
  const notSearch = [...new Set([...nested, ...calls.map((c) => c.tool)])].filter((t) => !SEARCH_TOOLS.has(t));
  if (notSearch.length > 0) return { class: "one-off", reason: `it calls ${notSearch.sort().join(", ")}`, greps: [] };
  if (calls.some((c) => c.args === undefined)) return { class: "one-off", reason: "it builds tool arguments at run time", greps: [] };
  const greps = calls.filter((c) => c.tool === "grep").map((c) => grepSpec(c.args!));
  if (greps.length === 0 || greps.some((g) => g === undefined)) return { class: "one-off", reason: "it lists files but searches no pattern", greps: [] };
  const fileGreps = greps.filter((g) => !directoryLike(g!.path));
  if (fileGreps.length === greps.length) return { class: "one-off", reason: "it searches named files only", greps: [] };
  return { class: "detector", reason: "literal pattern searches over directories", greps: greps.filter((g) => directoryLike(g!.path)) as GrepSpec[] };
}

const zero = (): ClassCounts => ({ detector: 0, "one-off": 0, other: 0, unreplayable: 0 });

/** Every saved script of a repository's runs, classed and linked to its findings. */
export function scriptCensus(runs: ReadonlyArray<{ record: RunRecord; scripts?: SavedScripts }>): ScriptCensus {
  const c: ScriptCensus = { runs: runs.length, runsWithScripts: 0, dropped: 0, total: zero(), producedFindings: zero(), scripts: [] };
  for (const { record, scripts } of runs) {
    if (scripts === undefined || scripts.scripts.length + scripts.droppedScripts === 0) continue;
    c.runsWithScripts++;
    c.dropped += scripts.droppedScripts;
    for (const s of scripts.scripts) {
      const k = classifyScript(s);
      const findings = record.findings.filter((f) => f.status === "published" && f.scriptId === s.id).map((f) => f.fingerprint);
      c.total[k.class]++;
      if (findings.length > 0) c.producedFindings[k.class]++;
      c.scripts.push({ prNumber: record.run.prNumber, runId: record.run.runId, scriptId: s.id, step: s.step, class: k.class, reason: k.reason, findings, greps: k.greps });
    }
  }
  return c;
}

/** The census scripts that produced a cluster's findings (by run and fingerprint). */
export function scriptsOfCluster(census: ScriptCensus, cluster: Pick<Cluster, "listed">): CensusScript[] {
  const keys = new Set(cluster.listed.map((f) => `${f.runId}\n${f.fingerprint}`));
  return census.scripts.filter((s) => s.findings.some((fp) => keys.has(`${s.runId}\n${fp}`)));
}
