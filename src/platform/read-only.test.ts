/** A read-only `GitHubClient` (the harvest, C-5): a user's token is accepted, and nothing but reads is sent. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { type FetchLike, GitHubClient, gitHubClientFromEnv, isReadOnlyGraphQL, ReadOnlyError } from "./github-client.ts";

const API = "https://api.github.test";

function recording(): { fetch: FetchLike; sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    fetch: async (url, init) => {
      sent.push(`${init.method} ${url}`);
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    },
  };
}

test("user tokens: refused by the default client, accepted by a read-only one", () => {
  for (const token of ["ghp_x", "github_pat_x", "gho_x", "ghu_x"]) {
    assert.throws(() => new GitHubClient({ token, apiUrl: API }), /C-5/, token);
    assert.equal(new GitHubClient({ token, apiUrl: API, readOnly: true }).readOnly, true);
  }
  assert.throws(() => new GitHubClient({ token: " ", apiUrl: API, readOnly: true }), /empty/);
  assert.throws(() => gitHubClientFromEnv({ GITHUB_API_URL: API }, { readOnly: true }), /gh auth token/);
  assert.equal(gitHubClientFromEnv({ GH_TOKEN: "gho_x", GITHUB_API_URL: API }, { readOnly: true }).readOnly, true);
});

test("a read-only client sends GETs and GraphQL queries, and refuses writes before sending anything", async () => {
  const r = recording();
  const c = new GitHubClient({ token: "gho_x", apiUrl: API, fetch: r.fetch, readOnly: true });
  await c.get("repos/o/r");
  await c.graphql("query($n:Int!){ repository(owner:\"o\",name:\"r\"){ pullRequest(number:$n){ id } } }", { n: 1 });
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    await assert.rejects(c.request(method, "repos/o/r/issues/1/comments", { body: {} }), ReadOnlyError, method);
  }
  await assert.rejects(c.graphql("mutation { resolveReviewThread(input:{threadId:\"x\"}) { clientMutationId } }", {}), ReadOnlyError);
  // The GraphQL endpoint by request() too, and a document hiding a mutation after a query.
  await assert.rejects(c.request("POST", `${API}/graphql`, { body: { query: "query { a } mutation { b }" } }), ReadOnlyError);
  await assert.rejects(c.request("POST", `${API}/graphql`, { body: {} }), ReadOnlyError);
  assert.deepEqual(r.sent, [`GET ${API}/repos/o/r`, `POST ${API}/graphql`]);
  // The default client is unchanged.
  const w = recording();
  await new GitHubClient({ token: "ghs_x", apiUrl: API, fetch: w.fetch }).request("POST", "repos/o/r/issues/1/comments", { body: {} });
  assert.equal(w.sent.length, 1);
});

test("isReadOnlyGraphQL: the keyword counts outside comments and strings only", () => {
  assert.equal(isReadOnlyGraphQL("query { a }"), true);
  assert.equal(isReadOnlyGraphQL("{ a }"), true);
  assert.equal(isReadOnlyGraphQL('query { a(q:"mutation") } # mutation'), true);
  assert.equal(isReadOnlyGraphQL('query { a(q:"""\nmutation\n""") }'), true);
  assert.equal(isReadOnlyGraphQL("mutation { a }"), false);
  assert.equal(isReadOnlyGraphQL("  subscription { a }"), false);
  assert.equal(isReadOnlyGraphQL('query { a(q:"x\\"") } mutation { b }'), false);
});
