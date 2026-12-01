import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API, FakeHarvestGitHub, findingRoot, reviewRecord, writeZip } from "../learn/testing.ts";
import { runHarvestCommand } from "./harvest.ts";
import { main } from "./main.ts";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

test("usage errors exit 2 before any request", async () => {
  const gh = new FakeHarvestGitHub();
  const env = { GH_TOKEN: "ghs_test", GITHUB_API_URL: API, GITHUB_REPOSITORY: "o/r" };
  for (const args of [[], ["--store", "s", "--repo", "x"], ["--store", "s", "--name", "../x"], ["--store", "s", "--workflow", "../wf.yml"], ["--store", "s", "--since", "yesterday"], ["--store", "s", "--pr", "0"], ["--store", "s", "--bogus"]]) {
    const c = io();
    assert.equal(await runHarvestCommand(args, c.io, { env, fetch: gh.fetch }), 2, args.join(" "));
  }
  // A personal access token is refused (C-5).
  const c = io();
  assert.equal(await runHarvestCommand(["--store", "s"], c.io, { env: { ...env, GH_TOKEN: "ghp_x" }, fetch: gh.fetch }), 2);
  assert.equal(gh.seen.length, 0);
});

test("harvest through the CLI prints the report and exits 0", async () => {
  const root = await mkdtemp(join(tmpdir(), "harvest-cli-"));
  try {
    const gh = new FakeHarvestGitHub();
    const fp = "e".repeat(64);
    gh.runs.set(1, { id: 1, path: ".github/workflows/review-bot.yml", event: "pull_request_target" });
    gh.artifacts.push({ id: 5, name: "review-bot-record-main-pr3-1-1", createdAt: "2026-11-20T10:00:00Z", runId: 1, zip: writeZip([{ name: "run-1/08-record.json", data: JSON.stringify(reviewRecord({ pr: 3, runId: "1", commentId: 31, fingerprint: fp })) }]) });
    gh.pulls.set(3, { state: "open", author: "a" });
    gh.threads.set(3, [{ comments: [findingRoot(31, "1", fp)] }]);
    const c = io();
    const code = await runHarvestCommand(["--store", root], c.io, { env: { GITHUB_TOKEN: "ghs_test", GITHUB_API_URL: API, GITHUB_REPOSITORY: "o/r" }, fetch: gh.fetch });
    assert.equal(code, 0, c.err.join(""));
    const report = JSON.parse(c.out.join("")) as { prs: Array<{ number: number; published: number }> };
    assert.deepEqual(report.prs, [{ number: 3, state: "open", published: 1, changed: true }]);
    assert.match(c.err.join(""), /1 of 1 artifact\(s\), 1 new record\(s\)/);
    assert.ok(!c.err.join("").includes("ghs_test"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("main dispatches harvest and lists it in the usage", async () => {
  const c = io();
  assert.equal(await main(["harvest", "--bogus"], c.io), 2);
  assert.match(c.err.join(""), /review-bot harvest --store/);
  const h = io();
  await main(["--help"], h.io);
  assert.match(h.out.join(""), /review-bot harvest --store/);
});
