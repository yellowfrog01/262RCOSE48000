import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { renderToStaticMarkup } from "react-dom/server";
import * as React from "react";
import {
  computeContentImpact,
  impactText,
  isBrandMentioned,
  loadContentImpacts,
  runMeasuredAt,
  type ContentImpact,
  type ImpactResultInput,
  type ImpactRunInput,
} from "../lib/clinic/content-impact";
import { createBatchContentItem, setBatchPublishedUrl } from "../lib/content";
import { loadClinicContentViews } from "../lib/clinic/content-confirm";
import { ClinicContentList, type ClinicContentView } from "../components/clinic/ClinicContentList";
import { createMigratedDb, supabaseOver } from "./fixtures/pglite-db";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
const { createElement } = React;

// ---------------------------------------------------------------- 순수 계산

const PIVOT = "2026-11-10T00:00:00.000Z";

const run = (run_id: string, created_at: string, published_at: string, status = "published"): ImpactRunInput => ({
  run_id,
  status,
  created_at,
  published_at,
});

/** 질문 하나에 응답 n 개, 그중 mentions 개가 언급. */
function answers(run_id: string, prompt_id: string, n: number, mentions: number, category_code = "NEUTRAL"): ImpactResultInput[] {
  return Array.from({ length: n }, (_, i) => ({ run_id, prompt_id, category_code, mentioned: i < mentions }));
}

