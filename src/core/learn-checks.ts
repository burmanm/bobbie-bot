/**
 * The promotion-to-checks report (R-6; A-6, L-5): per repository, the
 * census of saved scripts, and each check candidate of the learn report
 * with the scripts that produced its findings. Later steps add fixtures
 * from history, whether the detector scripts hold on them, and the check.
 * JSON in the shared envelope (`kind: "learn-checks"`) and Markdown in
 * which every string from the store is inert (H-51). Pure.
 */
import { Type, type Static } from "typebox";
import { type LearnRepo, type LearnReport, threadLink } from "./learn.ts";
import { markdownTable, untrustedCell } from "./report.ts";
import { RUN_RECORD_TOOL } from "./run-record.ts";
import { ClassCounts, type ScriptCensus, ScriptCensus as ScriptCensusSchema, SCRIPT_CLASSES, scriptsOfCluster } from "./script-census.ts";
import { Category } from "./schemas.ts";
import { CheckFixture } from "./check-fixtures.ts";

export const LEARN_CHECKS_SCHEMA_VERSION = 1;

export const CandidateScript = Type.Object(
  {
    prNumber: Type.Integer({ minimum: 1 }),
    runId: Type.String(),
    scriptId: Type.String(),
    class: Type.Enum(SCRIPT_CLASSES),
    reason: Type.String(),
  },
  { additionalProperties: false },
);
export type CandidateScript = Static<typeof CandidateScript>;

