/**
 * `review-bot fetch-rules` (R-9, C-3, D-20): only the files the review
 * reads, for one repository, from the rules repository's default branch
 * head or a pinned commit, never a PR; bounded; `rules.json` names the
 * commit, and the review reads the copy as it is.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runCi } from "../cli/ci.ts";
import { loadRules } from "../pipeline/knowledge.ts";
import { Github } from "./github.ts";
import { fetchRules, RULES_MAX_FILE_BYTES } from "./rules.ts";
import { fakeGithub, type FakeRepo } from "./testing.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "review-bot-fetchrules-")));
after(() => rmSync(work, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(work, `d${n++}`);

const HEAD = "d".repeat(40);
const PINNED = "e".repeat(40);

type Entry = { path: string; mode: string; type: string; sha: string; size?: number };
const blob = (path: string, sha: string, size = 10): Entry => ({ path, mode: "100644", type: "blob", sha, size });

function rulesRepo(extra: Entry[] = []): FakeRepo {
  return {
    pulls: { 7: { number: 7, user: { login: "mallory" }, labels: [], head: "f".repeat(40), base: HEAD } },
    roles: {},
    defaultBranch: { name: "main", sha: HEAD },
    trees: {
      [HEAD]: [
        blob("README.md", "b0"),
        { path: "org", mode: "040000", type: "tree", sha: "t1" },
        blob("org/REVIEW.md", "b1"),
        blob("org/go-guidelines.md", "b2"),
        blob("org/guards.yaml", "b3"),
        blob("org/notes.md", "b9"),
        blob("org/sub/REVIEW.md", "b9"),
        blob("repos/widget/REVIEW.md", "b4"),
        blob("repos/widget/AGENTS.md", "b9"),
        blob("repos/other/REVIEW.md", "b9"),
        blob("repos/widget-two/REVIEW.md", "b9"),
        ...extra,
      ],
      [PINNED]: [blob("org/REVIEW.md", "b5")],
    },
    blobs: { b0: "readme", b1: "# Org\n", b2: "# Go\n", b3: "guards: []\n", b4: "# widget\n", b5: "# pinned\n", b9: "NOT FOR THIS REVIEW" },
  };
}
const gh = (r: FakeRepo) => {
  const f = fakeGithub(r);
  return { gh: new Github({ token: "t", repo: "example/rules", fetch: f.fetch }), calls: f.calls };
};

function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`])).sort();
}

describe("fetch-rules (R-9)", () => {
  test("the default branch head: only the two levels' allowed files, read-only, and rules.json naming the commit", async () => {
    const dest = fresh();
    const { gh: client, calls } = gh(rulesRepo());
    const got = await fetchRules(client, { forRepo: "example/widget", dest });
    assert.deepEqual(got.source, {
      kind: "review-bot-rules",
      repo: "example/rules",
      sha: HEAD,
      branch: "main",
      for: "example/widget",
      files: ["org/REVIEW.md", "org/go-guidelines.md", "org/guards.yaml", "repos/widget/REVIEW.md"],
    });
    assert.deepEqual(filesUnder(dest), ["org/REVIEW.md", "org/go-guidelines.md", "org/guards.yaml", "repos/widget/REVIEW.md", "rules.json"]);
    assert.equal(statSync(join(dest, "org", "REVIEW.md")).mode & 0o222, 0, "not writable");
    for (const f of filesUnder(dest)) assert.doesNotMatch(readFileSync(join(dest, f), "utf8"), /NOT FOR THIS REVIEW/, f);
    assert.ok(!calls.some((c) => /\/pulls|refs\/pull|\/merge/.test(c.path)), "no PR ref is ever read");
    // The review reads the copy as it is (step 1).
    const rules = loadRules({ dir: dest }, "example/widget");
    assert.equal(rules.sha, HEAD);
    assert.deepEqual(
      [...rules.reviews, ...rules.guidelines, ...rules.guards].map((f) => f.path),
      ["rules:org/REVIEW.md", "rules:repos/widget/REVIEW.md", "rules:org/go-guidelines.md", "rules:org/guards.yaml"],
    );
  });

  test("a pinned commit: the default branch is never consulted; no files for this repository still names the commit", async () => {
    const { gh: client, calls } = gh(rulesRepo());
    const got = await fetchRules(client, { forRepo: "example/nothing", ref: PINNED, dest: fresh() });
    assert.equal(got.source.sha, PINNED);
    assert.equal(got.source.branch, undefined);
    assert.deepEqual(got.source.files, ["org/REVIEW.md"]);
    assert.ok(!calls.some((c) => c.path === "" || c.path.startsWith("/commits/")));
  });

  test("a symlink or submodule under an allowed name, too many or too large files, a bad ref and a non-empty destination are refused", async () => {
    await assert.rejects(fetchRules(gh(rulesRepo([{ path: "repos/widget/guards.yaml", mode: "120000", type: "blob", sha: "b9" }])).gh, { forRepo: "example/widget", dest: fresh() }), /regular files.*guards\.yaml \(120000\)/);
    await assert.rejects(fetchRules(gh(rulesRepo([{ path: "org/x-guidelines.md", mode: "160000", type: "commit", sha: "c1" }])).gh, { forRepo: "example/widget", dest: fresh() }), /regular files/);
    const many = Array.from({ length: 60 }, (_, i) => blob(`org/g${i}-guidelines.md`, "b2"));
    await assert.rejects(fetchRules(gh(rulesRepo(many)).gh, { forRepo: "example/widget", dest: fresh() }), /more than 50 rules files/);
    await assert.rejects(fetchRules(gh(rulesRepo([blob("org/big-guidelines.md", "b2", RULES_MAX_FILE_BYTES + 1)])).gh, { forRepo: "example/widget", dest: fresh() }), /larger than/);
    await assert.rejects(fetchRules(gh(rulesRepo()).gh, { forRepo: "example/widget", ref: "main", dest: fresh() }), /pinned to a 40-hex/);
    await assert.rejects(fetchRules(gh(rulesRepo()).gh, { forRepo: "example/..", dest: fresh() }), /invalid repository name/);
    await assert.rejects(fetchRules(gh(rulesRepo()).gh, { forRepo: "widget", dest: fresh() }), /not owner\/name/);
    const full = fresh();
    mkdirSync(full);
    writeFileSync(join(full, "x"), "");
    await assert.rejects(fetchRules(gh(rulesRepo()).gh, { forRepo: "example/widget", dest: full }), /not empty/);
  });

  test("the CLI command", async () => {
    const dest = join(fresh(), "rules");
    const err: string[] = [];
    const io = { stdout: () => {}, stderr: (s: string) => void err.push(s) };
    const f = fakeGithub(rulesRepo());
    const env = { GH_TOKEN: "t", GITHUB_REPOSITORY: "example/widget" };
    assert.equal(await runCi("fetch-rules", ["--repo", "example/rules", "--for", "example/widget", "--dest", dest], io, { env, fetch: f.fetch }), 0, err.join(""));
    assert.match(err.join(""), new RegExp(`rules for example/widget from example/rules@${HEAD} \\(default branch main\\): 4 files`));
    assert.equal(await runCi("fetch-rules", ["--repo", "example/rules", "--dest", fresh()], io, { env }), 2, "--for is required");
    assert.equal(await runCi("fetch-rules", ["--repo", "example/rules", "--for", "example/widget", "--ref", "main", "--dest", fresh()], io, { env }), 2);
  });
});
