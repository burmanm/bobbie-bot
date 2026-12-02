/**
 * A small reviewed repository with history, for R-6's tests: three PRs, each
 * with a head where the bot flagged `<x>.items[<k>] = <v>` (a write to a
 * map that may be nil) and a later head where it was fixed, plus a default
 * branch head with one unflagged instance elsewhere. And a store whose
 * records, scripts and outcomes make that a check candidate. Not imported
 * by production code.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SavedScript } from "../core/index.ts";
import { finding, findingOutcome, prOutcomesWith, runRecordWith } from "../core/test-fixtures.ts";
import type { DirectoryStore } from "../store/index.ts";

export const DETECTOR_SOURCE = `return await tools.grep({ pattern: "\\\\.items\\\\[[a-z]+\\\\] =", path: "pkg", glob: "*.go" });`;
export const FLAGGED_LINE = 5;
export const REVIEW_MD = "# Review guidance\n\n## Focus on\n\n1. Writes to a map that may be nil.\n2. Context deadlines on every call.\n\n## Don't flag\n\n- Style.\n";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
}

function commit(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    git(repo, "add", path);
  }
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

const flagged = (pkg: string) => `package ${pkg}\n\ntype S struct{ items map[string]int }\n\nfunc (s *S) Put(key string, v int) { s.items[key] = v }\n`;
const fixed = (pkg: string) =>
  `package ${pkg}\n\ntype S struct{ items map[string]int }\n\nfunc (s *S) Put(key string, v int) {\n\tif s.items == nil {\n\t\ts.items = map[string]int{}\n\t}\n\ts.items[key] = v\n}\n`;

export interface CheckRepo {
  repoDir: string;
  /** Per PR 1..3: the flagged head and the fixed head. */
  heads: Array<{ pr: number; path: string; flagged: string; fixed: string }>;
  /** The default branch head after all three. */
  main: string;
}

/**
 * The repository. A fixed version writes through a helper, so the detector
 * finds nothing there; with `fixedStillMatches` the "fix" only adds a
 * comment and the flagged line is still in the file.
 */
export function makeCheckRepo(dir: string, o: { fixedStillMatches?: boolean; dirOf?: (pkg: string) => string } = {}): CheckRepo {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  commit(repo, { "README.md": "# widget\n", "REVIEW.md": REVIEW_MD }, "init");
  const heads: CheckRepo["heads"] = [];
  for (const [n, pkg] of [[1, "a"], [2, "b"], [3, "c"]] as const) {
    const path = `pkg/${o.dirOf?.(pkg) ?? pkg}/${pkg}.go`;
    const f = commit(repo, { [path]: flagged(pkg) }, `PR ${n}: add Put`);
    const x = commit(repo, { [path]: o.fixedStillMatches ? `// reviewed\n${flagged(pkg)}` : fixed(pkg).replace("\ts.items[key] = v", "\ts.store(key, v)") }, `PR ${n}: fix Put`);
    heads.push({ pr: n, path, flagged: f, fixed: x });
  }
  const main = commit(repo, { "pkg/d/d.go": "package d\n\nfunc f(m *M) { m.items[k] = 1 }\n", "internal/e.go": "package e\n\nfunc g(m *M) { m.items[k] = 1 }\n" }, "more");
  return { repoDir: repo, heads, main };
}

export function detectorScript(id = "script-1", source = DETECTOR_SOURCE): SavedScript {
  return { id, step: "reviewer", toolCallId: "c1", source, sourceTruncated: false, sourceRedacted: false, outcome: "ok", nestedCalls: [{ tool: "grep", isError: false }], nestedTruncated: false };
}

/** Records (flagging run and fixing run per PR), the detector's scripts and the fixed outcomes. */
export async function fillCheckStore(store: DirectoryStore, r: CheckRepo, o: { source?: string; repo?: string } = {}): Promise<void> {
  const repo = o.repo ?? "o/r";
  for (const h of r.heads) {
    const fp = String(h.pr).repeat(64);
    const script = detectorScript("script-1", o.source);
    const rec = runRecordWith({
      repo,
      pr: h.pr,
      runId: `run-${h.pr}-1`,
      at: `2026-11-0${h.pr}T00:00:00Z`,
      headSha: h.flagged,
      findings: [finding({ status: "published", fingerprint: fp, scriptId: "script-1", locations: [{ path: h.path, startLine: FLAGGED_LINE, endLine: FLAGGED_LINE }], mechanizable: { possible: true } })],
    });
    await store.putRunRecord(rec, { schemaVersion: 1, scripts: [script], droppedScripts: 0 });
    await store.putRunRecord(runRecordWith({ repo, pr: h.pr, runId: `run-${h.pr}-2`, at: `2026-11-0${h.pr}T12:00:00Z`, headSha: h.fixed }));
    await store.putOutcomes(
      prOutcomesWith(
        h.pr,
        [findingOutcome({ runId: `run-${h.pr}-1`, fingerprint: fp, outcome: "fixed", signal: "bot-verified-fixed", actorRole: "bot", mechanizable: true, anchor: { path: h.path, startLine: FLAGGED_LINE, endLine: FLAGGED_LINE }, ruleRefs: ["REVIEW.md: Focus on 1"] })],
        repo,
      ),
    );
  }
}