describe("computeContentImpact", () => {
  test("no_targets: 겨냥 질문이 없으면 비교하지 않는다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: [],
      runs: [run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z")],
      results: answers("r1", "p1", 6, 2),
    });
    assert.equal(impact.state, "no_targets");
    assert.equal(impact.before, null);
    assert.equal(impact.after, null);
  });

  test("waiting: 게시 후 측정이 아직 없다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1"],
      runs: [run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z")],
      results: answers("r1", "p1", 6, 2),
    });
    assert.equal(impact.state, "waiting");
    assert.equal(impact.after, null);
    assert.equal(impact.afterRunCount, 0);
  });

  test("no_baseline: 게시 전 측정이 없다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1"],
      runs: [run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z")],
      results: answers("r2", "p1", 6, 3),
    });
    assert.equal(impact.state, "no_baseline");
    assert.equal(impact.before, null);
    assert.deepEqual({ n: impact.after?.n, mentions: impact.after?.mentions }, { n: 6, mentions: 3 });
    assert.equal(impact.afterRunCount, 1);
  });

  test("observed: 게시 전 마지막 회차와 게시 후 가장 최근 회차를 합산한다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1", "p2"],
      runs: [
        run("r0", "2026-10-20T00:00:00Z", "2026-10-20T01:00:00Z"),
        run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
        run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z"),
        run("r3", "2026-11-20T00:00:00Z", "2026-11-20T01:00:00Z"),
      ],
      results: [
        ...answers("r0", "p1", 9, 9),
        ...answers("r1", "p1", 9, 1),
        ...answers("r1", "p2", 9, 3),
        ...answers("r2", "p1", 9, 0),
        ...answers("r2", "p2", 9, 0),
        ...answers("r3", "p1", 9, 2),
        ...answers("r3", "p2", 9, 5),
      ],
    });
    assert.equal(impact.state, "observed");
    assert.equal(impact.before?.run_id, "r1");
    assert.deepEqual({ n: impact.before?.n, mentions: impact.before?.mentions }, { n: 18, mentions: 4 });
    assert.equal(impact.after?.run_id, "r3");
    assert.deepEqual({ n: impact.after?.n, mentions: impact.after?.mentions }, { n: 18, mentions: 7 });
    assert.equal(impact.afterRunCount, 2);
    assert.equal(impact.comparedCount, 2);
    assert.equal(impact.targetCount, 2);
    assert.deepEqual(
      impact.prompts.map((p) => [p.prompt_id, p.before?.mentions ?? null, p.after?.mentions ?? null, p.compared]),
      [["p1", 1, 2, true], ["p2", 3, 5, true]],
    );
  });

  test("질문 구성이 달라지면 두 회차에 모두 있는 질문만 합산한다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1", "p2", "p3"],
      runs: [
        run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
        run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z"),
      ],
      results: [
        ...answers("r1", "p1", 6, 1),
        ...answers("r1", "p2", 6, 6), // 게시 후에는 빠진 질문
        ...answers("r2", "p1", 6, 4),
        ...answers("r2", "p3", 6, 6), // 게시 후에 새로 생긴 질문
      ],
    });
    assert.equal(impact.state, "observed");
    assert.equal(impact.comparedCount, 1);
    assert.equal(impact.targetCount, 3);
    assert.deepEqual({ n: impact.before?.n, mentions: impact.before?.mentions }, { n: 6, mentions: 1 });
    assert.deepEqual({ n: impact.after?.n, mentions: impact.after?.mentions }, { n: 6, mentions: 4 });
    assert.deepEqual(
      impact.prompts.map((p) => [p.prompt_id, p.compared]),
      [["p1", true], ["p2", false], ["p3", false]],
    );
  });

  test("겹치는 질문이 하나도 없으면 억지로 비교하지 않는다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1", "p2"],
      runs: [
        run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
        run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z"),
      ],
      results: [...answers("r1", "p1", 6, 1), ...answers("r2", "p2", 6, 4)],
    });
    assert.equal(impact.state, "no_baseline");
    assert.equal(impact.before, null);
    assert.deepEqual({ n: impact.after?.n, mentions: impact.after?.mentions }, { n: 6, mentions: 4 });
  });

  test("병원 이름 없이 물은 질문(NEUTRAL, 대소문자 무시)만 센다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1", "p2", "p3", "p4"],
      runs: [
        run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
        run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z"),
      ],
      results: [
        ...answers("r1", "p1", 6, 1),
        ...answers("r2", "p1", 6, 2),
        ...answers("r1", "p2", 6, 0, "neutral"),
        ...answers("r2", "p2", 6, 1, "neutral"),
        ...answers("r1", "p3", 6, 6, "BRAND_ONLY"),
        ...answers("r2", "p3", 6, 6, "BRAND_ONLY"),
        ...answers("r1", "p4", 6, 6, "H2H"),
        ...answers("r2", "p4", 6, 6, "COMP_ONLY"),
      ],
    });
    assert.equal(impact.state, "observed");
    assert.equal(impact.targetCount, 2, "병원 이름을 넣은 질문은 질문 수에서 빠진다");
    assert.equal(impact.comparedCount, 2);
    assert.deepEqual({ n: impact.before?.n, mentions: impact.before?.mentions }, { n: 12, mentions: 1 });
    assert.deepEqual({ n: impact.after?.n, mentions: impact.after?.mentions }, { n: 12, mentions: 3 });
    assert.deepEqual(impact.prompts.map((p) => p.prompt_id), ["p1", "p2"]);
  });

  test("겨냥 질문이 전부 병원 이름을 넣은 질문이면 no_targets(표시 없음)", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p3"],
      runs: [
        run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
        run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z"),
      ],
      results: [...answers("r1", "p3", 6, 6, "BRAND_ONLY"), ...answers("r2", "p3", 6, 6, "BRAND_ONLY")],
    });
    assert.equal(impact.state, "no_targets");
    assert.equal(impact.targetCount, 0);
    assert.equal(impactText(impact), null);
  });

  test("발행되지 않은 회차(held·failed·publishing)는 쓰지 않는다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1"],
      runs: [
        run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
        run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z", "held"),
        run("r3", "2026-11-13T00:00:00Z", "2026-11-13T01:00:00Z", "failed"),
        run("r4", "2026-11-14T00:00:00Z", "2026-11-14T01:00:00Z", "publishing"),
      ],
      results: [
        ...answers("r1", "p1", 6, 1),
        ...answers("r2", "p1", 6, 6),
        ...answers("r3", "p1", 6, 6),
        ...answers("r4", "p1", 6, 6),
      ],
    });
    assert.equal(impact.state, "waiting");
    assert.equal(impact.afterRunCount, 0);
  });

  test("측정은 게시 전에 시작했고 발행만 게시 뒤인 회차는 '게시 후'가 아니다", () => {
    // run_id 는 측정 시작 시각(한국 시간). 11-09 23:00 KST = 11-09 14:00 UTC — pivot(11-10 00:00 UTC) 전.
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1"],
      runs: [run("20261109-230000-123456-c_x", "2026-11-10T05:00:00Z", "2026-11-10T05:00:00Z")],
      results: answers("20261109-230000-123456-c_x", "p1", 6, 3),
    });
    assert.equal(impact.state, "waiting");
    assert.equal(impact.before?.run_id, "20261109-230000-123456-c_x");
  });

  test("run_id 에 시각이 없으면 created_at·published_at 중 이른 쪽을 쓴다", () => {
    const impact = computeContentImpact({
      pivot: PIVOT,
      targetPromptIds: ["p1"],
      runs: [run("run-a", "2026-11-09T23:00:00Z", "2026-11-10T02:00:00Z")],
      results: answers("run-a", "p1", 6, 3),
    });
    assert.equal(impact.state, "waiting");
  });

  test("pivot 은 입력 그대로 쓴다 — 주소 정정으로 pivot 이 안 바뀌면 결과도 그대로다", () => {
    const input = {
      pivot: PIVOT,
      targetPromptIds: ["p1"],
      runs: [
        run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
        run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z"),
      ],
      results: [...answers("r1", "p1", 6, 1), ...answers("r2", "p1", 6, 2)],
    };
    const first = computeContentImpact(input);
    assert.equal(first.pivot, PIVOT);
    assert.equal(first.before?.run_id, "r1");
    assert.equal(first.after?.run_id, "r2");
  });
});

