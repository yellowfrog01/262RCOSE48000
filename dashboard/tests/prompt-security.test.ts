import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import {
  DELETE as deletePromptRoute,
  PATCH as updatePromptRoute,
  POST as createPromptRoute,
} from "../app/api/brands/[brand]/prompts/route";
import {
  filePromptId,
  PromptCreateRequestSchema,
  PromptDeleteQuerySchema,
  PromptUpdateRequestSchema,
  scopePromptMutationQuery,
  type PromptMutationQuery,
} from "../lib/prompts/contracts";

class RecordingQuery implements PromptMutationQuery {
  readonly filters: Array<[string, unknown]> = [];

  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }
}

test("numeric prompt mutations are scoped by brand before database id", () => {
  const query = scopePromptMutationQuery(new RecordingQuery(), "brand-a", 42);
  assert.deepEqual(query.filters, [
    ["brand_slug", "brand-a"],
    ["id", 42],
  ]);
});

test("prompt-id mutations are also scoped by brand", () => {
  const query = scopePromptMutationQuery(new RecordingQuery(), "brand-a", "NEUTRAL-001");
  assert.deepEqual(query.filters, [
    ["brand_slug", "brand-a"],
    ["prompt_id", "NEUTRAL-001"],
  ]);
});

test("file-backed mutations reject unstable numeric database ids", () => {
  assert.throws(
    () => filePromptId(42),
    /numeric prompt id is unavailable in file mode/,
  );
  assert.equal(filePromptId("NEUTRAL-001"), "NEUTRAL-001");
});

test("create input rejects immutable and tenant-owned fields", () => {
  for (const forbidden of ["id", "brand_slug", "active", "created_at", "updated_at"]) {
    const result = PromptCreateRequestSchema.safeParse({
      prompt_id: "NEUTRAL-001",
      prompt_text: "질문",
      [forbidden]: forbidden === "id" ? 1 : "attacker-controlled",
    });
    assert.equal(result.success, false, `${forbidden} must be rejected`);
  }
});

test("update input allows only an external prompt_id plus mutable fields", () => {
  const valid = PromptUpdateRequestSchema.safeParse({
    prompt_id: "NEUTRAL-001",
    prompt_text: "수정된 질문",
    change_note: "오탈자 수정",
  });
  assert.equal(valid.success, true);

  for (const forbidden of ["id", "brand_slug", "active", "created_at", "updated_at"]) {
    const result = PromptUpdateRequestSchema.safeParse({
      prompt_id: "NEUTRAL-001",
      prompt_text: "수정된 질문",
      [forbidden]: forbidden === "id" ? 99 : "attacker-controlled",
    });
    assert.equal(result.success, false, `${forbidden} must be rejected`);
  }
});

test("delete query rejects the legacy global numeric id", () => {
  assert.equal(PromptDeleteQuerySchema.safeParse({ prompt_id: "H2H-001" }).success, true);
  assert.equal(PromptDeleteQuerySchema.safeParse({ id: "42" }).success, false);
  assert.equal(
    PromptDeleteQuerySchema.safeParse({ prompt_id: "H2H-001", id: "42" }).success,
    false,
  );
});

test("prompt routes reject mass-assignment fields before reaching persistence", async () => {
  const createResponse = await createPromptRoute(
    new NextRequest("http://localhost/api/brands/brand-a/prompts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt_id: "NEUTRAL-001",
        prompt_text: "질문",
        brand_slug: "brand-b",
      }),
    }),
    { params: { brand: "brand-a" } },
  );
  assert.equal(createResponse.status, 400);

  const updateResponse = await updatePromptRoute(
    new NextRequest("http://localhost/api/brands/brand-a/prompts", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt_id: "NEUTRAL-001",
        prompt_text: "수정된 질문",
        id: 42,
        brand_slug: "brand-b",
      }),
    }),
    { params: { brand: "brand-a" } },
  );
  assert.equal(updateResponse.status, 400);

  const deleteResponse = await deletePromptRoute(
    new NextRequest("http://localhost/api/brands/brand-a/prompts?id=42", {
      method: "DELETE",
    }),
    { params: { brand: "brand-a" } },
  );
  assert.equal(deleteResponse.status, 400);
});

test("create and update routes treat malformed JSON as a client error", async () => {
  for (const [method, handler] of [
    ["POST", createPromptRoute],
    ["PATCH", updatePromptRoute],
  ] as const) {
    const response = await handler(
      new NextRequest("http://localhost/api/brands/brand-a/prompts", {
        method,
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      { params: { brand: "brand-a" } },
    );
    assert.equal(response.status, 400);
  }
});
