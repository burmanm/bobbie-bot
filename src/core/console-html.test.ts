/**
 * The console's pages (R-8 step 2): every number of the report on its
 * repository's page, each PR's timeline, and nothing live: escaped text,
 * relative links between the console's own pages only, no script.
 */
import assert from "node:assert/strict";
import { posix } from "node:path";
import { test } from "node:test";
import { buildConsole } from "./console.ts";
import { CONSOLE_CSP, esc, numberLeaves, prPath, renderConsolePages, repoPath } from "./console-html.ts";
import { consoleFixture, HOSTILE_PATH, HOSTILE_REASON, HOSTILE_TITLE } from "./console-testing.ts";

const data = () => buildConsole(consoleFixture());
const pages = () => renderConsolePages(data());

test("the pages: an index, one per repository, one per PR", () => {
  assert.deepEqual([...pages().keys()].sort(), [
    "index.html",
    "repos/acme/widget/index.html",
    "repos/acme/widget/pr-7.html",
    "repos/acme/widget/pr-8.html",
    "repos/acme/widget/pr-9.html",
    "repos/other/tool/index.html",
    "repos/other/tool/pr-1.html",
  ]);
  assert.throws(() => repoPath("acme/.."), /not owner\/name/);
  assert.throws(() => repoPath("../x/y"), /not owner\/name/);
  assert.throws(() => prPath("acme/widget", 0), /invalid PR number/);
});

test("every number of the Loop A report is on its repository's page, as its JSON has it", () => {
  const c = data();
  const p = renderConsolePages(c);
  for (const r of c.report.repos) {
    const html = p.get(repoPath(r.repo))!;
    const leaves = numberLeaves(r);
    assert.ok(leaves.length > 100, `${r.repo}: ${leaves.length} numbers`);
    for (const [path, v] of leaves) assert.ok(html.includes(`data-field="${esc(path)}">${esc(String(v))}</td>`), `${r.repo} ${path} = ${v}`);
  }
  // The tables people read, too.
  const widget = p.get(repoPath("acme/widget"))!;
  for (const h of ["Weekly", "Outcomes", "Timings of merged PRs, p50 / p90", "By served models", "By method-skill hash", "Missed findings", "Auto-merge rules, shadow (R-10)", "Pull requests"]) {
    assert.ok(widget.includes(`<h2>${esc(h)}</h2>`), h);
  }
});

test("each PR's page has its timeline, runs, findings, verdicts and every number of its metrics record", () => {
  const c = data();
  const pr7 = renderConsolePages(c).get(prPath("acme/widget", 7))!;
  const items = [...pr7.matchAll(/<li><code>([^<]+)<\/code> /g)].map((m) => m[1]);
  assert.deepEqual(items, c.repos[0]!.prs[0]!.timeline.map((e) => e.at));
  assert.match(pr7, /Merged, later reverted/);
  assert.match(pr7, /eligible: <code>docs<\/code> \(shadow\); 1 guard\(s\) checked/);
  for (const [path, v] of numberLeaves(c.repos[0]!.prs[0]!.metrics)) assert.ok(pr7.includes(`data-field="${esc(path)}">${esc(String(v))}</td>`), path);
  const pr8 = renderConsolePages(c).get(prPath("acme/widget", 8))!;
  assert.match(pr8, /not eligible: <code>changes pkg\/&quot;&gt;&lt;svg onload=alert\(3\)&gt;\.go/);
});

test("nothing is live (H-51): hostile text is escaped, every tag and attribute is ours, links stay inside the console, the CSP forbids the rest", () => {
  const p = pages();
  const allowedTags = new Set(["!doctype", "html", "head", "meta", "title", "style", "body", "nav", "a", "h1", "h2", "p", "span", "table", "thead", "tbody", "tr", "th", "td", "code", "ol", "li", "details", "summary"]);
  const allowedAttrs = new Set(["lang", "charset", "http-equiv", "content", "name", "href", "class", "data-field"]);
  let sawHostile = 0;
  for (const [path, html] of p) {
    for (const raw of [HOSTILE_TITLE, HOSTILE_REASON, HOSTILE_PATH]) {
      assert.ok(!html.includes(raw), `${path}: raw ${raw}`);
      if (html.includes(esc(raw))) sawHostile++;
    }
    assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${esc(CONSOLE_CSP)}">`), path);
    const body = html.replace(/<style>[\s\S]*?<\/style>/, "");
    for (const m of body.matchAll(/<\/?([!a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g)) {
      assert.ok(allowedTags.has(m[1]!.toLowerCase()), `${path}: tag ${m[1]}`);
      for (const a of m[2]!.replace(/"[^"]*"/g, '""').matchAll(/\s([a-zA-Z-]+)=/g)) assert.ok(allowedAttrs.has(a[1]!.toLowerCase()), `${path}: attribute ${a[1]}`);
    }
    for (const m of html.matchAll(/href="([^"]*)"/g)) {
      const href = m[1]!;
      assert.match(href, /^(\.\.\/)*[A-Za-z0-9._/-]+\.html$/, `${path}: ${href}`);
      const target = posix.normalize(posix.join(posix.dirname(path), href));
      assert.ok(p.has(target), `${path}: link ${href} to a page that does not exist (${target})`);
    }
    assert.doesNotMatch(html, /https?:\/\/(?!evil)/, `${path}: a link to another host`);
  }
  assert.ok(sawHostile >= 3, "the hostile strings are shown, escaped");
});

test("the same data gives the same pages", () => {
  assert.deepEqual([...pages()], [...pages()]);
});