test("runMeasuredAt: run_id 의 측정 시작 시각(KST)과 created_at·published_at 중 가장 이른 시각", () => {
  assert.equal(
    runMeasuredAt(run("20261109-230000-123456-c_x", "2026-11-10T05:00:00Z", "2026-11-10T05:00:00Z")),
    "2026-11-09T14:00:00.000Z",
  );
  assert.equal(runMeasuredAt(run("20261109-230000", "2026-11-09T10:00:00Z", "2026-11-10T05:00:00Z")), "2026-11-09T10:00:00.000Z");
  assert.equal(runMeasuredAt(run("run-a", "2026-11-09T23:00:00Z", "2026-11-10T02:00:00Z")), "2026-11-09T23:00:00.000Z");
  assert.equal(runMeasuredAt(run("20261399-990000-x", "2026-11-09T23:00:00Z", "2026-11-10T02:00:00Z")), "2026-11-09T23:00:00.000Z");
  assert.equal(runMeasuredAt({ run_id: "x", status: "published", created_at: null, published_at: null }), null);
});

test("isBrandMentioned 는 파이프라인 yn_to_bool 과 같은 판정이다", () => {
  for (const yes of ["Y", "y", " yes ", "TRUE", "1", 1, true, 2]) assert.equal(isBrandMentioned(yes), true, String(yes));
  for (const no of ["N", "no", "FALSE", "0", 0, false, null, undefined, "", "maybe"]) assert.equal(isBrandMentioned(no), false, String(no));
});

// ---------------------------------------------------------------- 화면 문구

const BANNED = ["%", "퍼센트", "비율", "률", "덕분", "효과", "올랐", "올라", "상승", "개선", "때문", "증가", "감소", "향상"];

function impactOf(partial: Partial<ContentImpact>): ContentImpact {
  return {
    state: "observed",
    pivot: PIVOT,
    targetCount: 3,
    comparedCount: 3,
    before: { run_id: "r1", measured_at: "2026-11-01T00:00:00.000Z", n: 18, mentions: 4 },
    after: { run_id: "r2", measured_at: "2026-11-12T00:00:00.000Z", n: 18, mentions: 7 },
    afterRunCount: 1,
    prompts: [],
    ...partial,
  };
}

/** 병원 화면이 NEUTRAL 질문을 부르는 말(ClinicDiagnosis "병원 이름 없이", diagnosis-copy "병원 이름 없이 물었을 때"). */
const Q = "이 글이 겨냥한 질문 중 병원 이름 없이 물은 질문";