export const ScriptHold = Type.Object(
  {
    /** The runs and ids of the scripts with this source. */
    scripts: Type.Array(Type.Object({ runId: Type.String(), scriptId: Type.String() }, { additionalProperties: false })),
    /** SHA-256 of the source, the same across runs that saved the same script. */
    sourceSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    holds: Type.Boolean(),
    reason: Type.String(),
    cases: Type.Array(
      Type.Object(
        {
          prNumber: Type.Integer({ minimum: 1 }),
          path: Type.String(),
          mustFlag: Type.Boolean(),
          mustNotFlag: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ScriptHold = Static<typeof ScriptHold>;

export const CheckCandidate = Type.Object(
  {
    /** The cluster's id. */
    id: Type.String({ pattern: "^[0-9a-f]{12}$" }),
    category: Category,
    rule: Type.Optional(Type.String()),
    pattern: Type.String(),
    prs: Type.Array(Type.Integer({ minimum: 1 })),
    findings: Type.Integer({ minimum: 0 }),
    mechanizableShare: Type.Number({ minimum: 0, maximum: 1 }),
    /** Scripts that produced the cluster's findings. */
    scripts: Type.Array(CandidateScript),
    byClass: ClassCounts,
    /** L-5 step 2, when a clone of the repository was given. */
    fixtures: Type.Optional(Type.Array(CheckFixture)),
    /** R-6 step 3: each distinct detector source replayed on the fixtures. */
    holds: Type.Optional(Type.Array(ScriptHold)),
    /** R-6 step 4: the check proposals built from the detectors that held. */
    checks: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.String({ pattern: "^[0-9a-f]{12}$" }),
            status: Type.Union([Type.Literal("ready"), Type.Literal("refused")]),
            detail: Type.Optional(Type.String()),
            defaultBranchHits: Type.Integer({ minimum: 0 }),
            deletesLine: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);
export type CheckCandidate = Static<typeof CheckCandidate>;

export const LearnChecksRepo = Type.Object(
  {
    repo: Type.String(),
    census: ScriptCensusSchema,
    candidates: Type.Array(CheckCandidate),
  },
  { additionalProperties: false },
);
export type LearnChecksRepo = Static<typeof LearnChecksRepo>;

export const LearnChecks = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    repo: Type.String(),
    generatedAt: Type.String(),
    kind: Type.Literal("learn-checks"),
    schemaVersion: Type.Literal(LEARN_CHECKS_SCHEMA_VERSION),
    name: Type.String(),
    repos: Type.Array(LearnChecksRepo),
  },
  { additionalProperties: false },
);
export type LearnChecks = Static<typeof LearnChecks>;

/** One repository's check candidates (the learn report's `check-candidate` clusters) with their scripts. */
export function checkCandidates(repo: LearnRepo, census: ScriptCensus): CheckCandidate[] {
  return repo.clusters
    .filter((c) => c.action === "check-candidate")
    .map((c) => {
      const scripts = scriptsOfCluster(census, c).map((s) => ({ prNumber: s.prNumber, runId: s.runId, scriptId: s.scriptId, class: s.class, reason: s.reason }));
      const byClass: ClassCounts = { detector: 0, "one-off": 0, other: 0, unreplayable: 0 };
      for (const s of scripts) byClass[s.class]++;
      const cand: CheckCandidate = {
        id: c.id,
        category: c.category,
        pattern: c.pattern,
        prs: c.prs,
        findings: c.findings.total,
        mechanizableShare: c.mechanizableShare,
        scripts,
        byClass,
      };
      if (c.rule !== undefined) cand.rule = c.rule;
      return cand;
    });
}

export function buildLearnChecks(learn: LearnReport, censuses: ReadonlyMap<string, ScriptCensus>): LearnChecks {
  const repos = learn.repos.map((r) => {
    const census = censuses.get(r.repo) ?? { runs: 0, runsWithScripts: 0, dropped: 0, total: zeroCounts(), producedFindings: zeroCounts(), scripts: [] };
    return { repo: r.repo, census, candidates: checkCandidates(r, census) };
  });
  return {
    tool: RUN_RECORD_TOOL,
    toolVersion: learn.toolVersion,
    repo: learn.repo,
    generatedAt: learn.generatedAt,
    kind: "learn-checks",
    schemaVersion: LEARN_CHECKS_SCHEMA_VERSION,
    name: learn.name,
    repos,
  };
}

function zeroCounts(): ClassCounts {
  return { detector: 0, "one-off": 0, other: 0, unreplayable: 0 };
}

const countCells = (c: ClassCounts) => [String(c.detector), String(c["one-off"]), String(c.other), String(c.unreplayable)];

/** One repository's part of the report, from its `##` heading on. Later steps append their sections per candidate. */
export function renderChecksRepoMarkdown(r: LearnChecksRepo, o: { serverUrl: string; candidateDetails?: (c: CheckCandidate) => string[] }): string[] {
  const out: string[] = [`## ${untrustedCell(r.repo)}`, ""];
  const c = r.census;
  out.push("### Saved scripts (A-6)", "");
  out.push(
    `${c.runs} run(s), ${c.runsWithScripts} with saved scripts${c.dropped > 0 ? `; ${c.dropped} script(s) were left out by the file's cap` : ""}. ` +
      "A detector searches directories with literal patterns and nothing else; a one-off reads or searches named files or builds its arguments at run time.",
    "",
  );
  out.push(...markdownTable(["Scripts", "Detector", "One-off", "Other", "Not replayable"], [["All", ...countCells(c.total)], ["Produced a published finding", ...countCells(c.producedFindings)]]));
  if (r.candidates.length === 0) {
    out.push("No check candidate (L-5): no cluster of fixed findings is mostly mechanizable over 3 PRs.", "");
    return out;
  }
  out.push("### Check candidates (L-5)", "");
  out.push(
    ...markdownTable(
      ["Cluster", "Category", "Rule", "Where", "PRs", "Findings", "Mechanizable", "Detector scripts", "One-off", "Other", "Not replayable"],
      r.candidates.map((k) => [
        untrustedCell(k.id),
        k.category,
        k.rule === undefined ? "–" : untrustedCell(k.rule),
        untrustedCell(k.pattern),
        String(k.prs.length),
        String(k.findings),
        `${Math.round(k.mechanizableShare * 100)}%`,
        ...countCells(k.byClass),
      ]),
    ),
  );
  for (const k of r.candidates) {
    out.push(`#### ${untrustedCell(k.id)}`, "");
    if (k.scripts.length === 0) out.push("No saved script produced these findings: the reviewer found them without codemode.", "");
    for (const s of k.scripts) out.push(`- ${threadLink(o.serverUrl, r.repo, s.prNumber)}, run ${untrustedCell(s.runId)}, ${untrustedCell(s.scriptId)}: ${s.class} (${untrustedCell(s.reason)})`);
    if (k.scripts.length > 0) out.push("");
    if (k.fixtures !== undefined) out.push(...fixturesMarkdown(k.fixtures, r.repo, o.serverUrl));
    if (k.holds !== undefined) out.push(...holdsMarkdown(k.holds));
    for (const ch of k.checks ?? []) {
      out.push(
        `Check ${untrustedCell(ch.id)}: **${ch.status}**${ch.detail === undefined ? "" : ` (${untrustedCell(ch.detail)})`}` +
          (ch.status === "ready" ? `; ${ch.defaultBranchHits} hit(s) on the default branch (probable false positives); ${ch.deletesLine ? "deletes the cited REVIEW.md line" : "deletes no REVIEW.md line"}.` : "."),
        "",
      );
    }
    out.push(...(o.candidateDetails?.(k) ?? []));
  }
  return out;
}

function holdsMarkdown(holds: readonly ScriptHold[]): string[] {
  if (holds.length === 0) return ["No detector script to replay.", ""];
  const out = ["Detector scripts replayed on the fixtures, without a model (R-6):", ""];
  for (const h of holds) {
    const flag = h.cases.filter((c) => c.mustFlag).length;
    const not = h.cases.filter((c) => c.mustNotFlag !== undefined);
    out.push(
      `- ${h.scripts.map((s) => `${untrustedCell(s.runId)} ${untrustedCell(s.scriptId)}`).join(", ")}: **${h.holds ? "holds" : "does not hold"}**; ` +
        `flags ${flag} of ${h.cases.length} must-flag case(s), passes ${not.filter((c) => c.mustNotFlag).length} of ${not.length} must-not-flag case(s) (${untrustedCell(h.reason)})`,
    );
  }
  out.push("");
  return out;
}

function fixturesMarkdown(fixtures: readonly CheckFixture[], repo: string, serverUrl: string): string[] {
  const usable = fixtures.filter((f) => f.missing === undefined);
  const out = [`Fixtures from history (L-5 step 2): ${usable.length} must-flag case(s) with a must-not-flag case of ${fixtures.length}.`, ""];
  for (const f of fixtures) {
    const where = `${untrustedCell(f.path)}:${f.startLine}`;
    out.push(
      `- ${threadLink(serverUrl, repo, f.prNumber)}: ${where} at ${untrustedCell(f.flagged.sha.slice(0, 12))}` +
        (f.fixed === undefined ? "" : `, fixed at ${untrustedCell(f.fixed.sha.slice(0, 12))}${f.fixed.exists === false ? " (file removed)" : ""}`) +
        (f.missing === undefined ? "" : `; ${untrustedCell(f.missing)}`),
    );
  }
  out.push("");
  return out;
}

export function renderLearnChecksMarkdown(r: LearnChecks, o: { serverUrl?: string } = {}): string {
  const serverUrl = o.serverUrl ?? "https://github.com";
  const out: string[] = [
    `# review-bot checks: ${untrustedCell(`ai-review/${r.name}`)}`,
    "",
    `Data as of ${r.generatedAt}. Promotion to deterministic checks (L-5, R-6): which saved scripts could become a check, and for each check candidate the scripts behind it. ` +
      "A promoted check runs in the repository's CI, never in the bot.",
    "",
  ];
  if (r.repos.length === 0) out.push("No repositories in the store for this reviewer.", "");
  for (const repo of r.repos) out.push(...renderChecksRepoMarkdown(repo, { serverUrl }));
  return `${out.join("\n").trimEnd()}\n`;
}
