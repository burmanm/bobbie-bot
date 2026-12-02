/**
 * `review-bot metrics` (R-7 step 1, O-2 point 4, O-5, Q-26): the O-5 series
 * from the store alone, as an OpenMetrics text file (the first delivery),
 * and optionally pushed over OTLP/HTTP. Run by the harvest workflow after
 * its store write, or anywhere the store is checked out; never by the
 * review job (D-13). The text needs no clock and no network: the same store
 * gives the same bytes. Only the OTLP push takes the time (the sample time,
 * O-5) and reaches out.
 *
 * Exit codes: 0 exported, 1 the store could not be read or an export
 * failed, 2 usage error.
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { BOT_VERSION, buildMetricFamilies, type HarvestHealth, type MetricsRepoInput, metricsStartTime, renderOpenMetrics, seriesCount } from "../core/index.ts";
import { FileSink, type MetricsSink, OtlpHttpSink } from "../metrics/sink.ts";
import { BOT_NAME_RE, DirectoryStore } from "../store/index.ts";
import type { Io } from "./main.ts";

export const METRICS_USAGE = `  review-bot metrics --store <dir> [--repo o/r]... [--name main]
                  [--out <file.prom>] [--otlp <url>] [--namespace <org>]
                  [--instance <id>]
                  The O-5 Prometheus series from the store alone: an
                  OpenMetrics text file with --out (written only when it
                  changed), else stdout. --otlp also pushes them as OTLP/HTTP
                  JSON (https; headers from OTEL_EXPORTER_OTLP_HEADERS,
                  k=v,k=v). --namespace and --instance name the exporter
                  (service.namespace, service.instance.id; default
                  workstation). Never from the review job
`;

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/** OTEL_EXPORTER_OTLP_HEADERS: `k=v,k=v`, values URL-encoded (the OTel SDK format). */
export function parseOtlpHeaders(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (text ?? "").split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (!/^[A-Za-z0-9-]+$/.test(k)) continue;
    try {
      out[k] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      out[k] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

export interface MetricsDeps {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Harvest health from a harvest run in the same process (O-5); absent from the command line. */
  harvest?: readonly HarvestHealth[];
}

export async function runMetricsCommand(argv: string[], io: Io, deps: MetricsDeps = {}): Promise<number> {
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string", multiple: true },
        name: { type: "string" },
        out: { type: "string" },
        otlp: { type: "string" },
        namespace: { type: "string" },
        instance: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`metrics: ${(e as Error).message}\n\n${METRICS_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  for (const repo of a.repo ?? []) if (!REPO_RE.test(repo)) problems.push(`--repo must be owner/name: ${JSON.stringify(repo)}`);
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  for (const [flag, v] of [
    ["--namespace", a.namespace],
    ["--instance", a.instance],
  ] as const) {
    if (v !== undefined && !ID_RE.test(v)) problems.push(`invalid ${flag}: ${JSON.stringify(v)}`);
  }
  if (a.otlp === undefined && (a.namespace !== undefined || a.instance !== undefined)) problems.push("--namespace and --instance name the OTLP exporter; give --otlp");
  let otlp: OtlpHttpSink | undefined;
  if (a.otlp !== undefined) {
    try {
      otlp = new OtlpHttpSink({
        url: a.otlp,
        headers: parseOtlpHeaders((deps.env ?? process.env).OTEL_EXPORTER_OTLP_HEADERS),
        resource: { instance: a.instance ?? "workstation", ...(a.namespace === undefined ? {} : { namespace: a.namespace }) },
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      });
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  if (problems.length > 0) {
    io.stderr(`metrics: ${problems.join("; ")}\n\n${METRICS_USAGE}`);
    return 2;
  }

  const store = new DirectoryStore(a.store!, name);
  const repos: MetricsRepoInput[] = [];
  try {
    for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
      const prMetrics = [];
      for (const n of await store.listPrMetricsPrs(repo)) {
        const m = await store.getPrMetrics(repo, n);
        if (m !== undefined) prMetrics.push(m);
      }
      const outcomes = [];
      for (const n of await store.listOutcomePrs(repo)) {
        const o = await store.getOutcomes(repo, n);
        if (o !== undefined) outcomes.push(o);
      }
      repos.push({ repo, records: await store.listRunRecords(repo), prMetrics, outcomes });
    }
  } catch (e) {
    io.stderr(`metrics: ${(e as Error).message}\n`);
    return 1;
  }
  const input = { reviewer: name, version: BOT_VERSION, repos, ...(deps.harvest === undefined ? {} : { harvest: deps.harvest }) };
  const families = buildMetricFamilies(input);
  const sinks: MetricsSink[] = [];
  if (a.out !== undefined) sinks.push(new FileSink(resolve(a.out)));
  else io.stdout(renderOpenMetrics(families));
  if (otlp !== undefined) sinks.push(otlp);
  const ctx = { startTime: metricsStartTime(input) ?? new Date(0).toISOString(), now: deps.now ?? (() => new Date()), version: BOT_VERSION };
  let failed = false;
  for (const sink of sinks) {
    try {
      const r = await sink.export(families, ctx);
      io.stderr(`metrics ${sink.kind}: ${r.detail}\n`);
    } catch (e) {
      // The store stays the source of truth: the next export sends it all again (O-2).
      io.stderr(`metrics ${sink.kind}: ${(e as Error).message}\n`);
      failed = true;
    }
  }
  io.stderr(`metrics ai-review/${name}: ${repos.length} repositor${repos.length === 1 ? "y" : "ies"}, ${seriesCount(families)} series\n`);
  return failed ? 1 : 0;
}
