/**
 * The default store (A-7): one JSON file per record in a directory, which the
 * harvest workflow commits to the organization's reports repository.
 *
 *   <root>/<owner>/<repo>/<name>/runs/pr-<N>/<runId>-<hash>.json
 *   <root>/<owner>/<repo>/<name>/runs/pr-<N>/<runId>-<hash>.scripts.json
 *   <root>/<owner>/<repo>/<name>/outcomes/pr-<N>.json
 *   <root>/<owner>/<repo>/<name>/metrics/pr-<N>.json
 *   <root>/<owner>/<repo>/<name>/harvest.json
 *   <root>/<owner>/<repo>/<name>/learn/proposals/<id>.json   (R-5, L-4)
 *   <root>/<owner>/<repo>/<name>/learn/checks/<id>.json      (R-6, L-5)
 *
 * `<name>` is the reviewer's, as in its check run `ai-review/<name>`.
 *
 * `<hash>` is the first 12 hex digits of the record's SHA-256, so storing a
 * record again is a no-op and two attempts of one workflow run, which share
 * a run id, keep both records. Files are plain, pretty-printed JSON for any
 * notebook or dashboard to read (O-2).
 *
 * Every name that becomes a path is checked: the repository, PR number and
 * run id come from run records, which carry PR-influenced data.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { CheckProposal, LearnProposal, PrMetrics, PrOutcomes, RunRecord, SavedScripts, type SavedScripts as SavedScriptsT } from "../core/index.ts";
import { HarvestState, type PutResult, type Store, StoreError } from "./types.ts";

/** A reviewer name, as action/run.sh accepts it. */
export const BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RUN_FILE_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})-([0-9a-f]{12})\.json$/;
const PR_DIR_RE = /^pr-([1-9][0-9]{0,9})$/;
const PR_FILE_RE = /^pr-([1-9][0-9]{0,9})\.json$/;
const PROPOSAL_ID_RE = /^[0-9a-f]{12}$/;
const PROPOSAL_FILE_RE = /^([0-9a-f]{12})\.json$/;

export function repoPath(repo: string): string[] {
  const [owner, name, ...rest] = repo.split("/");
  if (rest.length > 0 || owner === undefined || name === undefined || !OWNER_RE.test(owner) || !NAME_RE.test(name) || /^\.+$/.test(name)) {
    throw new StoreError(`invalid repository name: ${JSON.stringify(repo)}`);
  }
  return [owner, name];
}

function prDir(n: number): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new StoreError(`invalid PR number: ${n}`);
  return `pr-${n}`;
}

/** Stable text of a stored document. */
export function storedJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function errorsOf(schema: TSchema, value: unknown): string {
  return [...Value.Errors(schema, value)]
    .slice(0, 3)
    .map((e) => `${e.instancePath || "/"}: ${e.message}`)
    .join("; ");
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new StoreError(`${path}: ${(e as Error).message}`);
  }
}

async function listDir(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).sort();
  } catch (e) {
    // A file where a directory was expected (a README at the store's root) lists nothing.
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw e;
  }
}

