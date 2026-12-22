import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (relativePath: string) =>
  readFile(new URL(`../${relativePath}`, import.meta.url), "utf8");

test("AI generation is admin-scoped and completes content plus audit atomically", async () => {
  const [route, runner, storage, migration] = await Promise.all([
    source("app/api/brands/[brand]/content/[id]/generate/route.ts"),
    source("lib/content/run-generation.ts"),
    source("lib/content/index.ts"),
    source("supabase/migrations/0014_content_execution.sql"),
  ]);
  assert.match(route, /authorizeBrand\(params\.brand, "content:write"\)/);
  assert.match(route, /ContentGenerationRequestSchema\.safeParse\(body\)/);
  // 생성 체인은 라우트와 자동 발행 스크립트가 함께 쓰는 run-generation.ts 에 있다.
  assert.match(route, /runContentGeneration\(/);
  assert.match(runner, /completeGeneratedContentItem\(/);
  assert.doesNotMatch(runner, /succeedContentGenerationRun/);
  assert.match(storage, /\.rpc\("complete_content_generation"/);
  assert.match(migration, /create or replace function public\.complete_content_generation/);
  assert.match(migration, /status = 'succeeded'/);
  assert.match(migration, /content_version_conflict/);
  assert.match(migration, /revoke all on function public\.complete_content_generation/);
});

test("publication routes keep target config server-owned and do not fail reused work", async () => {
  const [publishRoute, verifyRoute, execution] = await Promise.all([
    source("app/api/brands/[brand]/content/[id]/publish/route.ts"),
    source(
      "app/api/brands/[brand]/content/publication-targets/[targetId]/verify/route.ts",
    ),
    source("lib/content/execution.ts"),
  ]);
  assert.match(publishRoute, /ContentPublishRequestSchema\.safeParse\(body\)/);
  assert.match(publishRoute, /getReadyPublicationTarget\(params\.brand/);
  assert.doesNotMatch(
    publishRoute,
    /request\.data\.(?:repo|branch|credential|token)/,
  );
  const reusedBranch = publishRoute.indexOf("if (!started.created)");
  const ownedAssignment = publishRoute.indexOf("attemptId = started.attempt.id");
  assert.ok(reusedBranch >= 0 && ownedAssignment > reusedBranch);

  assert.match(verifyRoute, /authorizeBrand\(params\.brand, "content:write"\)/);
  assert.match(verifyRoute, /EmptyRequestSchema\.safeParse\(body\)/);
  assert.match(
    verifyRoute,
    /getPublicationTargetForVerification\([\s\S]*params\.brand,[\s\S]*targetId\.data/,
  );
  assert.match(execution, /target\.credential_ref === "GITHUB_TOKEN"/);
  assert.match(execution, /\.eq\("brand_slug", args\.brand\)[\s\S]*\.eq\("id", args\.targetId\)/);
});

test("execution migration enforces tenant integrity, audit history, and least privilege", async () => {
  const migration = await source("supabase/migrations/0014_content_execution.sql");
  for (const table of [
    "content_item_versions",
    "content_generation_runs",
    "content_publication_targets",
    "content_publication_attempts",
  ]) {
    assert.match(
      migration,
      new RegExp(`alter table public\\.${table} enable row level security`),
    );
    assert.match(
      migration,
      new RegExp(
        `revoke all on table public\\.${table} from anon, authenticated`,
      ),
    );
  }
  assert.match(
    migration,
    /grant usage, select on sequence public\.content_item_versions_id_seq to service_role/,
  );
  assert.match(migration, /content_items_enforce_version_increment/);
  assert.match(migration, /new\.version <> old\.version \+ 1/);
  assert.match(migration, /content_generation_runs_one_running_idx/);
  assert.match(migration, /content_publication_attempts_one_running_idx/);
  assert.match(migration, /idempotency_key\s+text not null unique/);
  assert.match(
    migration,
    /foreign key \(content_item_id, brand_slug\)[\s\S]*references public\.content_items \(id, brand_slug\)/,
  );
  assert.match(
    migration,
    /foreign key \(target_id, brand_slug\)[\s\S]*references public\.content_publication_targets \(id, brand_slug\)/,
  );
  assert.match(migration, /'GitHub 발행 PR',\s+false,\s+'unverified'/);
  assert.doesNotMatch(migration, /ghp_[A-Za-z0-9]+/);
});

test("customer page payload excludes internal execution capabilities", async () => {
  const page = await source("app/[brand]/content/page.tsx");
  assert.match(page, /canManage \? loadExecutionState\(params\.brand\)/);
  assert.match(page, /Promise\.resolve\(EMPTY_EXECUTION\)/);
  assert.match(page, /publication_attempts: \[\]/);
  assert.match(page, /unavailable_reason: "storage_not_ready"/);
});
