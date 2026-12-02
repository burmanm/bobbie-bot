import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API, FakeHarvestGitHub, fakeFetch, findingRoot, reviewRecord, writeZip } from "../learn/testing.ts";
import { DirectoryStore } from "../store/index.ts";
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
  for (const args of [
    [],
    ["--store", "s", "--repo", "x"],
    ["--store", "s", "--repo", "o/r", "--repo", "o/../x"],
    ["--store", "s", "--name", "../x"],
    ["--store", "s", "--workflow", "../wf.yml"],
    ["--store", "s", "--since", "yesterday"],
    ["--store", "s", "--pr", "0"],
    ["--store", "s", "--repo", "o/a", "--repo", "o/b", "--pr", "1"],
    ["--store", "s", "--human-label", " x"],
    ["--store", "s", "--human-label", "x".repeat(51)],
    ["--store", "s", "--bogus"],
  ]) {
    const c = io();
    assert.equal(await runHarvestCommand(args, c.io, { env, fetch: gh.fetch }), 2, args.join(" "));
  }
  // Outside Actions there is no default repository; an empty token is refused.
  for (const e of [{ GH_TOKEN: "ghs_test", GITHUB_API_URL: API }, { ...env, GH_TOKEN: " ", GITHUB_TOKEN: "" }]) {
    const c = io();
    assert.equal(await runHarvestCommand(["--store", "s"], c.io, { env: e, fetch: gh.fetch }), 2);
  }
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
    const report = JSON.parse(c.out.join("")) as { repos: Array<{ repo: string; prs: Array<{ number: number; published: number }> }> };
    assert.deepEqual(report.repos.map((r) => r.repo), ["o/r"]);
    assert.deepEqual(report.repos[0]!.prs, [{ number: 3, state: "open", published: 1, changed: true }]);
    assert.match(c.err.join(""), /1 of 1 artifact\(s\), 1 new record\(s\)/);
    assert.ok(!c.err.join("").includes("ghs_test"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--metrics-out writes the O-5 series after the store write, with this run's harvest-health gauges (R-7 step 1)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harvest-cli-"));
  try {
    const gh = new FakeHarvestGitHub();
    const fp = "e".repeat(64);
    gh.runs.set(1, { id: 1, path: ".github/workflows/review-bot.yml", event: "pull_request_target" });
    gh.artifacts.push({ id: 5, name: "review-bot-record-main-pr3-1-1", createdAt: "2026-11-20T10:00:00Z", runId: 1, zip: writeZip([{ name: "run-1/08-record.json", data: JSON.stringify(reviewRecord({ pr: 3, runId: "1", commentId: 31, fingerprint: fp })) }]) });
    gh.pulls.set(3, { state: "open", author: "a" });
    gh.threads.set(3, [{ comments: [findingRoot(31, "1", fp)] }]);
    const c = io();
    const out = join(root, "metrics", "main.prom");
    const code = await runHarvestCommand(["--store", root, "--metrics-out", out], c.io, {
      env: { GITHUB_TOKEN: "ghs_test", GITHUB_API_URL: API, GITHUB_REPOSITORY: "o/r" },
      fetch: gh.fetch,
      now: () => new Date("2026-12-01T00:00:00Z"),
    });
    assert.equal(code, 0, c.err.join(""));
    JSON.parse(c.out.join(""));
    const text = await readFile(out, "utf8");
    assert.match(text, /^review_bot_runs_total\{repo="o\/r",reviewer="main",result="published"\} 1$/m);
    assert.match(text, /^review_bot_prs_open\{repo="o\/r",reviewer="main"\} 1$/m);
    assert.match(text, new RegExp(`^review_bot_harvest_last_success_timestamp_seconds\\{repo="o/r",reviewer="main"\\} ${Date.parse("2026-12-01T00:00:00Z") / 1000}$`, "m"));
    assert.match(text, /^review_bot_harvest_errors\{repo="o\/r",reviewer="main"\} 0$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("several repositories with a user's token: each lands in its own part of the store; one that fails does not stop the others", async () => {
  const root = await mkdtemp(join(tmpdir(), "harvest-cli-"));
  try {
    const fp = "f".repeat(64);
    const fakes = ["o/r", "other/s"].map((repo, i) => {
      const gh = new FakeHarvestGitHub(repo);
      const run = 10 + i;
      gh.runs.set(run, { id: run, path: ".github/workflows/review-bot.yml", event: "pull_request_target" });
      gh.artifacts.push({
        id: 50 + i,
        name: `review-bot-record-main-pr4-${run}-1`,
        createdAt: "2026-11-20T10:00:00Z",
        runId: run,
        zip: writeZip([{ name: `run-${run}/08-record.json`, data: JSON.stringify(reviewRecord({ pr: 4, runId: String(run), commentId: 40 + i, fingerprint: fp, repo })) }]),
      });
      gh.pulls.set(4, { state: "closed", author: "a" });
      gh.threads.set(4, [{ comments: [findingRoot(40 + i, String(run), fp)] }]);
      return gh;
    });
    const fetch = fakeFetch(fakes);
    const seen: string[] = [];
    const tracked: typeof fetch = async (url, init) => {
      seen.push(init.method ?? "GET");
      return fetch(url, init);
    };
    const c = io();
    // gho_ is what `gh auth token` gives: accepted, because harvest only reads (C-5).
    const code = await runHarvestCommand(["--store", root, "--repo", "o/r", "--repo", "o/gone", "--repo", "other/s"], c.io, {
      env: { GH_TOKEN: "gho_usertoken", GITHUB_API_URL: API },
      fetch: tracked,
    });
    assert.equal(code, 1, c.err.join(""));
    const report = JSON.parse(c.out.join("")) as { repos: Array<{ repo: string; errors: string[]; records?: { stored: number } }> };
    assert.deepEqual(report.repos.map((r) => [r.repo, r.errors.length, r.records?.stored]), [["o/r", 0, 1], ["o/gone", 1, undefined], ["other/s", 0, 1]]);
    assert.match(c.err.join(""), /harvest o\/gone: failed: .*404/);
    assert.ok(!c.err.join("").includes("gho_usertoken"));
    assert.ok(seen.every((m) => m === "GET" || m === "POST"), "only reads (POST is the GraphQL query)");
    const store = new DirectoryStore(root, "main");
    for (const repo of ["o/r", "other/s"]) {
      assert.equal((await store.listRunRecords(repo)).length, 1, repo);
      assert.equal((await store.getOutcomes(repo, 4))?.findings.length, 1, repo);
    }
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
