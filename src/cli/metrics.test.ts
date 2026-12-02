/** `review-bot metrics` (R-7 step 1): OpenMetrics from the store alone; OTLP push to a fake receiver. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prMetricsRecord, prOutcomesRecord, runRecordWith } from "../core/test-fixtures.ts";
import { DirectoryStore } from "../store/index.ts";
import { main } from "./main.ts";
import { parseOtlpHeaders, runMetricsCommand } from "./metrics.ts";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

async function withStore(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "metrics-cli-"));
  try {
    const store = new DirectoryStore(root, "main");
    await store.putRunRecord(runRecordWith({ pr: 4, runId: "40", at: "2026-11-17T10:00:00Z" }));
    await store.putPrMetrics(prMetricsRecord({ prNumber: 4, rounds: 2, timings: { endedAt: "2026-11-18T10:00:00Z", totalMs: 7_200_000, authorTurnaroundMs: [], backToAuthor: 0 } }));
    await store.putOutcomes(prOutcomesRecord({ prNumber: 4, published: 1, fixed: 1 }));
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("stdout by default; a file with --out, written only when it changed; the same store gives the same bytes", async () => {
  await withStore(async (root) => {
    const a = io();
    assert.equal(await runMetricsCommand(["--store", root], a.io), 0, a.err.join(""));
    const text = a.out.join("");
    assert.match(text, /^review_bot_runs_total\{repo="o\/r",reviewer="main",result="quiet"\} 1$/m);
    assert.match(text, /^review_bot_prs_closed_total\{repo="o\/r",reviewer="main",state="merged",model="unknown",method="unknown"\} 1$/m);
    assert.ok(text.endsWith("# EOF\n"));
    const file = join(root, "out", "metrics.prom");
    const b = io();
    assert.equal(await runMetricsCommand(["--store", root, "--out", file], b.io), 0);
    assert.equal(await readFile(file, "utf8"), text);
    assert.match(b.err.join(""), /written/);
    const before = (await stat(file)).mtimeMs;
    const c = io();
    assert.equal(await runMetricsCommand(["--store", root, "--out", file], c.io), 0);
    assert.match(c.err.join(""), /unchanged/);
    assert.equal((await stat(file)).mtimeMs, before);
  });
});

test("--otlp pushes OTLP JSON with the headers from OTEL_EXPORTER_OTLP_HEADERS; a failure exits 1 and names no secret", async () => {
  await withStore(async (root) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const env = { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20s3cret,X-Scope-OrgID=team" };
    const a = io();
    const code = await runMetricsCommand(["--store", root, "--out", join(root, "m.prom"), "--otlp", "https://otlp.example/v1/metrics", "--namespace", "o", "--instance", "o/reports"], a.io, {
      env,
      fetch: fake,
      now: () => new Date("2026-12-01T00:00:00Z"),
    });
    assert.equal(code, 0, a.err.join(""));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://otlp.example/v1/metrics");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer s3cret");
    assert.equal(headers["content-type"], "application/json");
    const body = JSON.parse(String(calls[0]!.init.body));
    assert.equal(body.resourceMetrics[0].scopeMetrics[0].metrics[0].name, "review_bot.runs");
    assert.ok(!a.err.join("").includes("s3cret"));

    const failing = (async () => new Response("no", { status: 503 })) as typeof fetch;
    const b = io();
    assert.equal(await runMetricsCommand(["--store", root, "--out", join(root, "m.prom"), "--otlp", "https://otlp.example/v1/metrics"], b.io, { env, fetch: failing }), 1);
    assert.match(b.err.join(""), /HTTP 503/);
    assert.ok(!b.err.join("").includes("s3cret"));
    const partial = (async () => new Response(JSON.stringify({ partialSuccess: { rejectedDataPoints: "3" } }), { status: 200 })) as typeof fetch;
    const c = io();
    assert.equal(await runMetricsCommand(["--store", root, "--out", join(root, "m.prom"), "--otlp", "https://otlp.example/v1/metrics"], c.io, { fetch: partial }), 1);
    assert.match(c.err.join(""), /rejected 3 data point/);
  });
});

test("usage errors: no store, bad names, plain http to another host, credentials in the URL", async () => {
  for (const [args, message] of [
    [[], /--store is required/],
    [["--store", "x", "--name", "../x"], /invalid --name/],
    [["--store", "x", "--repo", "nope"], /owner\/name/],
    [["--store", "x", "--otlp", "http://collector:4318/v1/metrics"], /must be https/],
    [["--store", "x", "--otlp", "https://u:p@collector/v1/metrics"], /not in the OTLP endpoint/],
    [["--store", "x", "--namespace", "o"], /give --otlp/],
  ] as const) {
    const a = io();
    assert.equal(await runMetricsCommand([...args], a.io), 2, String(args));
    assert.match(a.err.join(""), message);
  }
  const ok = io();
  assert.equal(await main(["metrics", "--help-not-a-flag"], ok.io), 2);
});

test("OTEL_EXPORTER_OTLP_HEADERS parsing", () => {
  assert.deepEqual(parseOtlpHeaders("a=1, b = x%3Dy ,bad,=z,c d=1"), { a: "1", b: "x=y" });
  assert.deepEqual(parseOtlpHeaders(undefined), {});
});