/** 게시 전 회차는 있었지만 겨냥 질문이 게시 후 회차와 하나도 겹치지 않는 경우(실제 계산 결과). */
const OVERLAP_MISSING = computeContentImpact({
  pivot: PIVOT,
  targetPromptIds: ["p1", "p2"],
  runs: [
    run("r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
    run("r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z"),
  ],
  results: [...answers("r1", "p1", 6, 1), ...answers("r2", "p2", 6, 4)],
});

test("문구: observed 는 횟수로 전후를 적는다", () => {
  const text = impactText(impactOf({}));
  assert.ok(text);
  assert.equal(text.summary, `${Q} 3개 · 게시 전 18번 중 4번 언급 → 최근 측정 18번 중 7번 언급`);
  assert.match(text.note, /적/);
});

test("문구: 줄었을 때도 같은 형식으로 적는다", () => {
  const text = impactText(impactOf({ after: { run_id: "r2", measured_at: "x", n: 18, mentions: 1 } }));
  assert.equal(text?.summary, `${Q} 3개 · 게시 전 18번 중 4번 언급 → 최근 측정 18번 중 1번 언급`);
});

test("문구: 질문 일부만 비교하면 그 사실을 적는다", () => {
  const text = impactText(impactOf({ comparedCount: 2 }));
  assert.ok((text?.summary ?? "").startsWith(`${Q} 2개`));
  assert.ok(text?.details.some((line) => line.includes("3개") && line.includes("2개")));
});

test("문구: waiting 은 판단하기 이르다고만 적는다", () => {
  const text = impactText(impactOf({ state: "waiting", after: null, afterRunCount: 0 }));
  assert.equal(text?.summary, "게시 후 측정이 아직 없어 판단하기 이릅니다.");
  assert.ok(!/→/.test(JSON.stringify(text)));
});

test("문구: no_baseline 은 게시 후 수치만 적고 비교하지 않는다", () => {
  const text = impactText(impactOf({ state: "no_baseline", before: null }));
  assert.equal(text?.summary, `${Q} 3개 · 최근 측정 18번 중 7번 언급`);
  assert.deepEqual(text?.details, ["게시 전 측정이 없어 전후를 견주지 않습니다."]);
  const all = JSON.stringify(text);
  assert.ok(!all.includes("→"));
  assert.ok(!all.includes("게시 전 18번"));
});

test("문구: 게시 전 측정은 있는데 같은 질문이 없으면 그렇게 적는다", () => {
  const text = impactText(OVERLAP_MISSING);
  assert.equal(text?.summary, `${Q} 1개 · 최근 측정 6번 중 4번 언급`);
  assert.ok(text);
  assert.ok(!text.details.some((line) => line.includes("게시 전 측정이 없어")), "사실과 다른 문구를 쓰지 않는다");
  assert.ok(text.details.some((line) => line.includes("게시 전 측정") && line.includes("같은 질문")));
  assert.ok(!JSON.stringify(text).includes("→"));
});

test("문구: no_targets 는 표시하지 않는다", () => {
  assert.equal(impactText(impactOf({ state: "no_targets", before: null, after: null })), null);
});

test("문구: 어떤 상태에서도 퍼센트·인과 표현이 없다", () => {
  const states: ContentImpact[] = [
    impactOf({}),
    impactOf({ after: { run_id: "r2", measured_at: "x", n: 18, mentions: 0 } }),
    impactOf({ comparedCount: 1 }),
    impactOf({ state: "waiting", after: null, afterRunCount: 0 }),
    impactOf({ state: "no_baseline", before: null }),
    OVERLAP_MISSING,
  ];
  for (const impact of states) {
    const all = JSON.stringify(impactText(impact));
    for (const word of BANNED) assert.ok(!all.includes(word), `${impact.state}: ${word} in ${all}`);
  }
});

const VIEW: ClinicContentView = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "글",
  summary: "요약",
  body_markdown: "본문",
  image_prompts: null,
  content_kind: "gap",
  rationale: null,
  published_url: "https://clinic.example/a",
  batch_month: "2026-11",
  hash: "a".repeat(64),
  confirmed: true,
  confirmedAt: "2026-11-05T00:00:00Z",
  reviewNotes: [],
};

test("화면: 게시된 글 카드에 한 블록으로 보이고 퍼센트·인과 표현이 없다", () => {
  const html = renderToStaticMarkup(
    createElement(ClinicContentList, { brand: "c_x", items: [{ ...VIEW, impact: impactOf({}) }], readOnly: false }),
  );
  assert.equal((html.match(/data-content-impact=""/g) ?? []).length, 1);
  assert.ok(html.includes("게시 전 18번 중 4번 언급 → 최근 측정 18번 중 7번 언급".replace("→", "→")));
  const block = html.slice(html.indexOf("data-content-impact"));
  for (const word of BANNED) assert.ok(!block.includes(word), word);
});

