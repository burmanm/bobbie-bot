/** Builders for `learn` tests. Not imported by production code. */
import { crc32, deflateRawSync } from "node:zlib";
import { encodeMarker, gateRunRecord, type RunRecord } from "../core/index.ts";
import { finding } from "../core/test-fixtures.ts";
import type { FetchLike } from "../platform/github-client.ts";
import { CENTRAL, EOCD, LOCAL } from "./zip.ts";

/** Build a zip archive (deflated entries). For tests and fixtures. */
export function writeZip(entries: ReadonlyArray<{ name: string; data: Buffer | string; store?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = typeof e.data === "string" ? Buffer.from(e.data) : e.data;
    const body = e.store ? data : deflateRawSync(data);
    const name = Buffer.from(e.name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.store ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.store ? 0 : 8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}


export const API = "https://api.github.test";
export const BLOB = "https://blob.example.test";

export interface FakeArtifact {
  id: number;
  name: string;
  createdAt: string;
  runId: number;
  zip: Buffer;
  expired?: boolean;
}

export interface FakeRun {
  id: number;
  path: string;
  event: string;
}

export interface FakeThreadComment {
  id: number;
  login: string;
  type: "Bot" | "User";
  association?: string;
  body: string;
  createdAt: string;
}

export interface FakeThread {
  resolved?: boolean;
  outdated?: boolean;
  resolvedBy?: string;
  comments: FakeThreadComment[];
  up?: number;
  path?: string;
  originalLine?: number;
  originalStartLine?: number;
  subjectType?: "LINE" | "FILE";
}

/** A PR as the fake serves it; the timeline nodes are GraphQL `timelineItems` nodes, as GitHub sends them. */
export interface FakePull {
  state: "open" | "closed";
  author: string;
  merged?: boolean;
  isDraft?: boolean;
  createdAt?: string;
  mergedAt?: string;
  closedAt?: string;
  timeline?: Array<Record<string, unknown>>;
}

export interface Seen {
  method: string;
  url: string;
  auth: boolean;
}

/**
 * A fetch-level fake of the GitHub endpoints the harvest reads, for one
 * repository; `fakeFetch` serves several, routed by repository.
 */
export function fakeFetch(fakes: FakeHarvestGitHub[]): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    let target: FakeHarvestGitHub | undefined;
    if (u.origin === BLOB) {
      const id = Number(u.pathname.split("/").pop());
      target = fakes.find((f) => f.artifacts.some((a) => a.id === id));
    } else if (u.pathname === "/graphql") {
      const v = (JSON.parse(String(init.body)) as { variables: { owner: string; name: string } }).variables;
      target = fakes.find((f) => f.repo === `${v.owner}/${v.name}`);
    } else {
      target = fakes.find((f) => u.pathname.startsWith(`/repos/${f.repo}/`));
    }
    return target ? target.fetch(url, init) : new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  };
}

export class FakeHarvestGitHub {
  readonly repo: string;
  constructor(repo = "o/r") {
    this.repo = repo;
  }
  artifacts: FakeArtifact[] = [];
  runs = new Map<number, FakeRun>();
  pulls = new Map<number, FakePull>();
  /** Timeline nodes per GraphQL page (for paging tests). */
  timelinePageSize = 100;
  threads = new Map<number, FakeThread[]>();
  seen: Seen[] = [];
  /** Artifact ids whose download fails with a 500. */
  failing = new Set<number>();
  pageSize = 100;

