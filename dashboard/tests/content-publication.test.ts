import assert from "node:assert/strict";
import test from "node:test";
import {
  publishContentAsGitHubPullRequest,
  verifyGitHubPublicationTarget,
} from "../lib/content/publication";
import type { ContentItem } from "../lib/content/contracts";
import type { ContentPublicationTarget } from "../lib/content/execution-contracts";

const target: ContentPublicationTarget = {
  id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  brand_slug: "clinic_alpha",
  provider: "github_mdx",
  display_name: "GitHub 발행 PR",
  enabled: true,
  connection_status: "verified",
  publish_mode: "pull_request",
  public_base_url: "https://blog.example",
  config_json: {
    repo: "owner/repo",
    branch: "master",
    content_dir: "content/posts",
    public_path: "/blog/{slug}",
  },
  credential_ref: "GITHUB_TOKEN",
  verified_at: "2026-07-23T00:00:00.000Z",
};

const item: ContentItem = {
  id: "11111111-2222-4333-8444-555555555555",
  brand_slug: "clinic_alpha",
  title: "토퍼 선택 가이드",
  topic: "토퍼를 어떻게 고르나요?",
  content_type: "guide",
  length: "medium",
  goal: "선택 기준을 제공합니다.",
  status: "approved",
  summary: "수면 환경과 소재를 함께 확인합니다.",
  body_markdown: "## 선택 기준\n\n수면 환경과 소재를 함께 확인하세요.",
  meta_title: "",
  meta_description: "",
  slug: "",
  target_axis: "",
  published_url: null,
  created_by: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  updated_by: null,
  version: 4,
  created_at: "2026-07-20T00:00:00.000Z",
  updated_at: "2026-07-23T00:00:00.000Z",
};

test("GitHub verification performs read-only repository checks", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: headers.get("authorization"),
    });
    if (url.endsWith("/repos/owner/repo")) {
      return Response.json({ permissions: { push: true } });
    }
    return Response.json({ object: { sha: "base-sha" } });
  };
  try {
    await verifyGitHubPublicationTarget({
      target,
      credential: "test-token",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.ok(calls.every((call) => call.authorization === "Bearer test-token"));
  assert.ok(calls.every((call) => !call.url.includes("test-token")));
});

test("publication writes an isolated branch and opens a PR", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{
    url: string;
    method: string;
    body: Record<string, unknown> | null;
  }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    calls.push({ url, method: init?.method ?? "GET", body });

    if (url.includes("/git/ref/heads/")) {
      return Response.json({ object: { sha: "base-sha" } });
    }
    if (url.endsWith("/git/refs")) return Response.json({}, { status: 201 });
    if (url.includes("/contents/") && init?.method === "GET") {
      return Response.json({}, { status: 404 });
    }
    if (url.includes("/contents/") && init?.method === "PUT") {
      return Response.json(
        { commit: { sha: "commit-sha" } },
        { status: 201 },
      );
    }
    if (url.endsWith("/pulls") && init?.method === "POST") {
      return Response.json(
        {
          number: 17,
          html_url: "https://github.com/owner/repo/pull/17",
          state: "open",
        },
        { status: 201 },
      );
    }
    throw new Error(`unexpected request: ${init?.method} ${url}`);
  };

  let result;
  try {
    result = await publishContentAsGitHubPullRequest({
      target,
      credential: "test-token",
      item,
      serialized: {
        slug: "guide-111111112222",
        mdx: "---\ntitle: \"토퍼 선택 가이드\"\n---\n\n본문\n",
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(result.status, "awaiting_merge");
  assert.equal(result.remoteUrl, "https://github.com/owner/repo/pull/17");
  assert.equal(
    result.proposedPublicUrl,
    "https://blog.example/blog/guide-111111112222",
  );
  const put = calls.find((call) => call.method === "PUT");
  assert.equal(put?.body?.branch, "aao/content-1111111122-v4");
  assert.notEqual(put?.body?.branch, "master");
  const pull = calls.find(
    (call) => call.method === "POST" && call.url.endsWith("/pulls"),
  );
  assert.equal(pull?.body?.base, "master");
  assert.equal(pull?.body?.head, "aao/content-1111111122-v4");
  assert.ok(
    calls.every((call) => !JSON.stringify(call.body).includes("test-token")),
  );
});