test("화면: impact 가 없거나 게시 전 글이면 블록이 없다", () => {
  const none = renderToStaticMarkup(createElement(ClinicContentList, { brand: "c_x", items: [{ ...VIEW, impact: null }], readOnly: false }));
  assert.ok(!none.includes("data-content-impact"));
  const unpublished = renderToStaticMarkup(
    createElement(ClinicContentList, { brand: "c_x", items: [{ ...VIEW, published_url: null, impact: impactOf({}) }], readOnly: false }),
  );
  assert.ok(!unpublished.includes("data-content-impact"));
});

// ---------------------------------------------------------------- 마이그레이션 0028

const MIGRATION = fs.readFileSync(
  path.join(__dirname, "..", "supabase", "migrations", "0028_content_published_url_set_at.sql"),
  "utf8",
);
const ACTOR = "33333333-3333-4333-8333-333333333333";

async function seedBase(db: PGlite, brand: string) {
  await db.query(`insert into public.brands (slug, name) values ($1, $2) on conflict do nothing`, [brand, "시험의원"]);
  await db.query(
    `insert into public.accounts (id, email, password_hash) values ($1, 'op@example.com', 'x') on conflict do nothing`,
    [ACTOR],
  );
}

async function newItem(db: PGlite, brand: string, slate: string) {
  const { item } = await createBatchContentItem(brand, ACTOR, {
    title: `제목 ${slate}`,
    topic: "질문",
    content_type: "guide",
    length: "medium",
    goal: "목표",
    target_axis: "",
    content_kind: "gap",
    rationale: "",
    batch_month: "2026-11",
    batch_slate_id: slate,
  }, supabaseOver(db));
  return item;
}

async function setAt(db: PGlite, id: string): Promise<string | null> {
  const { rows } = await db.query<{ published_url_set_at: string | null }>(
    `select published_url_set_at::text as published_url_set_at from public.content_items where id = $1`,
    [id],
  );
  return rows[0]?.published_url_set_at ?? null;
}

test("0028 머리말·권한 규칙", () => {
  assert.match(MIGRATION, /^-- .*\(2026-11-16\)/);
  assert.match(MIGRATION, /적용:/);
  assert.match(MIGRATION, /revoke all on function public\.track_content_published_url_set_at\(\) from public, anon, authenticated;/);
  assert.match(MIGRATION, /grant execute on function public\.track_content_published_url_set_at\(\) to service_role;/);
  assert.ok(!/visible_at/.test(MIGRATION.split("\n").filter((l) => !l.startsWith("--")).join("\n")), "visible_at 로 채우지 않는다");
});

describe("0028 트리거", () => {
  let db: PGlite;
  const BRAND = "c_trg";
  before(async () => {
    db = await createMigratedDb();
    await db.exec("reset role");
    await seedBase(db, BRAND);
    await db.exec("set role service_role");
  });
  after(async () => db.close());

  test("null → 값: 지금 시각, 값 → 다른 값: 유지, 값 → null: 지움", async () => {
    const item = await newItem(db, BRAND, "t1");
    assert.equal(await setAt(db, item.id), null);
    await setBatchPublishedUrl(BRAND, ACTOR, item.id, "https://clinic.example/a", supabaseOver(db));
    const first = await setAt(db, item.id);
    assert.ok(first);
    await db.query(`select pg_sleep(0.01)`);
    await setBatchPublishedUrl(BRAND, ACTOR, item.id, "https://clinic.example/a-fixed", supabaseOver(db));
    assert.equal(await setAt(db, item.id), first, "주소 정정은 시각을 유지한다");
    // 다른 열만 바꾸는 쓰기도, 시각을 직접 덮으려는 쓰기도 시각을 바꾸지 못한다.
    await db.query(
      `update public.content_items set published_url_set_at = '2000-01-01', version = version + 1 where id = $1`,
      [item.id],
    );
    assert.equal(await setAt(db, item.id), first);
    await setBatchPublishedUrl(BRAND, ACTOR, item.id, null, supabaseOver(db));
    assert.equal(await setAt(db, item.id), null);
    await setBatchPublishedUrl(BRAND, ACTOR, item.id, "https://clinic.example/b", supabaseOver(db));
    const again = await setAt(db, item.id);
    assert.ok(again && again > first, "다시 넣으면 새 시각");
  });

  test("insert 때 주소가 있으면 지금 시각", async () => {
    const { rows } = await db.query<{ id: string; set_at: string | null }>(
      `insert into public.content_items
         (brand_slug, title, topic, content_type, length, goal, status, published_url, created_by, published_url_set_at)
       values ($1, '글', '질문', 'guide', 'medium', '목표', 'requested', 'https://clinic.example/c', $2, '2000-01-01')
       returning id, published_url_set_at::text as set_at`,
      [BRAND, ACTOR],
    );
    assert.ok(rows[0].set_at && !rows[0].set_at.startsWith("2000"));
    const { rows: empty } = await db.query<{ set_at: string | null }>(
      `insert into public.content_items
         (brand_slug, title, topic, content_type, length, goal, status, created_by, published_url_set_at)
       values ($1, '글', '질문', 'guide', 'medium', '목표', 'requested', $2, '2000-01-01')
       returning published_url_set_at::text as set_at`,
      [BRAND, ACTOR],
    );
    assert.equal(empty[0].set_at, null);
  });
});