  readonly fetch: FetchLike = async (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const method = init.method ?? "GET";
    this.seen.push({ method, url, auth: headers.Authorization !== undefined });
    const u = new URL(url);
    const json = (v: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json", ...extra } });
    if (u.origin === BLOB) {
      const id = Number(u.pathname.split("/").pop());
      const a = this.artifacts.find((x) => x.id === id);
      return a ? new Response(new Uint8Array(a.zip), { status: 200 }) : new Response("", { status: 404 });
    }
    if (u.origin !== API) return new Response("", { status: 404 });
    const p = u.pathname;
    let m: RegExpExecArray | null;
    if (p === `/repos/${this.repo}/actions/artifacts`) {
      const page = Number(u.searchParams.get("page") ?? "1");
      const all = [...this.artifacts].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const slice = all.slice((page - 1) * this.pageSize, page * this.pageSize);
      const more = page * this.pageSize < all.length;
      return json(
        { total_count: all.length, artifacts: slice.map((a) => ({ id: a.id, name: a.name, created_at: a.createdAt, expired: a.expired === true, workflow_run: { id: a.runId } })) },
        more ? { link: `<${API}/repos/${this.repo}/actions/artifacts?per_page=100&page=${page + 1}>; rel="next"` } : {},
      );
    }
    const r = `/repos/${this.repo}`;
    if (p.startsWith(`${r}/`) && (m = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(p.slice(r.length)))) {
      const id = Number(m[1]);
      if (this.failing.has(id)) return new Response("boom", { status: 500 });
      return new Response(null, { status: 302, headers: { location: `${BLOB}/art/${id}` } });
    }
    if (p.startsWith(`${r}/`) && (m = /^\/actions\/runs\/(\d+)$/.exec(p.slice(r.length)))) {
      const run = this.runs.get(Number(m[1]));
      return run ? json(run) : new Response("{}", { status: 404 });
    }
    if (p.startsWith(`${r}/`) && (m = /^\/pulls\/(\d+)$/.exec(p.slice(r.length)))) {
      const n = Number(m[1]);
      const pr = this.pulls.get(n);
      return pr ? json({ number: n, state: pr.state, user: { login: pr.author } }) : new Response("{}", { status: 404 });
    }
    if (p === "/graphql" && method === "POST") {
      const body = JSON.parse(String(init.body)) as { query: string; variables: { owner: string; name: string; number: number; after: string | null } };
      if (`${body.variables.owner}/${body.variables.name}` !== this.repo) return json({ data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "no such repository" }] });
      if (body.query.includes("timelineItems")) {
        const pr = this.pulls.get(body.variables.number);
        if (pr === undefined) return json({ data: { repository: { pullRequest: null } }, errors: [{ type: "NOT_FOUND", message: "no such PR" }] });
        const all = pr.timeline ?? [];
        const from = Number(body.variables.after ?? "0");
        const slice = all.slice(from, from + this.timelinePageSize);
        const more = from + this.timelinePageSize < all.length;
        return json({
          data: {
            repository: {
              pullRequest: {
                number: body.variables.number,
                state: pr.merged ? "MERGED" : pr.state === "open" ? "OPEN" : "CLOSED",
                isDraft: pr.isDraft === true,
                createdAt: pr.createdAt ?? "2026-11-20T09:00:00Z",
                mergedAt: pr.mergedAt ?? null,
                closedAt: pr.closedAt ?? null,
                author: { login: pr.author, __typename: "User" },
                timelineItems: { pageInfo: { hasNextPage: more, endCursor: more ? String(from + this.timelinePageSize) : null }, nodes: slice },
              },
            },
          },
        });
      }
      const ts = this.threads.get(body.variables.number) ?? [];
      return json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: ts.map((t) => ({
                  isResolved: t.resolved === true,
                  isOutdated: t.outdated === true,
                  path: t.path ?? null,
                  subjectType: t.subjectType ?? "LINE",
                  line: t.outdated ? null : (t.originalLine ?? null),
                  startLine: null,
                  originalLine: t.originalLine ?? null,
                  originalStartLine: t.originalStartLine ?? null,
                  resolvedBy: t.resolvedBy ? { login: t.resolvedBy, __typename: "User" } : null,
                  comments: {
                    nodes: t.comments.map((c, i) => ({
                      databaseId: c.id,
                      author: { login: c.login, __typename: c.type },
                      authorAssociation: c.association ?? "NONE",
                      body: c.body,
                      createdAt: c.createdAt,
                      reactionGroups: i === 0 && t.up ? [{ content: "THUMBS_UP", reactors: { totalCount: t.up } }] : [],
                    })),
                  },
                })),
              },
            },
          },
        },
      });
    }
    return new Response("{}", { status: 404 });
  };
}

export const BOT_LOGIN = "review-bot[bot]";

/** A review run record of PR `pr` that published one finding as comment `commentId`. */
export function reviewRecord(o: { pr: number; runId: string; commentId: number; fingerprint: string; at?: string; repo?: string }): RunRecord {
  const at = new Date(o.at ?? "2026-11-20T10:00:00Z");
  const r = gateRunRecord({
    repo: o.repo ?? "o/r",
    prNumber: o.pr,
    baseSha: "1".repeat(40),
    headSha: "2".repeat(40),
    runId: o.runId,
    trigger: "pull_request_target",
    startedAt: at,
    finishedAt: at,
    conclusion: "neutral",
    summary: "x",
    kind: "superseded",
    piVersion: "1.5.2",
    botVersion: "0.0.0",
    fingerprintVersion: 1,
  });
  r.findings = [finding({ fingerprint: o.fingerprint, status: "published" })];
  r.run.result = { checkConclusion: "success", summary: "reviewed", publishedCommentIds: ["900", String(o.commentId)] };
  return r;
}

export function findingRoot(id: number, runId: string, fingerprint: string, at = "2026-11-20T10:00:00Z"): FakeThreadComment {
  return {
    id,
    login: BOT_LOGIN,
    type: "Bot",
    body: `**Important**: x\n\n${encodeMarker({ kind: "finding", bot: "ai-review/main", run: runId, fingerprint, fingerprintVersion: 1 })}`,
    createdAt: at,
  };
}
