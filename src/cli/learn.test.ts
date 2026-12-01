/** `review-bot learn` (R-5): the cluster report from the store alone, deterministic, validated like report. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { LearnReport } from "../core/index.ts";
import { findingOutcome as outcome, prOutcomesWith as prWith } from "../core/test-fixtures.ts";
import { DirectoryStore } from "../store/index.ts";
import { runLearnCommand } from "./learn.ts";
import { main } from "./main.ts";

export function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

/** A store with one "wrong" cluster over PRs 1-3 in o/r, and a lone finding in other/s. */
export async function withLearnStore(body: (root: string, store: DirectoryStore) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "learn-cli-"));
  try {
    const store = new DirectoryStore(root, "main");
    for (const n of [1, 2, 3]) {
      await store.putOutcomes(prWith(n, [outcome({ commentId: String(500 + n), fingerprint: String(n).repeat(64), ruleRefs: ["REVIEW.md: Focus on 1"], runId: `run-${n}` })]));
    }
    await store.putOutcomes(prWith(9, [outcome({ commentId: "900", fingerprint: "9".repeat(64) })], "other/s"));
    await body(root, store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("usage errors exit 2 before the store is read", async () => {
  for (const args of [
    [],
    ["nope"],
    ["report"],
    ["report", "--store", ""],
    ["report", "--store", "s", "--repo", "x"],
    ["report", "--store", "s", "--name", "../x"],
    ["report", "--store", "s", "--since", "yesterday"],
    ["report", "--store", "s", "--min-prs", "0"],
    ["report", "--store", "s", "--min-prs", "two"],
    ["report", "--store", "s", "--format", "html"],
    ["report", "--store", "s", "--server-url", "http://github.com"],
    ["report", "--store", "s", "positional"],
    ["report", "--store", "s", "--review-md", "REVIEW.md"],
    ["report", "--store", "s", "--repo", "o/r", "--review-md", "x/y=REVIEW.md"],
    ["report", "--store", "s", "--repo", "o/r", "--review-md", "a", "--review-md", "o/r=b"],
    ["report", "--store", "s", "--prune-days", "0"],
  ]) {
    const c = io();
    assert.equal(await runLearnCommand(args, c.io, { env: {} }), 2, args.join(" "));
    assert.match(c.err.join(""), /review-bot learn report --store/);
    assert.deepEqual(c.out, []);
  }
});

test("Markdown and JSON from the store; the same store gives the same bytes", async () => {
  await withLearnStore(async (root) => {
    const md1 = io();
    assert.equal(await main(["learn", "report", "--store", root], md1.io), 0);
    const md2 = io();
    assert.equal(await runLearnCommand(["report", "--store", root], md2.io, { env: {} }), 0);
    assert.equal(md1.out.join(""), md2.out.join(""));
    assert.match(md1.out.join(""), /### Proposed actions/);
    assert.match(md1.out.join(""), /github\.com\/o\/r\/pull\/1#discussion_r501/);
    assert.match(md1.err.join(""), /2 repositories, 1 cluster\(s\) at the threshold/);

    const json = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r", "--format", "json", "--min-prs", "4"], json.io, { env: { GITHUB_SERVER_URL: "https://ghe.example" } }), 0);
    const r = JSON.parse(json.out.join("")) as LearnReport;
    assert.ok(Value.Check(LearnReport, r));
    assert.equal(r.repo, "o/r");
    assert.equal(r.minPrs, 4);
    assert.equal(r.repos[0]!.clusters[0]!.meetsThreshold, false);

    const enterprise = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r"], enterprise.io, { env: { GITHUB_SERVER_URL: "https://ghe.example" } }), 0);
    assert.match(enterprise.out.join(""), /https:\/\/ghe\.example\/o\/r\/pull\/1/);
  });
});

test("a store that cannot be read exits 1", async () => {
  await withLearnStore(async (root) => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(root, "o", "r", "main", "outcomes"), { recursive: true });
    await writeFile(join(root, "o", "r", "main", "outcomes", "pr-7.json"), "{not json");
    const c = io();
    assert.equal(await runLearnCommand(["report", "--store", root], c.io, { env: {} }), 1);
    assert.match(c.err.join(""), /pr-7\.json/);
  });
});

test("--review-md adds L-6's per-line data from the repository's run records; unreadable files exit 1", async () => {
  await withLearnStore(async (root, store) => {
    const { writeFile } = await import("node:fs/promises");
    const { runRecordWith, finding } = await import("../core/test-fixtures.ts");
    await store.putRunRecord(runRecordWith({ pr: 1, runId: "run-1", at: "2026-11-01T00:00:00Z", findings: [finding({ status: "published", ruleRefs: ["REVIEW.md: Focus on 1"] })] }));
    const md = join(root, "REVIEW.md");
    await writeFile(md, "## Focus on\n\n1. Nil maps.\n2. Context deadlines.\n");
    const c = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r", "--review-md", md, "--format", "json", "--prune-days", "30"], c.io, { env: {} }), 0, c.err.join(""));
    const r = JSON.parse(c.out.join("")) as LearnReport;
    const rules = r.repos[0]!.rules!;
    assert.equal(rules.lines.find((l) => l.label === "Focus on 1")!.citations, 3);
    assert.equal(rules.window.days, 30);
    assert.equal(rules.spotCheck.length, 1);

    const named = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--review-md", `o/r=${md}`], named.io, { env: {} }), 0);
    assert.match(named.out.join(""), /REVIEW\.md` lines \(L-6\)/);
    assert.doesNotMatch(named.out.join("").split("## `other/s`")[1] ?? "", /REVIEW\.md` lines/);

    const missing = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r", "--review-md", join(root, "nope.md")], missing.io, { env: {} }), 1);
    const unknown = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--review-md", `x/y=${md}`], unknown.io, { env: {} }), 1);
    assert.match(unknown.err.join(""), /x\/y, which has no data/);
  });
});
