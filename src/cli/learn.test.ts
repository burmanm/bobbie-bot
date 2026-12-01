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
