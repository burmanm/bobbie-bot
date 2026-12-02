/**
 * `MetricsSink` (O-2 point 4, R-7 step 1): where the O-5 series go after
 * the store write. Called by the harvest side only, never by the review job
 * (D-13). The store stays the source of truth: a failed export is retried
 * on the next one, and the series are rebuilt from the store each time.
 *
 * - `FileSink`: the OpenMetrics text file (Q-26's first delivery). No
 *   credential, no egress; written only when its content changed, so a
 *   reports repository gets no empty commits.
 * - `OtlpHttpSink`: OTLP/HTTP JSON to a receiver, for example Prometheus'
 *   `/api/v1/otlp/v1/metrics` with `--web.enable-otlp-receiver`. The
 *   endpoint and headers come from the caller (the harvest workflow's
 *   secrets); nothing is logged of them.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type MetricFamily, type OtlpResource, renderOpenMetrics, renderOtlpJson } from "../core/index.ts";

export interface ExportContext {
  /** The earliest stored record's time (O-5): every cumulative point starts there. */
  startTime: string;
  /** The export's own time: the sample time (O-5). */
  now: () => Date;
  version: string;
}

export interface MetricsSink {
  readonly kind: string;
  export(families: readonly MetricFamily[], ctx: ExportContext): Promise<{ changed: boolean; detail: string }>;
}

export class FileSink implements MetricsSink {
  readonly kind = "openmetrics-file";
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async export(families: readonly MetricFamily[]): Promise<{ changed: boolean; detail: string }> {
    const text = renderOpenMetrics(families);
    if (existsSync(this.path) && readFileSync(this.path, "utf8") === text) return { changed: false, detail: `${this.path} unchanged` };
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = join(dirname(this.path), `.${process.pid}.metrics.tmp`);
    writeFileSync(tmp, text);
    renameSync(tmp, this.path);
    return { changed: true, detail: `${this.path} written, ${Buffer.byteLength(text)} bytes` };
  }
}

export class OtlpError extends Error {
  override name = "OtlpError";
}

export class OtlpHttpSink implements MetricsSink {
  readonly kind = "otlp-http";
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly resource: OtlpResource;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  constructor(o: { url: string; headers?: Record<string, string>; resource: OtlpResource; fetch?: typeof fetch; timeoutMs?: number }) {
    let u: URL;
    try {
      u = new URL(o.url);
    } catch {
      throw new OtlpError("the OTLP endpoint is not a URL");
    }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) {
      throw new OtlpError("the OTLP endpoint must be https (http only for localhost)");
    }
    if (u.username !== "" || u.password !== "") throw new OtlpError("put credentials in a header, not in the OTLP endpoint");
    this.url = u.toString();
    this.headers = { ...o.headers };
    this.resource = o.resource;
    this.fetchFn = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 30_000;
  }
  async export(families: readonly MetricFamily[], ctx: ExportContext): Promise<{ changed: boolean; detail: string }> {
    const body = renderOtlpJson(families, { resource: this.resource, startTime: ctx.startTime, time: ctx.now().toISOString(), version: ctx.version });
    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: "POST",
        headers: { ...this.headers, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new OtlpError(`OTLP export failed: ${e instanceof Error ? e.name : "error"}`);
    }
    if (!res.ok) throw new OtlpError(`OTLP export failed: HTTP ${res.status}`);
    // A partial success names how many points the receiver rejected.
    const text = await res.text().catch(() => "");
    let rejected = 0;
    try {
      const j = JSON.parse(text) as { partialSuccess?: { rejectedDataPoints?: string | number } };
      rejected = Number(j.partialSuccess?.rejectedDataPoints ?? 0) || 0;
    } catch {
      // An empty or non-JSON body is a full success.
    }
    if (rejected > 0) throw new OtlpError(`OTLP export: the receiver rejected ${rejected} data point(s)`);
    return { changed: true, detail: `pushed to the OTLP endpoint, HTTP ${res.status}` };
  }
}
