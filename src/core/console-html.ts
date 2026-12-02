/**
 * The review console's static pages (R-8 step 2): an index of
 * organizations and repositories, a page per repository with every table
 * of the Loop A report (R-3) and the auto-merge shadow table (R-10), and a
 * page per PR with its numbers, runs, findings, verdicts and timeline.
 * Pure: page path → HTML.
 *
 * Inert by construction (H-51, S-7): every string is HTML-escaped, the only
 * links are relative links between the console's own pages, built from the
 * checked repository name and PR number, there is no script, and each page's
 * Content-Security-Policy allows nothing but inline style. No link leads to
 * GitHub or any other host, so a hostile string cannot become one.
 *
 * Every number of the report is on its repository's page twice: in the
 * tables people read, formatted, and in "All numbers", raw, one row per
 * JSON path (`data-field`), so none is lost to formatting.
 */
import type { ConsoleData, ConsolePr, ConsoleRepo } from "./console.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import { type Aggregate, formatMs, formatUsd, type RepoReport, type Stat } from "./report.ts";

const REPO_RE = /^([A-Za-z0-9-]+)\/((?!\.\.?$)[A-Za-z0-9._-]+)$/;
const DASH = "–";

/** HTML-escape text and attribute values (H-51). */
export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** The page of a repository, relative to the site root. Refuses a name that is not owner/name. */
export function repoPath(repo: string): string {
  const m = REPO_RE.exec(repo);
  if (m === null) throw new Error(`not owner/name: ${JSON.stringify(repo)}`);
  return `repos/${m[1]}/${m[2]}/index.html`;
}

