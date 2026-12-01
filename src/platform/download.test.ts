/** `GitHubClient.download` (harvest artifacts, A-7): the token stays on the API origin; size is capped. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DownloadTooLargeError, type FetchLike, GitHubApiError, GitHubClient } from "./github-client.ts";

const API = "https://api.github.test";

function client(fetch: FetchLike) {
  return new GitHubClient({ token: "ghs_test", apiUrl: API, fetch, sleep: async () => {}, retry: { maxAttempts: 2 } });
}

function redirecting(location: string, body: () => Response, seen: Array<{ url: string; auth: boolean }>): FetchLike {
  return async (url, init) => {
    seen.push({ url, auth: (init.headers as Record<string, string>).Authorization !== undefined });
    if (url.startsWith(API)) return new Response(null, { status: 302, headers: { location } });
    return body();
  };
}

test("follows the redirect without the token and returns the bytes", async () => {
  const seen: Array<{ url: string; auth: boolean }> = [];
  const bytes = await client(redirecting("https://blob.test/x", () => new Response(new Uint8Array([1, 2, 3])), seen)).download("repos/o/r/actions/artifacts/1/zip", 10);
  assert.deepEqual([...bytes], [1, 2, 3]);
  assert.deepEqual(seen, [
    { url: `${API}/repos/o/r/actions/artifacts/1/zip`, auth: true },
    { url: "https://blob.test/x", auth: false },
  ]);
});

test("refuses a body over the cap, declared or streamed, without retrying", async () => {
  const seen: Array<{ url: string; auth: boolean }> = [];
  const declared = () => new Response(new Uint8Array(20), { headers: { "content-length": "20" } });
  await assert.rejects(client(redirecting("https://blob.test/x", declared, seen)).download("a", 10), DownloadTooLargeError);
  assert.equal(seen.length, 2);
  const streamed = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(8));
          c.enqueue(new Uint8Array(8));
          c.close();
        },
      }),
    );
  await assert.rejects(client(redirecting("https://blob.test/x", streamed, [])).download("a", 10), /larger than 10 bytes/);
});

test("refuses a redirect to plain http; a 404 is not retried; a 500 is", async () => {
  await assert.rejects(client(redirecting("http://blob.test/x", () => new Response("x"), [])).download("a", 10), /non-https/);
  let calls = 0;
  const notFound: FetchLike = async () => {
    calls++;
    return new Response("{}", { status: 404 });
  };
  await assert.rejects(client(notFound).download("a", 10), (e: unknown) => e instanceof GitHubApiError && e.status === 404);
  assert.equal(calls, 1);
  calls = 0;
  const flaky: FetchLike = async (url) => {
    calls++;
    if (calls === 1) return new Response("", { status: 500 });
    return url.startsWith(API) ? new Response(new Uint8Array([9])) : new Response("", { status: 404 });
  };
  assert.deepEqual([...(await client(flaky).download("a", 10))], [9]);
  assert.equal(calls, 2);
});