describe("0028 과거 글 채우기", () => {
  let db: PGlite;
  const BRAND = "c_backfill";
  const ids: Record<string, string> = {};
  const updatedAt: Record<string, string> = {};
  before(async () => {
    db = await createMigratedDb({ before: "0028" });
    await db.exec("reset role");
    await seedBase(db, BRAND);
    await db.exec("set role service_role");
    // A: null → 주소1 → 주소2(정정) — 첫 non-null 버전 시각
    // B: 주소 → null → 주소 — 현재까지 이어지는 구간의 첫 버전
    // C: 버전 기록이 없다 — updated_at
    // D: 주소 없음 — 그대로 null
    for (const key of ["A", "B", "C", "D"]) ids[key] = (await newItem(db, BRAND, key)).id;
    const set = (key: string, url: string | null) => setBatchPublishedUrl(BRAND, ACTOR, ids[key], url, supabaseOver(db));
    await set("A", "https://clinic.example/a1");
    await set("A", "https://clinic.example/a2");
    await set("B", "https://clinic.example/b1");
    await set("B", null);
    await set("B", "https://clinic.example/b2");
    await set("B", "https://clinic.example/b3");
    await set("C", "https://clinic.example/c1");
    await db.exec("reset role");
    // 버전 시각을 알 수 있는 값으로 고정한다.
    await db.query(
      `update public.content_item_versions
          set created_at = timestamptz '2026-10-01T00:00:00Z' + (content_version || ' days')::interval
        where brand_slug = $1`,
      [BRAND],
    );
    await db.query(`delete from public.content_item_versions where content_item_id = $1`, [ids.C]);
    const { rows } = await db.query<{ id: string; updated_at: string }>(
      `select id, updated_at::text as updated_at from public.content_items where brand_slug = $1`,
      [BRAND],
    );
    for (const row of rows) updatedAt[row.id] = row.updated_at;
    await db.exec(MIGRATION);
    await db.exec(MIGRATION); // 두 번 올려도 같다
    await db.exec("set role service_role");
  });
  after(async () => db.close());

  async function versionAt(id: string, url: string): Promise<string> {
    const { rows } = await db.query<{ created_at: string }>(
      `select created_at::text as created_at from public.content_item_versions
        where content_item_id = $1 and published_url = $2 order by content_version asc limit 1`,
      [id, url],
    );
    return rows[0].created_at;
  }

  test("버전 기록이 있으면 현재까지 이어지는 non-null 구간의 첫 버전 시각", async () => {
    assert.equal(await setAt(db, ids.A), await versionAt(ids.A, "https://clinic.example/a1"));
    assert.equal(await setAt(db, ids.B), await versionAt(ids.B, "https://clinic.example/b2"));
  });

  test("버전 기록이 없으면 updated_at, 주소가 없으면 null", async () => {
    assert.equal(await setAt(db, ids.C), updatedAt[ids.C]);
    assert.equal(await setAt(db, ids.D), null);
  });

  test("채우기는 updated_at·version 을 바꾸지 않는다", async () => {
    const { rows } = await db.query<{ id: string; updated_at: string; version: number }>(
      `select id, updated_at::text as updated_at, version from public.content_items where brand_slug = $1`,
      [BRAND],
    );
    for (const row of rows) assert.equal(row.updated_at, updatedAt[row.id], row.id);
  });

  test("채운 뒤에도 트리거가 동작한다", async () => {
    await setBatchPublishedUrl(BRAND, ACTOR, ids.D, "https://clinic.example/d1", supabaseOver(db));
    assert.ok(await setAt(db, ids.D));
  });
});