export function prPath(repo: string, n: number): string {
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid PR number: ${n}`);
  return repoPath(repo).replace(/index\.html$/, `pr-${n}.html`);
}

export const CONSOLE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const STYLE = `body{font:14px/1.45 system-ui,sans-serif;margin:1.5em auto;max-width:78em;padding:0 1em;color:#222}
table{border-collapse:collapse;margin:.5em 0 1.5em}th,td{border:1px solid #ccc;padding:.2em .5em;text-align:left;vertical-align:top}
th{background:#f3f3f3}td.n{text-align:right;font-variant-numeric:tabular-nums}code{background:#f5f5f5;padding:0 .2em;word-break:break-all}
nav{margin-bottom:1em}h1{font-size:1.5em}h2{font-size:1.2em;margin-top:1.5em}ol.timeline li{margin:.2em 0}.muted{color:#666}`;

function page(title: string, depth: number, body: string[]): string {
  const up = "../".repeat(depth);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${esc(CONSOLE_CSP)}">`,
    '<meta name="referrer" content="no-referrer">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(title)}</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    `<nav><a href="${up}index.html">review-bot console</a></nav>`,
    ...body,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

const code = (s: string) => `<code>${esc(s)}</code>`;
const num = (n: number | undefined) => (n === undefined ? DASH : String(Math.round(n * 1000) / 1000));
const pct = (n: number | undefined) => (n === undefined ? DASH : `${Math.round(n * 100)}%`);
const pair = (s: Stat, f: (n: number) => string) => (s.n === 0 ? DASH : `${f(s.p50!)} / ${f(s.p90!)}`);

function table(head: readonly string[], rows: ReadonlyArray<readonly string[]>, numeric: ReadonlySet<number> = new Set()): string {
  if (rows.length === 0) return '<p class="muted">None.</p>';
  const th = head.map((h) => `<th>${esc(h)}</th>`).join("");
  const tr = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric.has(i) ? ' class="n"' : ""}>${c}</td>`).join("")}</tr>`).join("\n");
  return `<table>\n<thead><tr>${th}</tr></thead>\n<tbody>\n${tr}\n</tbody>\n</table>`;
}

/** Every number (and the few booleans) in `v`, as JSON path → value, in key order. */
export function numberLeaves(v: unknown, path = ""): Array<[string, number | boolean]> {
  if (typeof v === "number" || typeof v === "boolean") return [[path, v]];
  if (Array.isArray(v)) return v.flatMap((x, i) => numberLeaves(x, `${path}.${i}`));
  if (v !== null && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => numberLeaves(x, path === "" ? k : `${path}.${k}`));
  return [];
}

function allNumbers(label: string, v: unknown): string {
  const rows = numberLeaves(v).map(([p, x]) => `<tr><th><code>${esc(p)}</code></th><td class="n" data-field="${esc(p)}">${esc(String(x))}</td></tr>`);
  return [`<details><summary>${esc(label)}</summary>`, "<table>", ...rows, "</table>", "</details>"].join("\n");
}

// ---- the report's tables (as the Markdown report has them) ---------------------------

function weekly(a: Aggregate): string[] {
  const lower = a.cost.prsIncomplete > 0;
  return [
    String(a.prs.merged),
    String(a.prs.closed),
    pair(a.roundsToPass, num),
    formatUsd(a.cost.perPr, lower),
    formatUsd(a.cost.perImportant, lower),
    num(a.findings.perRound),
    pct(a.nothingToFix.share),
    num(a.missed.perPr),
  ].map(esc);
}
function outcomes(a: Aggregate): string[] {
  const o = a.outcomes;
  const s = a.shares;
  return [`${o.fixed} (${pct(s.fixed)})`, `${o.wrong} (${pct(s.wrong)})`, `${o.intentional} (${pct(s.intentional)})`, `${o.notWorthIt} (${pct(s.notWorthIt)})`, `${o.unlabelled} (${pct(s.unlabelled)})`, String(o.open), `${a.important.fixed} of ${a.important.published}`].map(esc);
}
function timings(a: Aggregate): string[] {
  const t = a.timingsMs;
  return [t.timeToFirstBotReview, t.botPhase, t.timeToHumanRequest, t.authorTurnaround, t.humanReview, t.timeToFirstHumanReview, t.total].map((s) => esc(pair(s, formatMs))).concat(esc(String(a.backToAuthor)));
}
function group(a: Aggregate): string[] {
  return [String(a.prs.merged + a.prs.closed), pair(a.roundsToPass, num), formatUsd(a.cost.perPr, a.cost.prsIncomplete > 0), pct(a.shares.fixed), pct(a.nothingToFix.share), num(a.missed.perPr)].map(esc);
}

function reportSection(r: RepoReport): string[] {
  const out: string[] = [];
  out.push(`<p>Open now: ${r.open.prs} PR(s), ${r.open.findingsPublished} published finding(s), ${r.open.threadsOpen} thread(s) open.${r.undated > 0 ? ` ${r.undated} ended PR(s) without an end time are left out.` : ""}</p>`);
  const rows = (f: (a: Aggregate) => string[]) => [...r.weeks.map((w) => [esc(w.week), ...f(w.all)]), ["All", ...f(r.all)]];
  const n8 = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
  out.push("<h2>Weekly</h2>", table(["Week", "Merged", "Closed", "Rounds to pass p50 / p90", "Cost per PR", "Cost per Important", "Findings per round", "Nothing to fix", "Missed per PR"], rows(weekly), n8));
  out.push("<h2>Outcomes</h2>", table(["Week", "Fixed", "Wrong", "Intentional", "Not worth it", "Unlabelled", "Open", "Important fixed"], rows(outcomes), n8));
  out.push("<h2>Timings of merged PRs, p50 / p90</h2>", table(["Week", "First bot review", "Bot phase", "To human request", "Author turnaround", "Human review", "To first human review", "Total", "Back to author"], rows(timings), n8));
  const groupHead = ["PRs", "Rounds to pass p50 / p90", "Cost per PR", "Fixed share", "Nothing to fix", "Missed per PR"];
  out.push("<h2>By served models</h2>", table(["Week", "Models", ...groupHead], r.weeks.flatMap((w) => w.byModel.map((g) => [esc(w.week), code(g.key), ...group(g.aggregate)]))));
  out.push("<h2>By method-skill hash</h2>", table(["Week", "Method", ...groupHead], r.weeks.flatMap((w) => w.byMethod.map((g) => [esc(w.week), code(g.key), ...group(g.aggregate)]))));
  const missed = r.weeks.flatMap((w) => w.missed.map((m) => [esc(w.week), `<a href="pr-${m.prNumber}.html">PR ${m.prNumber}</a>`, code(m.path), esc(lines(m.startLine, m.endLine)), m.droppedNearby ? "yes" : "no"]));
  out.push("<h2>Missed findings</h2>", '<p class="muted">Human threads that led to a change where the bot published no finding nearby.</p>', table(["Week", "PR", "Path", "Lines", "Bot had dropped a finding there"], missed));
  if (r.autoMerge !== undefined) {
    out.push(
      "<h2>Auto-merge rules, shadow (R-10)</h2>",
      `<p class="muted">${r.autoMerge.prsWithVerdict} PR(s) with a verdict. For each rule, the ended PRs it would have merged and what followed; clean is no change request, no person's thread and no revert. Nothing was merged by these verdicts.</p>`,
      table(
        ["Rule", "Mode", "Would have merged", "Clean", "Changes requested", "People's threads", "Pushed after", "Reverted", "Open", "Not clean"],
        r.autoMerge.rules.map((x) => [
          code(`${x.level}:${x.rule}`),
          code(x.mode),
          ...[x.wouldHaveMerged, x.clean, x.changesRequested, x.peopleThreads, x.pushedAfter, x.reverted, x.open].map(String),
          x.notClean.length === 0 ? DASH : x.notClean.map((n) => `<a href="pr-${n}.html">PR ${n}</a>`).join(", "),
        ]),
        new Set([2, 3, 4, 5, 6, 7, 8]),
      ),
    );
  }
  return out;
}

function lines(start: number | undefined, end: number | undefined): string {
  if (start === undefined) return "whole file";
  return end === undefined || end === start ? `line ${start}` : `lines ${start}–${end}`;
}

// ---- pages ---------------------------------------------------------------------------

function verdictCell(p: ConsolePr): string {
  const last = [...p.runs].reverse().find((r) => r.autoMerge !== undefined)?.autoMerge;
  if (last === undefined) return DASH;
  return last.eligible ? `eligible: ${code(last.rule ?? "?")} (${esc(last.mode ?? "shadow")})` : "not eligible";
}

function repoPage(c: ConsoleData, repo: ConsoleRepo): string {
  const report = c.report.repos.find((r) => r.repo === repo.repo);
  const body: string[] = [`<h1>${esc(repo.repo)}</h1>`, `<p class="muted">Data as of ${esc(c.generatedAt)}, rebuilt from the store alone (reviewer ${code(`ai-review/${c.name}`)}).</p>`];
  if (report !== undefined) body.push(...reportSection(report));
  body.push(
    "<h2>Pull requests</h2>",
    table(
      ["PR", "State", "Runs", "Rounds", "Cost", "Important published", "Fixed", "Missed", "Auto-merge"],
      repo.prs.map((p) => {
        const m = p.metrics;
        return [
          `<a href="pr-${p.number}.html">PR ${p.number}</a>`,
          esc(p.state),
          String(p.runs.length),
          m === undefined ? DASH : String(m.rounds),
          m === undefined ? DASH : esc(formatUsd(m.cost.usd, !m.cost.complete)),
          m === undefined ? DASH : String(m.important.published),
          m === undefined ? DASH : String(m.important.fixed),
          m === undefined ? DASH : String(m.missed.count),
          verdictCell(p),
        ];
      }),
      new Set([2, 3, 4, 5, 6, 7]),
    ),
  );
  if (report !== undefined) body.push("<h2>All numbers</h2>", allNumbers("Every number of the report, as its JSON has it", report));
  return page(`${repo.repo}: review-bot console`, 3, body);
}

function metricsRows(m: PrMetrics): string[][] {
  const t = m.timings;
  const ms = (x: number | undefined) => (x === undefined ? DASH : formatMs(x));
  return [
    ["Runs", `${m.runs.total} (published ${m.runs.published}, skipped ${m.runs.skipped}, failed ${m.runs.failed}, quiet ${m.runs.quiet})`],
    ["Rounds", String(m.rounds)],
    ["Cost", formatUsd(m.cost.usd, !m.cost.complete)],
    ["Findings published", `${m.botComments.findings.important} important, ${m.botComments.findings.nit} nit, ${m.botComments.findings.preExisting} pre-existing; ${m.botComments.replies} replies`],
    ["Important fixed", `${m.important.fixed} of ${m.important.published}`],
    ["Rejected by people", `wrong ${m.rejectedByPeople.wrong}, intentional ${m.rejectedByPeople.intentional}, not worth it ${m.rejectedByPeople.notWorthIt}`],
    ["Unlabelled, open", `${m.unlabelled}, ${m.open}`],
    ["Human threads", `${m.humanThreads.total}, ${m.humanThreads.changed} led to a change`],
    ["Missed findings", `${m.missed.count} (${m.missed.droppedNearby} where the bot had dropped one)`],
    ["Time to first bot review", ms(t.timeToFirstBotReviewMs)],
    ["Bot phase", ms(t.botPhaseMs)],
    ["To human request", ms(t.timeToHumanRequestMs)],
    ["Author turnaround", t.authorTurnaroundMs.length === 0 ? DASH : t.authorTurnaroundMs.map(formatMs).join(", ")],
    ["Human review", ms(t.humanReviewMs)],
    ["To first human review", ms(t.timeToFirstHumanReviewMs)],
    ["Total", ms(t.totalMs)],
    ["Back to author", String(t.backToAuthor)],
  ].map(([k, v]) => [esc(k!), esc(v!)]);
}

function prPage(c: ConsoleData, repo: string, p: ConsolePr): string {
  const body: string[] = [
    `<p><a href="index.html">${esc(repo)}</a></p>`,
    `<h1>${esc(repo)} PR ${p.number}</h1>`,
    `<p>State: ${esc(p.state)}. <span class="muted">Data as of ${esc(c.generatedAt)}.</span></p>`,
  ];
  body.push("<h2>Timeline</h2>");
  body.push(
    p.timeline.length === 0
      ? '<p class="muted">Nothing recorded.</p>'
      : `<ol class="timeline">\n${p.timeline.map((e) => `<li><code>${esc(e.at)}</code> ${esc(e.text)}${e.detail === undefined ? "" : `: ${code(e.detail)}`}</li>`).join("\n")}\n</ol>`,
  );
  if (p.metrics !== undefined) {
    body.push("<h2>Numbers</h2>", table(["", ""], metricsRows(p.metrics)));
    const a = p.metrics.autoMerge;
    if (a !== undefined) {
      body.push(
        "<h2>Auto-merge (R-10, shadow)</h2>",
        `<p>${a.verdicts} verdict(s), ${a.eligible} eligible.${a.first === undefined ? "" : ` A rule would have merged it: ${code(`${a.first.level}:${a.first.rule}`)} (${esc(a.first.mode)}) at ${code(a.first.at)}.`}${a.followed === undefined ? "" : ` After it: ${a.followed.changesRequested} change request(s), ${a.followed.peopleThreads} thread(s) by people, ${a.followed.pushes} push(es)${a.followed.reverted ? ", reverted" : ""}; ${a.clean === true ? "clean" : "not clean"}.`}</p>`,
      );
    }
    if (p.metrics.missed.locations.length > 0) {
      body.push("<h2>Missed findings</h2>", table(["Path", "Lines", "Bot had dropped a finding there"], p.metrics.missed.locations.map((l) => [code(l.path), esc(lines(l.startLine, l.endLine)), l.droppedNearby ? "yes" : "no"])));
    }
  }
  body.push(
    "<h2>Runs</h2>",
    table(
      ["Run", "Started", "Head", "Round", "Scope", "Conclusion", "Important", "Nit", "Pre-existing", "Cost", "Models", "Auto-merge verdict"],
      p.runs.map((r) => [
        code(r.runId),
        code(r.startedAt),
        code(r.headSha.slice(0, 12)),
        String(r.round),
        esc(r.scope),
        esc(r.skipKind === undefined ? r.conclusion : `${r.conclusion} (${r.skipKind})`),
        String(r.published.important),
        String(r.published.nit),
        String(r.published.preExisting),
        esc(formatUsd(r.costUsd, !r.costComplete)),
        r.models.length === 0 ? DASH : r.models.map(code).join(" "),
        r.autoMerge === undefined
          ? DASH
          : r.autoMerge.eligible
            ? `eligible: ${code(r.autoMerge.rule ?? "?")} (${esc(r.autoMerge.mode ?? "shadow")}); ${r.autoMerge.guardsChecked} guard(s) checked`
            : `not eligible: ${r.autoMerge.blockers.map(code).join("; ") || DASH}${r.autoMerge.guardsMatched.length === 0 ? "" : `; guards ${r.autoMerge.guardsMatched.map(code).join(", ")}`}`,
      ]),
      new Set([3, 6, 7, 8]),
    ),
  );
  body.push(
    "<h2>Findings</h2>",
    table(
      ["Run", "Tag", "Category", "Where", "Title", "Status", "Outcome"],
      p.findings.map((f) => [
        code(f.runId),
        esc(f.tag),
        esc(f.category),
        `${code(f.path)} ${esc(lines(f.startLine, f.endLine))}`,
        code(f.title),
        `${esc(f.status)}${f.statusReason === undefined ? "" : `: ${code(f.statusReason)}`}`,
        f.outcome === undefined ? DASH : `${esc(f.outcome)}${f.actorRole === undefined ? "" : ` (${esc(f.actorRole)})`}${f.reason === undefined ? "" : `: ${code(f.reason)}`}`,
      ]),
    ),
  );
  if (p.metrics !== undefined) body.push("<h2>All numbers</h2>", allNumbers("Every number of the PR's metrics record", p.metrics));
  return page(`${repo} PR ${p.number}: review-bot console`, 3, body);
}

function indexPage(c: ConsoleData): string {
  const body: string[] = [
    "<h1>review-bot console</h1>",
    `<p class="muted">Reviewer ${code(`ai-review/${c.name}`)}. Data as of ${esc(c.generatedAt)}, rebuilt from the store alone; read-only.</p>`,
  ];
  if (c.orgs.length === 0) body.push('<p class="muted">No repositories in the store for this reviewer.</p>');
  for (const o of c.orgs) {
    body.push(
      `<h2>${esc(o.owner)}</h2>`,
      table(
        ["Repository", "PRs", "Open", "Merged", "Closed", "Cost", "Fixed share", "Missed per PR"],
        o.repos.map((name) => {
          const repo = c.repos.find((r) => r.repo === name)!;
          const r = c.report.repos.find((x) => x.repo === name);
          const a = r?.all;
          return [
            `<a href="${repoPath(name)}">${esc(name)}</a>`,
            String(repo.prs.length),
            String(r?.open.prs ?? 0),
            a === undefined ? DASH : String(a.prs.merged),
            a === undefined ? DASH : String(a.prs.closed),
            a === undefined ? DASH : esc(formatUsd(a.cost.usd, a.cost.prsIncomplete > 0)),
            a === undefined ? DASH : esc(pct(a.shares.fixed)),
            a === undefined ? DASH : esc(num(a.missed.perPr)),
          ];
        }),
        new Set([1, 2, 3, 4, 5, 6, 7]),
      ),
    );
  }
  return page("review-bot console", 0, body);
}

/** Every page of the console: path relative to the site root → HTML (R-8 step 2). */
export function renderConsolePages(c: ConsoleData): Map<string, string> {
  const pages = new Map<string, string>();
  pages.set("index.html", indexPage(c));
  for (const repo of c.repos) {
    pages.set(repoPath(repo.repo), repoPage(c, repo));
    for (const p of repo.prs) pages.set(prPath(repo.repo, p.number), prPage(c, repo.repo, p));
  }
  return pages;
}