/** Write through a temporary file, so a reader or a crash never sees half a file. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, text, { flag: "wx" });
  await rename(tmp, path);
}

export class DirectoryStore implements Store {
  readonly kind = "directory";
  readonly root: string;
  readonly name: string;

  /** `name`: the reviewer's, `main` for `ai-review/main`. */
  constructor(root: string, name: string) {
    if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) throw new StoreError(`invalid reviewer name: ${JSON.stringify(name)}`);
    this.root = root;
    this.name = name;
  }

  private repoDir(repo: string): string {
    return join(this.root, ...repoPath(repo), this.name);
  }

  async putRunRecord(record: RunRecord, scripts?: SavedScriptsT): Promise<PutResult> {
    if (!Value.Check(RunRecord, record)) throw new StoreError(`not a valid run record: ${errorsOf(RunRecord, record)}`);
    if (scripts !== undefined && !Value.Check(SavedScripts, scripts)) throw new StoreError(`not valid saved scripts: ${errorsOf(SavedScripts, scripts)}`);
    if (!RUN_ID_RE.test(record.run.runId)) throw new StoreError(`invalid run id: ${JSON.stringify(record.run.runId)}`);
    const text = storedJson(record);
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
    const dir = join(this.repoDir(record.repo), "runs", prDir(record.run.prNumber));
    const base = `${record.run.runId}-${hash}`;
    const path = join(dir, `${base}.json`);
    await mkdir(dir, { recursive: true });
    let changed = false;
    if ((await readJson(path)) === undefined) {
      await writeAtomic(path, text);
      changed = true;
    }
    if (scripts !== undefined) {
      const sPath = join(dir, `${base}.scripts.json`);
      const sText = storedJson(scripts);
      const existing = await readFile(sPath, "utf8").catch(() => undefined);
      if (existing !== sText) {
        await writeAtomic(sPath, sText);
        changed = true;
      }
    }
    return { path, changed };
  }

  async listRunRecords(repo: string, prNumber?: number): Promise<RunRecord[]> {
    return (await this.readRuns(repo, prNumber, false)).map((r) => r.record);
  }

  async listRunsWithScripts(repo: string, prNumber?: number): Promise<Array<{ record: RunRecord; scripts?: SavedScriptsT }>> {
    return this.readRuns(repo, prNumber, true);
  }

  private async readRuns(repo: string, prNumber: number | undefined, withScripts: boolean): Promise<Array<{ record: RunRecord; scripts?: SavedScriptsT }>> {
    const runs = join(this.repoDir(repo), "runs");
    const dirs = prNumber === undefined ? (await listDir(runs)).filter((d) => PR_DIR_RE.test(d)) : [prDir(prNumber)];
    const out: Array<{ record: RunRecord; scripts?: SavedScriptsT }> = [];
    for (const d of dirs) {
      for (const f of await listDir(join(runs, d))) {
        if (!RUN_FILE_RE.test(f)) continue;
        const path = join(runs, d, f);
        const value = await readJson(path);
        if (!Value.Check(RunRecord, value)) throw new StoreError(`${path}: not a valid run record: ${errorsOf(RunRecord, value)}`);
        const entry: { record: RunRecord; scripts?: SavedScriptsT } = { record: value };
        if (withScripts) {
          const sPath = path.replace(/\.json$/, ".scripts.json");
          const scripts = await readJson(sPath);
          if (scripts !== undefined) {
            if (!Value.Check(SavedScripts, scripts)) throw new StoreError(`${sPath}: not valid saved scripts: ${errorsOf(SavedScripts, scripts)}`);
            entry.scripts = scripts;
          }
        }
        out.push(entry);
      }
    }
    const k = (r: RunRecord) => [r.run.startedAt, r.run.runId] as const;
    return out.sort((a, b) => {
      const [x, y] = [k(a.record), k(b.record)];
      return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0;
    });
  }

  private outcomesPath(repo: string, prNumber: number): string {
    return join(this.repoDir(repo), "outcomes", `${prDir(prNumber)}.json`);
  }

  async putOutcomes(outcomes: PrOutcomes): Promise<PutResult> {
    if (!Value.Check(PrOutcomes, outcomes)) throw new StoreError(`not valid outcomes: ${errorsOf(PrOutcomes, outcomes)}`);
    const path = this.outcomesPath(outcomes.repo, outcomes.prNumber);
    const existing = await this.getOutcomes(outcomes.repo, outcomes.prNumber);
    if (existing !== undefined && storedJson({ ...existing, generatedAt: "" }) === storedJson({ ...outcomes, generatedAt: "" })) return { path, changed: false };
    await mkdir(join(path, ".."), { recursive: true });
    await writeAtomic(path, storedJson(outcomes));
    return { path, changed: true };
  }

  async getOutcomes(repo: string, prNumber: number): Promise<PrOutcomes | undefined> {
    const path = this.outcomesPath(repo, prNumber);
    const value = await readJson(path);
    if (value === undefined) return undefined;
    if (!Value.Check(PrOutcomes, value)) throw new StoreError(`${path}: not valid outcomes: ${errorsOf(PrOutcomes, value)}`);
    return value;
  }

  async listOutcomePrs(repo: string): Promise<number[]> {
    const files = await listDir(join(this.repoDir(repo), "outcomes"));
    return files
      .map((f) => PR_FILE_RE.exec(f)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }

  private metricsPath(repo: string, prNumber: number): string {
    return join(this.repoDir(repo), "metrics", `${prDir(prNumber)}.json`);
  }

  async putPrMetrics(metrics: PrMetrics): Promise<PutResult> {
    if (!Value.Check(PrMetrics, metrics)) throw new StoreError(`not valid PR metrics: ${errorsOf(PrMetrics, metrics)}`);
    const path = this.metricsPath(metrics.repo, metrics.prNumber);
    const existing = await this.getPrMetrics(metrics.repo, metrics.prNumber);
    if (existing !== undefined && storedJson({ ...existing, generatedAt: "" }) === storedJson({ ...metrics, generatedAt: "" })) return { path, changed: false };
    await mkdir(join(path, ".."), { recursive: true });
    await writeAtomic(path, storedJson(metrics));
    return { path, changed: true };
  }

  async getPrMetrics(repo: string, prNumber: number): Promise<PrMetrics | undefined> {
    const path = this.metricsPath(repo, prNumber);
    const value = await readJson(path);
    if (value === undefined) return undefined;
    if (!Value.Check(PrMetrics, value)) throw new StoreError(`${path}: not valid PR metrics: ${errorsOf(PrMetrics, value)}`);
    return value;
  }

  async listPrMetricsPrs(repo: string): Promise<number[]> {
    const files = await listDir(join(this.repoDir(repo), "metrics"));
    return files
      .map((f) => PR_FILE_RE.exec(f)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }

  async listRepos(): Promise<string[]> {
    const out: string[] = [];
    for (const owner of await listDir(this.root)) {
      if (!OWNER_RE.test(owner)) continue;
      for (const name of await listDir(join(this.root, owner))) {
        if (!NAME_RE.test(name) || /^\.+$/.test(name)) continue;
        if ((await listDir(join(this.root, owner, name, this.name))).length > 0) out.push(`${owner}/${name}`);
      }
    }
    return out.sort();
  }

  async getHarvestState(repo: string): Promise<HarvestState | undefined> {
    const path = join(this.repoDir(repo), "harvest.json");
    const value = await readJson(path);
    if (value === undefined) return undefined;
    if (!Value.Check(HarvestState, value)) throw new StoreError(`${path}: not a valid harvest state: ${errorsOf(HarvestState, value)}`);
    return value;
  }

  async putHarvestState(repo: string, state: HarvestState): Promise<PutResult> {
    if (!Value.Check(HarvestState, state)) throw new StoreError(`not a valid harvest state: ${errorsOf(HarvestState, state)}`);
    const dir = this.repoDir(repo);
    const path = join(dir, "harvest.json");
    const text = storedJson(state);
    if ((await readFile(path, "utf8").catch(() => undefined)) === text) return { path, changed: false };
    await mkdir(dir, { recursive: true });
    await writeAtomic(path, text);
    return { path, changed: true };
  }

  private proposalPath(repo: string, id: string): string {
    if (!PROPOSAL_ID_RE.test(id)) throw new StoreError(`invalid proposal id: ${JSON.stringify(id)}`);
    return join(this.repoDir(repo), "learn", "proposals", `${id}.json`);
  }

  async putProposal(proposal: LearnProposal): Promise<PutResult> {
    if (!Value.Check(LearnProposal, proposal)) throw new StoreError(`not a valid proposal: ${errorsOf(LearnProposal, proposal)}`);
    const path = this.proposalPath(proposal.repo, proposal.id);
    const text = storedJson(proposal);
    if ((await readFile(path, "utf8").catch(() => undefined)) === text) return { path, changed: false };
    await mkdir(join(path, ".."), { recursive: true });
    await writeAtomic(path, text);
    return { path, changed: true };
  }

  async getProposal(repo: string, id: string): Promise<LearnProposal | undefined> {
    const path = this.proposalPath(repo, id);
    const value = await readJson(path);
    if (value === undefined) return undefined;
    if (!Value.Check(LearnProposal, value)) throw new StoreError(`${path}: not a valid proposal: ${errorsOf(LearnProposal, value)}`);
    return value;
  }

  async listProposals(repo: string): Promise<LearnProposal[]> {
    const out: LearnProposal[] = [];
    for (const f of await listDir(join(this.repoDir(repo), "learn", "proposals"))) {
      const id = PROPOSAL_FILE_RE.exec(f)?.[1];
      if (id === undefined) continue;
      const p = await this.getProposal(repo, id);
      if (p !== undefined) out.push(p);
    }
    return out;
  }

  async putCheckProposal(proposal: CheckProposal): Promise<PutResult> {
    if (!Value.Check(CheckProposal, proposal)) throw new StoreError(`not a valid check proposal: ${errorsOf(CheckProposal, proposal)}`);
    if (!PROPOSAL_ID_RE.test(proposal.id)) throw new StoreError(`invalid check id: ${JSON.stringify(proposal.id)}`);
    const path = join(this.repoDir(proposal.repo), "learn", "checks", `${proposal.id}.json`);
    const existing = await readFile(path, "utf8").catch(() => undefined);
    // Unchanged content writes nothing, whatever the data time says.
    if (existing !== undefined && storedJson({ ...(JSON.parse(existing) as object), generatedAt: "" }) === storedJson({ ...proposal, generatedAt: "" })) return { path, changed: false };
    await mkdir(join(path, ".."), { recursive: true });
    await writeAtomic(path, storedJson(proposal));
    return { path, changed: true };
  }

  async listCheckProposals(repo: string): Promise<CheckProposal[]> {
    const out: CheckProposal[] = [];
    const dir = join(this.repoDir(repo), "learn", "checks");
    for (const f of await listDir(dir)) {
      if (!PROPOSAL_FILE_RE.test(f)) continue;
      const value = await readJson(join(dir, f));
      if (!Value.Check(CheckProposal, value)) throw new StoreError(`${join(dir, f)}: not a valid check proposal: ${errorsOf(CheckProposal, value)}`);
      out.push(value);
    }
    return out;
  }
}