// ---------------------------------------------------------------- 로더

async function seedRun(db: PGlite, brand: string, runId: string, createdAt: string, publishedAt: string, status = "published") {
  await db.query(
    `insert into public.audit_runs (run_id, brand_slug, status, created_at, published_at) values ($1, $2, $3, $4, $5)`,
    [runId, brand, status, createdAt, publishedAt],
  );
}

async function seedAnswers(
  db: PGlite,
  brand: string,
  runId: string,
  promptId: string,
  n: number,
  mentions: number,
  categoryCode = "NEUTRAL",
) {
  for (let i = 0; i < n; i += 1) {
    await db.query(
      `insert into public.prompt_results (run_id, brand_slug, prompt_id, engine, run_number, category_code, payload)
       values ($1, $2, $3, 'openai', $4, $5, $6)`,
      [runId, brand, promptId, i + 1, categoryCode, JSON.stringify({ mention_brand: i < mentions ? "Y" : "N" })],
    );
  }
}

async function makeVisible(db: PGlite, brand: string, slate: string): Promise<string> {
  const item = await newItem(db, brand, slate);
  await db.exec("reset role");
  await db.query(
    `update public.content_items
        set title = $2, summary = '요약', body_markdown = '본문', status = 'review',
            version = version + 1, qa_passed_version = version + 1, visible_at = now()
      where id = $1`,
    [item.id, `통과 ${slate}`],
  );
  await db.exec("set role service_role");
  return item.id;
}

describe("loadContentImpacts", () => {
  let db: PGlite;
  const BRAND = "c_impact";
  let published = "";
  let unpublished = "";
  let untargeted = "";
  before(async () => {
    db = await createMigratedDb();
    await db.exec("reset role");
    await seedBase(db, BRAND);
    await db.exec("set role service_role");
    published = await makeVisible(db, BRAND, "a");
    unpublished = await makeVisible(db, BRAND, "b");
    untargeted = await makeVisible(db, BRAND, "c");
    await setBatchPublishedUrl(BRAND, ACTOR, published, "https://clinic.example/a", supabaseOver(db));
    await setBatchPublishedUrl(BRAND, ACTOR, untargeted, "https://clinic.example/c", supabaseOver(db));
    await db.exec("reset role");
    // 시각은 트리거가 정하므로, 시험용 pivot 으로 고정하려고 트리거를 잠시 끈다.
    await db.exec(`alter table public.content_items disable trigger user`);
    await db.query(`update public.content_items set published_url_set_at = $2 where id = any($1)`, [[published, untargeted], PIVOT]);
    await db.exec(`alter table public.content_items enable trigger user`);
    for (const [item, prompt] of [[published, "p1"], [published, "p2"], [published, "p3"], [unpublished, "p1"]]) {
      await db.query(
        `insert into public.content_item_prompt_targets (content_item_id, brand_slug, prompt_id) values ($1, $2, $3)`,
        [item, BRAND, prompt],
      );
    }
    await seedRun(db, BRAND, "r1", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z");
    await seedRun(db, BRAND, "r2", "2026-11-12T00:00:00Z", "2026-11-12T01:00:00Z");
    await seedRun(db, BRAND, "r3", "2026-11-14T00:00:00Z", "2026-11-14T01:00:00Z", "failed");
    await seedAnswers(db, BRAND, "r1", "p1", 9, 1);
    await seedAnswers(db, BRAND, "r1", "p2", 9, 3);
    await seedAnswers(db, BRAND, "r2", "p1", 9, 2);
    await seedAnswers(db, BRAND, "r2", "p2", 9, 5);
    await seedAnswers(db, BRAND, "r3", "p1", 9, 9);
    await seedAnswers(db, BRAND, "r2", "p9", 9, 9); // 겨냥하지 않은 질문
    await seedAnswers(db, BRAND, "r1", "p3", 9, 9, "BRAND_ONLY"); // 병원 이름을 넣은 질문 — 세지 않는다
    await seedAnswers(db, BRAND, "r2", "p3", 9, 9, "BRAND_ONLY");
    await db.exec("set role service_role");
  });
  after(async () => db.close());

  test("게시 주소와 시각이 있는 월간 글만, 진짜 SQL 로 합산한다", async () => {
    const { views, unavailable } = await loadClinicContentViews(BRAND, supabaseOver(db));
    assert.equal(unavailable, false);
    const byId = new Map(views.map((view) => [view.id, view]));
    const impact = byId.get(published)?.impact;
    assert.equal(impact?.state, "observed");
    assert.deepEqual({ n: impact?.before?.n, mentions: impact?.before?.mentions }, { n: 18, mentions: 4 });
    assert.deepEqual({ n: impact?.after?.n, mentions: impact?.after?.mentions }, { n: 18, mentions: 7 });
    assert.equal(impact?.afterRunCount, 1, "failed 회차는 세지 않는다");
    assert.equal(impact?.targetCount, 2, "BRAND_ONLY 겨냥 질문은 질문 수에 넣지 않는다");
    assert.equal(byId.get(unpublished)?.impact ?? null, null, "게시 주소가 없으면 표시 없음");
    assert.equal(byId.get(untargeted)?.impact?.state, "no_targets");
  });

  test("쿼리 수는 글·질문 수와 무관하다", async () => {
    const calls: string[] = [];
    const base = supabaseOver(db);
    const counting = { from: (table: string) => { calls.push(table); return base.from(table); } };
    await loadContentImpacts(counting as never, BRAND, [
      { id: published, batch_month: "2026-11", published_url: "https://clinic.example/a" },
      { id: untargeted, batch_month: "2026-11", published_url: "https://clinic.example/c" },
    ]);
    assert.deepEqual(calls, ["content_items", "content_item_prompt_targets", "audit_runs", "prompt_results"]);
  });

  test("0028 적용 전(컬럼 없음): 글 목록은 정상이고 impact 만 빈다", async () => {
    const old = await createMigratedDb({ before: "0028" });
    try {
      await old.exec("reset role");
      await seedBase(old, BRAND);
      await old.exec("set role service_role");
      const id = await makeVisible(old, BRAND, "a");
      await setBatchPublishedUrl(BRAND, ACTOR, id, "https://clinic.example/a", supabaseOver(old));
      const originalError = console.error;
      const logged: unknown[] = [];
      console.error = (...args: unknown[]) => { logged.push(args); };
      let result;
      try {
        result = await loadClinicContentViews(BRAND, supabaseOver(old));
      } finally {
        console.error = originalError;
      }
      assert.equal(result.unavailable, false);
      assert.equal(result.views.length, 1);
      assert.equal(result.views[0].published_url, "https://clinic.example/a");
      assert.equal(result.views[0].impact, null);
      assert.deepEqual(logged, [], "열이 없는 것은 예정된 상태라 로그를 남기지 않는다");
    } finally {
      await old.close();
    }
  });

  test("열 없음이 아닌 오류는 로그를 남기고 빈 맵", async () => {
    const failing = {
      from: () => ({
        select: () => ({ eq: async () => ({ data: null, error: { code: "57014", message: "statement timeout" } }) }),
      }),
    };
    const originalError = console.error;
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      const out = await loadContentImpacts(failing as never, BRAND, [
        { id: published, batch_month: "2026-11", published_url: "https://clinic.example/a" },
      ]);
      assert.equal(out.size, 0);
    } finally {
      console.error = originalError;
    }
    assert.equal(logged.length, 1);
  });

  test("결과가 잘리면(쪽 상한 도달) 부분 수치를 보이지 않고 빈 맵", async () => {
    const items = [
      { id: published, batch_month: "2026-11", published_url: "https://clinic.example/a" },
      { id: untargeted, batch_month: "2026-11", published_url: "https://clinic.example/c" },
    ];
    const originalError = console.error;
    console.error = () => {};
    let truncated;
    try {
      truncated = await loadContentImpacts(supabaseOver(db), BRAND, items, { pageSize: 5, maxPages: 2 });
    } finally {
      console.error = originalError;
    }
    assert.equal(truncated.size, 0);
    // 상한 안에 다 들어오면 정상 계산(같은 쪽 크기, 충분한 쪽 수).
    const full = await loadContentImpacts(supabaseOver(db), BRAND, items, { pageSize: 5, maxPages: 100 });
    assert.equal(full.get(published)?.state, "observed");
    assert.deepEqual({ n: full.get(published)?.after?.n, mentions: full.get(published)?.after?.mentions }, { n: 18, mentions: 7 });
  });
});
