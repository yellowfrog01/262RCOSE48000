import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  buildClinicImagePrompts,
  clinicProductPolicy,
  clinicSafeFact,
  failureKeys,
  repeatedFailure,
  stripAssurance,
  createCostLedger,
  sanitizePromptMeta,
  runMonthlyBatch,
  type BatchInputs,
  type BatchStore,
  type MonthlyBatchDeps,
  batchConcurrency,
  BATCH_ADVISORY_CLAUSES,
} from "../lib/clinic/content-batch";
import { seedOnboardingFactbook } from "../lib/clinic/factbook-seed";
import { MemoryBatchStore } from "../lib/clinic/memory-batch-store";
import {
  DryRunBatchStore,
  DryRunWriteError,
  parseDryRunArgs,
  runContentDryRun,
} from "../lib/clinic/content-dryrun";
import { checkMedicalRules, isBlockedTopic } from "../lib/clinic/medical-rules";
import { buildFactbookPayload } from "../lib/onboarding/generate";
import {
  isContentVisibleToCustomer,
  type ContentItem,
} from "../lib/content/contracts";
import { listCustomerContentItems } from "../lib/content";
import {
  computeCost,
  contentSystemPrompt,
  generateContentDraft,
  supportsTemperature,
} from "../lib/content/generation";
import type { ContentKnowledgePacket } from "../lib/content/knowledge";
import { runFullContentQa } from "../lib/content/qa";
import type { TopicRecommendation } from "../lib/content/topic-opportunities";
import type { AxisScoreboard } from "../lib/value-axes/report";

const CLINIC = "예시의원";
const BRAND = "c_ab12cd34";
const MONTH = "2026-11";
const ACTOR = "11111111-1111-4111-8111-111111111111";

const DETAIL = [
  "생활 리듬과 수면 시간을 함께 적어 두면 증상의 흐름을 이해하기 쉬워요. 하루 중 언제 불편한지도 같이 남겨 두세요.",
  "식사와 수분 섭취를 일정하게 유지하면 몸이 회복할 여유가 생겨요. 무리한 운동은 잠시 줄이고 가볍게 움직여요.",
  "가족 중 비슷한 증상이 있었는지도 확인해 두면 상담할 때 도움이 돼요. 복용 중인 약 이름도 미리 메모해 두세요.",
  "증상이 달라지는 순간을 짧게 기록해 두면 진료 시간이 짧아도 필요한 내용을 빠짐없이 전할 수 있어요.",
  "실내 습도와 온도를 알맞게 맞추면 목과 코가 덜 건조해져요. 외출 뒤에는 손을 깨끗이 씻어 주세요.",
  "궁금한 점은 미리 적어 가면 상담 시간에 차분히 물어볼 수 있어요. 설명을 들은 뒤 다시 확인해도 괜찮아요.",
].join(" ");

function goodBody(overrides: { clinic?: string; extra?: string; cover?: string } = {}): string {
  const clinic = overrides.clinic ?? CLINIC;
  return [
    `〔이미지: ${overrides.cover ?? "진료실 책상 위 청진기"}〕`,
    "",
    "감기가 오래가면 걱정이 많아져요. 이럴 때 무엇을 먼저 볼지 정리해 봤어요.",
    "",
    "## 감기 3줄 요약",
    "",
    "1. 증상이 얼마나 오래가는지 먼저 봐요.",
    "",
    "2. 열이 있는지 확인해요.",
    "",
    "3. 필요하면 진료를 받아요.",
    "",
    "## 언제 진료를 받으면 좋을까요",
    "",
    "증상이 오래가면 진료를 받아 보세요.",
    "",
    DETAIL,
    "",
    "〔이미지: 체온계와 따뜻한 차〕",
    "",
    "## 집에서 할 수 있는 관리",
    "",
    "물을 자주 마시고 충분히 쉬어요.",
    "",
    DETAIL,
    "",
    "〔이미지: 창가에 놓인 물컵〕",
    "",
    "## 진료 전에 준비할 것",
    "",
    `${clinic}에서는 증상이 시작된 시기를 먼저 여쭤봐요.${overrides.extra ?? ""}`,
    "",
    "",
    DETAIL,
    "",
    "〔이미지: 정돈된 대기실 의자〕",
    "",
    "## 감기, 자주 묻는 질문도 살펴보아요",
    "",
    "Q1. 며칠 지켜봐도 되나요?",
    "",
    "A. 증상이 심해지면 기다리지 말고 진료를 받아요.",
    "",
    DETAIL,
    "",
    "먼저 증상 기간을 메모해 두세요.",
  ].join("\n");
}

function draftJson(body = goodBody(), title = "감기가 오래갈 때 확인할 것") {
  return JSON.stringify({ title, summary: "감기 증상 확인 요약", body_markdown: body });
}

function message(text: string, stopReason = "end_turn"): Anthropic.Message {
  return {
    content: [{ type: "text", text }],
    stop_reason: stopReason,
    usage: { input_tokens: 1000, output_tokens: 1000 },
  } as unknown as Anthropic.Message;
}

type Params = Anthropic.MessageCreateParamsNonStreaming;
interface FakeOptions {
  /** 응답 전에 기다릴 시간(ms). 동시 생성 시험용. */
  delayMs?: number;
  draft?: (index: number, params: Params) => string | { text: string; stopReason: string };
  judge?: (index: number, params: Params) => string | Error;
}

function fakeClient(options: FakeOptions = {}) {
  const calls = { draft: [] as Params[], judge: [] as Params[], plan: [] as Params[], maxInFlight: 0 };
  let inFlight = 0;
  const client = {
    messages: {
      stream(params: Params) {
        const schema = (params as unknown as {
          output_config: { format: { schema: { properties: Record<string, unknown> } } };
        }).output_config.format.schema.properties;
        return {
          async finalMessage() {
            if (options.delayMs) {
              inFlight += 1;
              calls.maxInFlight = Math.max(calls.maxInFlight, inFlight);
              await new Promise((resolve) => setTimeout(resolve, options.delayMs));
              inFlight -= 1;
            }
            if (schema.body_markdown) {
              calls.draft.push(params);
              const out = options.draft?.(calls.draft.length - 1, params) ?? draftJson();
              return typeof out === "string" ? message(out) : message(out.text, out.stopReason);
            }
            if (schema.findings) {
              calls.judge.push(params);
              const out = options.judge?.(calls.judge.length - 1, params) ?? '{"findings":[]}';
              if (out instanceof Error) throw out;
              return message(out);
            }
            calls.plan.push(params);
            throw new Error("plan not expected");
          },
        };
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

/** 공용 메모리 저장소(lib/clinic/memory-batch-store.ts)를 이 시험의 병원·작성자로. */
class MemoryStore extends MemoryBatchStore {
  constructor() {
    super(BRAND, ACTOR);
  }
}

function rec(id: string, over: Partial<TopicRecommendation> = {}): TopicRecommendation {
  return {
    stableId: `topic-${id}`,
    title: `질문 ${id} 안내`,
    primaryQuestion: `감기 질문 ${id}`,
    intent: "",
    goal: "목표",
    format: "가이드",
    targetTopic: "감기",
    sections: [],
    distributeTo: [],
    route: "경쟁 회수",
    score: { gap: 90 - Number(id), demand: 50, citation: 50, evidenceReadiness: 50, businessValue: 50, freshness: 50, penalty: 0, total: 60 },
    confidence: "보통",
    whyNow: [],
    evidence: [],
    mustUseEvidence: [],
    riskFlags: [],
    successMetric: "",
    sourceKinds: [],
    targetPrompts: [],
    targetAxis: "",
    measure: { kind: "mention", hits: 1, total: 12 },
    ...over,
  } as unknown as TopicRecommendation;
}

const SCOREBOARD: AxisScoreboard = { rows: [], untaggedPrompts: 0 };

const KNOWLEDGE: ContentKnowledgePacket = {
  brandName: CLINIC,
  context: JSON.stringify({ brand: { name: CLINIC }, competitors: ["이웃의원"] }),
  allowedExternalUrls: ["https://clinic.example/"],
  officialUrl: "https://clinic.example/",
  hash: "h",
  factbookConfirmed: true,
  restrictions: [],
  brandTerms: [CLINIC],
  factReferenceText: "내과 진료 10년",
};

function inputs(count: number, over: Partial<BatchInputs> = {}): BatchInputs {
  return {
    knowledge: KNOWLEDGE,
    factbookConfirmed: true,
    confirmedFacts: ["내과 진료"],
    relevantFactCount: 1,
    byPrompt: [],
    scoreboard: SCOREBOARD,
    recommendations: Array.from({ length: count }, (_, index) => rec(String(index + 1))),
    strengthCandidates: [],
    competitorNames: ["이웃의원"],
    axes: [],
    ...over,
  };
}

function deps(
  store: MemoryStore,
  client: Anthropic,
  over: Partial<MonthlyBatchDeps> & { input?: BatchInputs } = {},
): MonthlyBatchDeps {
  const { input, ...rest } = over;
  return {
    client,
    store,
    actorId: ACTOR,
    budgetUsd: 100,
    autopublish: true,
    // 응답 순서에 기대는 시험이 많아 기본은 한 편씩. 동시 생성은 따로 시험한다.
    concurrency: 1,
    relatedLinks: async () => [],
    loadInputs: async () => input ?? inputs(20),
    now: () => new Date("2026-11-05T01:00:00Z"),
    ...rest,
  };
}

const batchRows = (store: MemoryStore) => store.items.filter((item) => item.batch_month === MONTH);
const active = (store: MemoryStore) => batchRows(store).filter((item) => item.status !== "cancelled");

test("creates 8 items for the month", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient();
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.created.length, 8);
  assert.equal(result.shortfall, 0);
  assert.equal(result.replaced, 0);
  assert.equal(result.visible, true);
  assert.equal(active(store).length, 8);
  for (const item of active(store)) {
    assert.ok(["gap", "strength"].includes(String(item.content_kind)));
    assert.ok(item.rationale);
    assert.ok(Array.isArray(item.image_prompts) && item.image_prompts.length >= 3);
    assert.equal(item.batch_month, MONTH);
    assert.equal(isContentVisibleToCustomer(item), true);
  }
  assert.ok(result.costUsd > 0);
  assert.equal(store.hold, null);
});

test("rerun for same month creates no duplicates", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const first = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  const paid = calls.draft.length + calls.judge.length;
  const second = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(second.created.length, 0);
  assert.deepEqual([...second.itemIds].sort(), [...first.itemIds].sort());
  assert.equal(active(store).length, 8);
  assert.equal(calls.draft.length + calls.judge.length, paid, "재실행은 돈을 쓰지 않는다");
  assert.equal(second.costUsd, 0);
  assert.equal(second.visible, true);
});

test("interrupted run resumes only the missing items", async () => {
  const store = new MemoryStore();
  const crashing = fakeClient({
    draft: (index) => {
      if (index === 3) throw new Error("connection reset");
      return draftJson();
    },
  });
  await assert.rejects(runMonthlyBatch(BRAND, MONTH, deps(store, crashing.client)));
  const passed = active(store).filter((item) => item.qa_passed_version === item.version);
  assert.equal(passed.length, 3);
  assert.equal(active(store).length, 8, "공급자 장애는 항목을 취소하지 않는다");

  const { client, calls } = fakeClient();
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(calls.draft.length, 5);
  assert.equal(result.visible, true);
  assert.equal(active(store).length, 8);
});

test("article mentions clinic name", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => draftJson(goodBody({ clinic: index === 0 ? "우리 병원" : CLINIC })),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true);
  assert.equal(calls.draft.length, 9, "이름이 빠진 글은 고친다");
  const fix = calls.draft[1].messages[0].content as string;
  assert.ok(fix.includes(CLINIC));
  for (const item of active(store)) assert.ok(item.body_markdown.includes(CLINIC));
});

test("brand name in closing block alone does not satisfy the clinic-name gate", () => {
  const qa = runFullContentQa({
    markdown: goodBody({ clinic: "우리 병원" }),
    brandTerms: [CLINIC],
    restrictions: [],
    policy: null,
    questionTexts: [],
    allowedExternalUrls: [],
    auxiliaryText: `제목\n요약\n${CLINIC} 공식 사이트`,
    requiredBrandNames: [CLINIC],
  });
  assert.ok(qa.hard_failures.some((issue) => issue.code === "brand_name_missing"));
});

test("registered competitor name is a hard failure, spacing-insensitive, own name exempt", () => {
  const base = {
    brandTerms: [CLINIC],
    restrictions: [],
    policy: null,
    questionTexts: [],
    allowedExternalUrls: [],
    requiredBrandNames: [CLINIC],
    forbiddenCompetitorNames: ["이웃 의원", "예시"],
  };
  const hit = runFullContentQa({ ...base, markdown: goodBody({ extra: " 이웃의원보다 가까워요." }) });
  assert.ok(hit.hard_failures.some((issue) => issue.code === "competitor_name_present"));
  const clean = runFullContentQa({ ...base, markdown: goodBody() });
  assert.ok(!clean.hard_failures.some((issue) => issue.code === "competitor_name_present"));
});

test("own keyword inside a competitor name does not hide the competitor", () => {
  const base = {
    brandTerms: ["가나다"],
    restrictions: [],
    policy: null,
    questionTexts: [],
    allowedExternalUrls: [],
  };
  const competitorHasOurWord = ["가나다한의원 서초점"];
  const hit = runFullContentQa({
    ...base,
    forbiddenCompetitorNames: competitorHasOurWord,
    markdown: goodBody({ clinic: "가나다", extra: " 가나다한의원 서초점도 있어요." }),
  });
  assert.ok(hit.hard_failures.some((issue) => issue.code === "competitor_name_present"));
  const ownOnly = runFullContentQa({
    ...base,
    forbiddenCompetitorNames: competitorHasOurWord,
    markdown: goodBody({ clinic: "가나다" }),
  });
  assert.ok(!ownOnly.hard_failures.some((issue) => issue.code === "competitor_name_present"));
  // 반대 방향: 경쟁 병원명이 우리 이름의 일부면 면제한다.
  const reversed = runFullContentQa({
    ...base,
    brandTerms: ["가나다라의원"],
    forbiddenCompetitorNames: ["가나다"],
    markdown: goodBody({ clinic: "가나다라의원" }),
  });
  assert.ok(!reversed.hard_failures.some((issue) => issue.code === "competitor_name_present"));
});

test("measurement notes stay out of factbook", () => {
  const payload = buildFactbookPayload({
    display_name: CLINIC,
    research: null,
    customer_answers: null,
    measurement_design: { notes: "운영자 메모: 경쟁사 표본 축소" },
  } as never);
  assert.ok(!JSON.stringify(payload).includes("운영자 메모"));
});

test("an item edited after reveal is hidden, then regenerated and revealed without a duplicate", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  const edited = active(store)[0];
  edited.status = "drafting";
  edited.body_markdown = "운영자가 고친 글";
  edited.version += 2; // 표시는 뒤처진다
  assert.equal(isContentVisibleToCustomer(edited), false);
  const paid = calls.draft.length;
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(calls.draft.length, paid + 1);
  assert.equal(result.visible, true);
  assert.equal(active(store).length, 8);
  assert.equal(isContentVisibleToCustomer(edited), true);
  assert.notEqual(edited.body_markdown, "운영자가 고친 글");
});

test("a cancelled revealed item occupies its slot: retry generates nothing", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  active(store)[0].status = "cancelled";
  const paid = calls.draft.length;
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(calls.draft.length, paid);
  assert.equal(batchRows(store).length, 8);
  assert.equal(result.visible, true);
  assert.equal(result.replaced, 0);
  assert.equal(result.shortfall, 0);
});

test("rationale is only measured numbers and blocked questions never become a topic", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient();
  const recommendations = [
    rec("0", { stableId: "topic-q", title: "감기 진료 안내", primaryQuestion: "감기 병원 비교해줘" }),
    ...Array.from({ length: 8 }, (_, index) => rec(String(index + 1))),
  ];
  await runMonthlyBatch(BRAND, MONTH, deps(store, client, { input: inputs(0, { recommendations }) }));
  const items = active(store);
  assert.equal(items.length, 8);
  for (const item of items) {
    assert.equal(isBlockedTopic(item.topic), false, item.topic);
    assert.notEqual(item.batch_slate_id, "topic-q");
    assert.equal(item.rationale, "AI 답변 12회 중 우리 병원 언급 1회");
    assert.ok(!String(item.rationale).includes(item.title));
  }
});

test("title, summary, closing block and image prompts all reach the judge", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  const text = calls.judge[0].messages[0].content as string;
  assert.ok(text.includes("감기가 오래갈 때 확인할 것"), "title");
  assert.ok(text.includes("감기 증상 확인 요약"), "summary");
  assert.ok(text.includes("더 알아보기"), "closing block");
  assert.ok(text.includes("이미지 캡션: 체온계와 따뜻한 차"), "image caption");
  assert.ok(!text.includes("candid photograph") && !text.includes("soft-render"), "영문 스타일 지시는 판정에 넣지 않는다");
});

test("failure gets 2 fixes then topic is replaced", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => draftJson(goodBody({ extra: index < 3 ? " 이웃의원보다 가까워요." : "" })),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.replaced, 1);
  assert.equal(result.visible, true);
  assert.equal(calls.draft.length, 3 + 8, "최초 1 + 수정 2, 그다음 대체 주제");
  assert.equal(batchRows(store).filter((item) => item.status === "cancelled").length, 1);
  assert.equal(active(store).length, 8);
  // 수정마다 다시 판정한다.
  assert.equal(calls.judge.length, calls.draft.length);
});

test("replaced topic is not retried on a rerun", async () => {
  const store = new MemoryStore();
  const first = fakeClient({
    draft: (index, params) =>
      (params.messages[0].content as string).includes("감기 질문 1\n") && index < 3
        ? draftJson(goodBody({ extra: " 이웃의원보다 가까워요." }))
        : draftJson(),
  });
  await runMonthlyBatch(BRAND, MONTH, deps(store, first.client));
  const cancelled = batchRows(store).find((item) => item.status === "cancelled");
  assert.ok(cancelled);
  const { client } = fakeClient();
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(batchRows(store).filter((item) => item.topic === cancelled!.topic).length, 1);
  assert.equal(active(store).filter((item) => item.topic === cancelled!.topic).length, 0);
});

test("judge error is retried once and an unjudged article never passes", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    judge: (index) => (index < 2 ? new Error("judge down") : '{"findings":[]}'),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.replaced, 1);
  assert.equal(result.visible, true);
  assert.equal(batchRows(store).filter((item) => item.status === "cancelled").length, 1);
  assert.equal(calls.judge.length, 2 + 8);
});

test("judge outage stops the batch instead of burning through topics", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({ judge: () => new Error("judge down") });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.holdReason, "medical_judge_unavailable");
  assert.equal(result.visible, false);
  assert.ok(calls.draft.length <= 2);
  for (const item of store.items) assert.equal(isContentVisibleToCustomer(item), false);
});

test("judge finding after 2 fixes replaces the topic", async () => {
  const store = new MemoryStore();
  const finding = JSON.stringify({
    findings: [{ clause: "56-2-4", severity: "block", sentence: "x", reason: "y" }],
  });
  const { client } = fakeClient({ judge: (index) => (index < 3 ? finding : '{"findings":[]}') });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.replaced, 1);
  assert.equal(result.visible, true);
});

test("shortfall below 8 sets held and hides whole batch", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { input: inputs(0, {
    recommendations: [rec("1", { primaryQuestion: "질문 하나", title: "질문 하나" })],
    expandSubtopics: false,
  }) }));
  assert.equal(result.visible, false);
  assert.ok(result.shortfall > 0);
  assert.equal(result.holdReason, "content_shortfall");
  assert.equal(store.hold, "content_shortfall");
  assert.equal(calls.draft.length, 0, "8개가 안 되는 걸 알면 돈을 쓰지 않는다");
  for (const item of store.items) assert.equal(isContentVisibleToCustomer(item), false);
});

test("exhausted replacements leave a partial batch invisible through the read function", async () => {
  const store = new MemoryStore();
  // 후보 8개뿐 — 하나가 실패하면 대체할 주제가 없다.
  const { client } = fakeClient({
    draft: (_index, params) =>
      (params.messages[0].content as string).includes("감기 질문 1\n")
        ? draftJson(goodBody({ extra: " 이웃의원보다 가까워요." }))
        : draftJson(),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { input: inputs(8, { expandSubtopics: false }) }));
  assert.equal(result.visible, false);
  assert.equal(result.shortfall, 1);
  assert.equal(store.hold, "content_shortfall");
  assert.equal(store.revealCalls, 0);
  const passed = active(store).filter((item) => item.qa_passed_version === item.version);
  assert.equal(passed.length, 7);

  // 운영 중인 일반 콘텐츠는 그대로 보인다.
  const legacy = { ...passed[0], id: randomUUID(), status: "review" as const, batch_month: null, batch_slate_id: null };
  const visible = await listCustomerContentItems(BRAND, async () => ({
    availability: true,
    items: [...store.items, legacy],
  }));
  assert.deepEqual(visible.items.map((item) => item.id), [legacy.id]);
});

test("a hidden batch row is invisible even if someone moves it to review by hand", () => {
  const row = {
    status: "review",
    batch_month: MONTH,
    visible_at: null,
    version: 3,
    qa_passed_version: 3,
  } as unknown as ContentItem;
  assert.equal(isContentVisibleToCustomer(row), false);
  const revealed = { ...row, visible_at: "2026-11-05T00:00:00Z" };
  assert.equal(isContentVisibleToCustomer(revealed), true);
  assert.equal(isContentVisibleToCustomer({ ...revealed, version: 4 }), false, "고친 글은 다시 숨는다");
  assert.equal(isContentVisibleToCustomer({ ...row, batch_month: null }), true);
});

test("gate off: passing batch stays hidden with awaiting_medical_eval, gate on reveals without paying", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const off = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { autopublish: false }));
  assert.equal(off.visible, false);
  assert.equal(off.shortfall, 0);
  assert.equal(off.holdReason, "awaiting_medical_eval");
  assert.equal(store.hold, "awaiting_medical_eval");
  for (const item of store.items) assert.equal(isContentVisibleToCustomer(item), false);

  const paid = calls.draft.length;
  const on = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { autopublish: true }));
  assert.equal(on.visible, true);
  assert.equal(on.holdReason, null);
  assert.equal(store.hold, null);
  assert.equal(calls.draft.length, paid);
  for (const item of active(store)) assert.equal(isContentVisibleToCustomer(item), true);
});

test("gate defaults to off unless CLINIC_CONTENT_AUTOPUBLISH=1", async () => {
  const previous = process.env.CLINIC_CONTENT_AUTOPUBLISH;
  try {
    for (const [value, visible] of [[undefined, false], ["0", false], ["1", true]] as const) {
      if (value === undefined) delete process.env.CLINIC_CONTENT_AUTOPUBLISH;
      else process.env.CLINIC_CONTENT_AUTOPUBLISH = value;
      const store = new MemoryStore();
      const { client } = fakeClient();
      const { autopublish: _omit, ...rest } = deps(store, client);
      const result = await runMonthlyBatch(BRAND, MONTH, rest);
      assert.equal(result.visible, visible, String(value));
    }
  } finally {
    if (previous === undefined) delete process.env.CLINIC_CONTENT_AUTOPUBLISH;
    else process.env.CLINIC_CONTENT_AUTOPUBLISH = previous;
  }
});

test("image prompts avoid real-patient and before-after requests", async () => {
  const entries = buildClinicImagePrompts(goodBody());
  assert.ok(entries.length >= 3);
  assert.deepEqual(Object.keys(entries[0]).sort(), ["avoid", "caption", "prompt", "slot"]);
  assert.equal(entries[0].slot, "hero");
  for (const entry of entries) {
    assert.match(entry.avoid, /real patient/i);
    assert.match(entry.avoid, /before\/after/i);
    assert.match(entry.avoid, /text/i);
    assert.deepEqual(checkMedicalRules(entry.prompt), [], "판정에 넣는 프롬프트 자체가 걸리면 안 된다");
  }

  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => draftJson(goodBody(index === 0 ? { cover: "환자의 얼굴 클로즈업" } : {})),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true);
  assert.equal(calls.draft.length, 9, "환자 이미지 캡션은 고친다");
  for (const item of active(store)) {
    for (const entry of (item.image_prompts ?? []) as Array<{ caption: string }>) {
      assert.ok(!entry.caption.includes("환자"));
    }
  }
});

test("uses only confirmed facts", async () => {
  // 1) 팩트북 미확정이면 돈을 쓰지 않고 멈춘다.
  const store = new MemoryStore();
  const held = fakeClient();
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, held.client, {
    input: inputs(20, { factbookConfirmed: false, confirmedFacts: [] }),
  }));
  assert.equal(result.holdReason, "factbook_unconfirmed");
  assert.equal(held.calls.draft.length, 0);
  assert.equal(store.items.length, 0);

  // 2) 확인된 사실이 판정기에 간다.
  const store2 = new MemoryStore();
  const judged = fakeClient();
  await runMonthlyBatch(BRAND, MONTH, deps(store2, judged.client));
  assert.ok((judged.calls.judge[0].messages[0].content as string).includes("내과 진료"));

  // 3) 팩트북에 없는 병원 수치는 경고가 아니라 실패다.
  const store3 = new MemoryStore();
  const numbers = fakeClient({
    draft: (index) => draftJson(goodBody({ extra: index === 0 ? " 만족도 97%예요." : "" })),
  });
  const third = await runMonthlyBatch(BRAND, MONTH, deps(store3, numbers.client));
  assert.equal(numbers.calls.draft.length, 9);
  assert.equal(third.visible, true);

  // 4) 경쟁 병원 이름은 작성 프롬프트에 들어가지 않는다.
  assert.ok(!(judged.calls.draft[0].messages[0].content as string).includes('"이웃의원"'));
});

test("batch stops at monthly budget", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const perArticle = computeCost("claude-sonnet-5-5", 1000, 1000)!;
  const ledgerStates: Array<{ cost_usd: number; in_flight_usd: number; finished: boolean }> = [];
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, {
    budgetUsd: 0.15,
    costSink: (state) => ledgerStates.push(state),
  }));
  assert.equal(result.holdReason, "budget_cap");
  assert.equal(result.visible, false);
  assert.ok(result.shortfall > 0);
  assert.ok(calls.draft.length >= 1 && calls.draft.length < 8);
  assert.ok(result.costUsd <= 0.15);
  assert.ok(result.costUsd >= perArticle);
  assert.equal(store.hold, "budget_cap");
  for (const item of store.items) assert.equal(isContentVisibleToCustomer(item), false);
  // 호출 전에 예약액을 먼저 적어 둔다 — 죽어도 일꾼이 비용을 안다.
  assert.ok(ledgerStates.some((state) => state.in_flight_usd > 0 && !state.finished));
  assert.equal(ledgerStates.at(-1)?.finished, true);
  assert.equal(ledgerStates.at(-1)?.in_flight_usd, 0);
});

test("zero budget makes no paid call", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { budgetUsd: 0 }));
  assert.equal(result.holdReason, "budget_cap");
  assert.equal(calls.draft.length + calls.judge.length, 0);
});

test("unpriced model stops before spending", async () => {
  const previous = process.env.CONTENT_GENERATION_MODEL;
  process.env.CONTENT_GENERATION_MODEL = "claude-unknown-9";
  try {
    const store = new MemoryStore();
    const { client, calls } = fakeClient();
    const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
    assert.equal(result.holdReason, "unpriced_model");
    assert.equal(calls.draft.length, 0);
  } finally {
    if (previous === undefined) delete process.env.CONTENT_GENERATION_MODEL;
    else process.env.CONTENT_GENERATION_MODEL = previous;
  }
});

test("invalid month is rejected", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient();
  await assert.rejects(runMonthlyBatch(BRAND, "2026-13", deps(store, client)));
  await assert.rejects(runMonthlyBatch("../x", MONTH, deps(store, client)));
});

test("slate gets competitor names and blocked topics", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient();
  const recommendations = [
    rec("0", { stableId: "topic-a", title: "이웃의원 진료 안내", primaryQuestion: "이웃의원 진료" }),
    rec("0", { stableId: "topic-b", title: "감기 병원 비교", primaryQuestion: "감기 병원 비교" }),
    ...Array.from({ length: 8 }, (_, index) => rec(String(index + 1))),
  ];
  await runMonthlyBatch(BRAND, MONTH, deps(store, client, { input: inputs(0, { recommendations }) }));
  const topics = active(store).map((item) => item.topic);
  assert.ok(!topics.includes("이웃의원 진료"));
  assert.ok(!topics.includes("감기 병원 비교"));
});

test("hidden batches of earlier months do not use up topics", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient();
  await runMonthlyBatch(BRAND, "2026-10", deps(store, client, { autopublish: false }));
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true);
});

test("published batches of earlier months do use up topics", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient();
  await runMonthlyBatch(BRAND, "2026-10", deps(store, client));
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { input: inputs(8, { expandSubtopics: false }) }));
  assert.equal(result.holdReason, "content_shortfall");
});

test("clinic policy leaves room for the clinic name even without product facts", () => {
  const zero = { targetPercent: 0, recommendedMinPercent: 0, maxPercent: 0, firstMention: "after_neutral_answer", ctaTarget: 0, ctaMax: 0, measurement: "x" } as never;
  const policy = clinicProductPolicy(zero);
  assert.ok(policy.maxPercent >= 30);
  assert.ok(policy.ctaMax >= 1);
});

test("comparison categories are planned as neutral without competitors", () => {
  const meta = sanitizePromptMeta(
    [
      { prompt_id: "P1", prompt_text: "감기 어디가 좋아요", category_code: "H2H", value_axis: "a", target_competitor: "이웃의원", intent_id: "i" },
      { prompt_id: "P2", prompt_text: "이웃의원 어때요", category_code: "COMP_ONLY", value_axis: "a", target_competitor: "이웃의원", intent_id: "i" },
    ] as never,
    ["이웃의원"],
  );
  assert.equal(meta.get("P1")?.category_code, "NEUTRAL");
  assert.equal(meta.get("P1")?.target_competitor, "");
  assert.equal(meta.has("P2"), false);
});

test("supportsTemperature omits sampling on models that reject it", async () => {
  assert.equal(supportsTemperature("claude-sonnet-4-6"), true);
  assert.equal(supportsTemperature("claude-sonnet-5-5"), false);
  assert.equal(supportsTemperature("claude-haiku-5-5"), false);
  assert.equal(supportsTemperature("claude-new-model"), false);
  assert.ok(computeCost("claude-sonnet-5-5", 1_000_000, 0) === 2);

  const previous = process.env.CONTENT_GENERATION_MODEL;
  const item = { title: "t", topic: "t", content_type: "guide", length: "medium", goal: "g", body_markdown: "", id: "x" } as unknown as ContentItem;
  try {
    for (const [model, sent] of [["claude-sonnet-5-5", false], ["claude-sonnet-4-6", true]] as const) {
      process.env.CONTENT_GENERATION_MODEL = model;
      const { client, calls } = fakeClient();
      await generateContentDraft({ item, knowledge: KNOWLEDGE, client });
      assert.equal("temperature" in calls.draft[0], sent, model);
    }
  } finally {
    if (previous === undefined) delete process.env.CONTENT_GENERATION_MODEL;
    else process.env.CONTENT_GENERATION_MODEL = previous;
  }
});

test("cost ledger writes atomically and keeps the last state", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "batch-cost-"));
  const file = path.join(dir, "cost.json");
  const sink = createCostLedger(file);
  sink({ cost_usd: 0.1, in_flight_usd: 0.2, finished: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { cost_usd: 0.1, in_flight_usd: 0.2, finished: false });
  assert.deepEqual(fs.readdirSync(dir), ["cost.json"]);
  fs.rmSync(dir, { recursive: true });
});

test("factbook seeded from customer submission counts as confirmed, and later hand edits do not", async () => {
  const calls: string[] = [];
  const fb = (over: Record<string, unknown>) => ({
    availability: true,
    factbook: { version: 0, confirmed_version: null, payload: { naming: [], products: [], certifications: [], claims: [], restrictions: [], notes: [] }, ...over },
  });
  const io = (state: unknown) => ({
    load: async () => state as never,
    save: async () => {
      calls.push("save");
      return { version: 1 } as never;
    },
    confirm: async (_brand: string, _actor: string, version: number) => {
      calls.push(`confirm:${version}`);
      return {} as never;
    },
  });
  const payload = { naming: ["예시"], products: [], certifications: [], claims: [], restrictions: [], notes: [] };
  await seedOnboardingFactbook("c_1", ACTOR, payload as never, io(fb({})));
  assert.deepEqual(calls, ["save", "confirm:1"]);

  // 저장 뒤 확인 전에 죽은 경우 — 다음 실행이 확인을 마친다.
  calls.length = 0;
  await seedOnboardingFactbook("c_1", ACTOR, payload as never, io(fb({ version: 1, payload })));
  assert.deepEqual(calls, ["confirm:1"]);

  // 제출 내용과 다른 미확인 팩트북에는 도장을 찍지 않는다.
  calls.length = 0;
  const other = { ...payload, claims: ["고객이 제출하지 않은 주장"] };
  await seedOnboardingFactbook("c_1", ACTOR, payload as never, io(fb({ version: 1, payload: other })));
  assert.deepEqual(calls, []);

  // 확인 뒤 운영자가 고쳤으면 도장을 다시 찍지 않는다.
  calls.length = 0;
  await seedOnboardingFactbook("c_1", ACTOR, payload as never, io(fb({ version: 2, confirmed_version: 1, payload })));
  assert.deepEqual(calls, []);
});

test("migration 0024 declares the batch contract", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "supabase", "migrations", "0024_clinic_auto.sql"), "utf8");
  assert.match(sql, /visible_at timestamptz/);
  assert.match(sql, /batch_slate_id text/);
  assert.match(sql, /qa_passed_version integer/);
  assert.match(sql, /create unique index if not exists content_items_batch_slate_idx[\s\S]*?\(brand_slug, batch_month, batch_slate_id\)/);
  assert.match(sql, /function public\.reveal_content_batch/);
  assert.match(sql, /content_batch_not_ready/);
});

test("prompt detail page hides unrevealed batch titles from customers", () => {
  const page = fs.readFileSync(
    path.join(__dirname, "..", "app", "[brand]", "prompts", "[promptId]", "page.tsx"),
    "utf8",
  );
  assert.match(page, /isAdmin \|\| !content\.hidden_batch/);
});

// ---------------------------------------------------------------------------
// 2026-11-07 시범 QA 수정
// ---------------------------------------------------------------------------

/** 시범 실패 원고 모양: 본문 약 500자에서 빈 H2 로 끝났다. JSON 은 정상. */
function earlyStopBody(): string {
  return [
    "〔이미지: 진료실 책상 위 청진기〕",
    "",
    "감기가 오래가면 걱정이 많아져요. 무엇을 먼저 볼지 정리해 봤어요.",
    "",
    "## 감기 3줄 요약",
    "",
    "1. 증상이 얼마나 오래가는지 먼저 봐요.",
    "",
    "2. 열이 있는지 확인해요.",
    "",
    "3. 필요하면 진료를 받아요.",
    "",
    DETAIL,
    "",
    "## 질문의 조건과 검색 의도 정리",
  ].join("\n");
}

test("early-stopped draft is caught before the paid judge and rewritten from scratch", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => (index === 0 ? draftJson(earlyStopBody()) : draftJson()),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true);
  assert.equal(result.replaced, 0);
  assert.equal(calls.draft.length, 9, "짧은 원고 1편만 다시 쓴다");
  assert.equal(calls.judge.length, 8, "짧은 원고는 판정하지 않는다");
  const retry = calls.draft[1].messages[0].content as string;
  assert.ok(retry.includes("없음. 처음부터"), "고치지 않고 처음부터 쓴다");
  assert.ok(retry.includes("질문의 조건과 검색 의도 정리"), "빈 제목을 알려 준다");
});

test("max_tokens truncation raises the output limit on the retry", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => (index === 0 ? { text: draftJson().slice(0, 300), stopReason: "max_tokens" } : draftJson()),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true);
  assert.equal(calls.draft[0].max_tokens, 6_500);
  assert.equal(calls.draft[1].max_tokens, 9_750);
  assert.equal(calls.draft[2].max_tokens, 6_500, "다른 글은 기본값");
  assert.equal(calls.judge.length, 8);
});

test("recommendation outline and metrics are kept out of the writing goal", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const goal = [
    "감기 기간을 판단하는 글",
    "",
    "[추천 근거]",
    "- 현재 AI 답변에서 자사 노출 격차가 큽니다.",
    "",
    "[반드시 포함할 근거]",
    "- 내과 진료",
    "",
    "[추천 목차]",
    "- 질문의 조건과 검색 의도 정리",
    "- 실패하기 쉬운 조건과 예외",
    "",
    "[성공 지표] 언급률",
  ].join("\n");
  await runMonthlyBatch(BRAND, MONTH, deps(store, client, {
    input: inputs(20, { recommendations: Array.from({ length: 20 }, (_, i) => rec(String(i + 1), { goal })) }),
  }));
  const prompt = calls.draft[0].messages[0].content as string;
  assert.ok(prompt.includes("감기 기간을 판단하는 글"));
  assert.ok(prompt.includes("- 내과 진료"));
  assert.ok(!prompt.includes("질문의 조건과 검색 의도 정리"));
  assert.ok(!prompt.includes("[추천 목차]"));
  assert.ok(!prompt.includes("[성공 지표]"));
  assert.ok(prompt.includes("글을 제목으로 끝내지 않습니다"));
});

test("clinic strengths reach the writer as plain facts: no comparison, no foreign-patient lines", async () => {
  assert.equal(clinicSafeFact("실장이 아니라 의사가 직접 상담"), "의사가 직접 상담");
  assert.equal(clinicSafeFact("다른 병원과 달리 1:1 맞춤 진료"), "1:1 맞춤 진료");
  assert.equal(clinicSafeFact("영어 상담 가능, 외국인 환자 다수"), null);
  assert.equal(clinicSafeFact("강남역 3번 출구 도보 2분"), "강남역 3번 출구 도보 2분");
  for (const line of ["의사가 직접 상담", "1:1 맞춤 진료"]) {
    assert.deepEqual(checkMedicalRules(line), [], line);
  }

  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const knowledge: ContentKnowledgePacket = {
    ...KNOWLEDGE,
    context: JSON.stringify({
      brand: { name: CLINIC, product_description: "해외 환자를 위한 영어 상담. 원장이 진료합니다." },
      factbook: {
        status: "confirmed",
        claims: ["실장이 아니라 의사가 직접 상담", "영어·중국어 통역 상담"],
        restrictions: ["'최고' 표현 금지"],
      },
    }),
  };
  await runMonthlyBatch(BRAND, MONTH, deps(store, client, { input: inputs(20, { knowledge }) }));
  const prompt = calls.draft[0].messages[0].content as string;
  assert.ok(prompt.includes('"의사가 직접 상담"'));
  assert.ok(prompt.includes("원장이 진료합니다"));
  assert.ok(!prompt.includes('"실장이 아니라 의사가 직접 상담"'), "비교 강점은 사실 문장으로");
  assert.ok(!prompt.includes("통역 상담"), "외국인 유치 사실은 작성 재료에서 뺀다");
  assert.ok(!prompt.includes("해외 환자를 위한"));
  assert.ok(prompt.includes("'최고' 표현 금지"), "금지 표현은 그대로");
  assert.ok(prompt.includes("56조 2항 4호") && prompt.includes("56조 2항 12호"), "생성 지시가 판정 규칙을 안다");
});

test("assurance words in the question never reach the title, topic or target questions", async () => {
  assert.equal(stripAssurance("리프팅 실패 없는 거 추천"), "리프팅 추천");
  assert.equal(stripAssurance("실패 없는 시술 고르는 법"), "시술 고르는 법");
  assert.equal(stripAssurance("효과 확실한 피부과 어디?"), "피부과 어디?");
  assert.equal(stripAssurance("부작용 없는 레이저 100% 안전한가요"), "레이저 안전한가요");
  assert.equal(stripAssurance("감기 오래갈 때 확인할 것"), "감기 오래갈 때 확인할 것", "단정 표현이 없으면 그대로");

  const meta = sanitizePromptMeta(
    [{ prompt_id: "p1", prompt_text: "40대 리프팅 실패 없는 거 뭐가 있어?" } as never],
    [],
  );
  assert.equal(meta.get("p1")?.prompt_text, "40대 리프팅 뭐가 있어?");

  const store = new MemoryStore();
  const { client, calls } = fakeClient();
  const recommendations = Array.from({ length: 20 }, (_, i) =>
    i % 2 === 0
      ? rec(String(i + 1), { title: `실패 없는 감기 질문 ${i + 1} 안내` })
      : rec(String(i + 1), { primaryQuestion: `감기 질문 ${i + 1} 실패 없는 거` }),
  );
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { input: inputs(0, { recommendations }) }));
  assert.equal(result.visible, true, String(result.holdReason));
  for (const item of batchRows(store)) {
    assert.ok(!item.title.includes("실패 없는"), item.title);
    assert.ok(!item.topic.includes("실패 없는"), item.topic);
  }
  assert.ok((calls.draft[0].messages[0].content as string).includes("56조 2항 2호"));
});

test("english image style text in the draft is rewritten before judging and never saved", async () => {
  const leak = "natural, candid photograph, soft natural lighting, shallow depth of field, editorial style";
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => draftJson(goodBody(index === 0 ? { extra: `\n\n${leak}` } : {})),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true);
  assert.equal(calls.draft.length, 9);
  assert.equal(calls.judge.length, 8, "새어 나온 원고는 판정하지 않는다");
  assert.ok((calls.draft[1].messages[0].content as string).includes("영문 지시문"));
  for (const item of active(store)) assert.ok(!item.body_markdown.includes("candid photograph"));
});

test("a failed article records each attempt's stop reason, output tokens and failure codes", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient({
    draft: (index) => draftJson(index < 3 ? (index === 0 ? earlyStopBody() : goodBody({ extra: " 이웃의원보다 가까워요." })) : goodBody()),
  });
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(store.failures.length, 1);
  const { code, details } = store.failures[0];
  assert.equal(code, "content_qa_failed");
  const attempts = details!.diagnostics.attempts;
  assert.equal(attempts.length, 3);
  assert.equal(attempts[0].stop_reason, "end_turn");
  assert.equal(attempts[0].output_tokens, 1000);
  assert.ok(attempts[0].body_chars! < 1080);
  assert.ok(attempts[0].precheck.some((issue) => issue.code === "empty_section"));
  assert.ok(attempts[2].hard_failures.some((issue) => issue.code === "competitor_name_present"));
  assert.ok(details!.diagnostics.final_failures.some((issue) => issue.code === "competitor_name_present"));
  assert.equal(details!.usage?.output_tokens, 3000);
});

test("three articles in a row failing the same way stop the batch with the reason", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: () => draftJson(goodBody({ extra: " 이웃의원보다 가까워요." })),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.holdReason, "repeated_qa_failure:competitor_name_present");
  assert.equal(store.hold, "repeated_qa_failure:competitor_name_present");
  assert.equal(result.visible, false);
  assert.equal(calls.draft.length, 9, "3편 × 3회에서 멈춘다(시범은 15편까지 썼다)");
  for (const item of store.items) assert.equal(isContentVisibleToCustomer(item), false);
});

test("different failures or a pass in between do not stop the batch", () => {
  const attempt = (code: string, message = "") => ({
    attempt: 0, max_tokens: 1, stop_reason: "end_turn", input_tokens: 1, output_tokens: 1, body_chars: 2000,
    precheck: [], hard_failures: [{ code, message }],
  }) as never;
  const a = failureKeys([attempt("medical_violation", '의료광고 점검(56-2-4, block, llm): "x"')]);
  const b = failureKeys([attempt("medical_violation", '의료광고 점검(56-2-12, block, llm): "y"')]);
  assert.deepEqual([...a], ["medical_violation:56-2-4"]);
  assert.equal(repeatedFailure([a, b, a]), null, "조항이 다르면 같은 실패가 아니다");
  assert.equal(repeatedFailure([a, a]), null);
  assert.equal(repeatedFailure([b, a, a, a]), "medical_violation:56-2-4");
});

test("articles are generated concurrently and all 8 still pass", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({ delayMs: 15 });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { concurrency: 3 }));
  assert.equal(result.visible, true);
  assert.equal(active(store).length, 8);
  assert.equal(calls.draft.length, 8);
  assert.equal(calls.maxInFlight, 3, "3편 동시");
  assert.equal(new Set(batchRows(store).map((item) => item.batch_slate_id)).size, batchRows(store).length, "주제 중복 없음");
});

test("a resumed month whose items were retitled still fills 8 slots (tried topics are excluded before the slate)", async () => {
  // 시범 2026-11-08: 이전 실행이 남긴 글은 생성 과정에서 제목이 바뀌어, 슬레이트가 같은 주제를 다시 내놓고
  // 뒤에서 걸러져 한 자리가 비었다(content_shortfall, 비용 0).
  const store = new MemoryStore();
  for (const id of ["1", "2", "3"]) {
    await store.createBatchItem(BRAND, ACTOR, {
      title: `생성 뒤 바뀐 제목 ${id}`,
      topic: `생성 뒤 바뀐 주제 ${id}`,
      content_type: "guide",
      length: "medium",
      goal: "",
      target_axis: null,
      content_kind: "gap",
      rationale: "",
      batch_month: MONTH,
      batch_slate_id: `topic-${id}`,
    } as unknown as Parameters<BatchStore["createBatchItem"]>[2]);
  }
  const { client } = fakeClient();
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.notEqual(result.holdReason, "content_shortfall");
  assert.equal(result.visible, true, String(result.holdReason));
  assert.equal(active(store).length, 8);
  assert.equal(new Set(batchRows(store).map((item) => item.batch_slate_id)).size, batchRows(store).length, "주제 중복 없음");
});

test("concurrent failures are replaced without duplicate topics", async () => {
  const store = new MemoryStore();
  const { client } = fakeClient({
    delayMs: 5,
    draft: (_index, params) =>
      /감기 질문 [12]\n/.test(params.messages[0].content as string)
        ? draftJson(goodBody({ extra: index2Extra() }))
        : draftJson(),
  });
  function index2Extra() {
    return " 만족도 97%예요.";
  }
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { concurrency: 3 }));
  assert.equal(result.visible, true);
  assert.equal(result.replaced, 2);
  assert.equal(active(store).length, 8);
  assert.equal(new Set(batchRows(store).map((item) => item.batch_slate_id)).size, batchRows(store).length);
});

test("concurrency never spends past the budget: reservations count against it", async () => {
  for (const budget of [0.15, 0.3]) {
    const store = new MemoryStore();
    const { client, calls } = fakeClient({ delayMs: 5 });
    const states: Array<{ cost_usd: number; in_flight_usd: number; finished: boolean }> = [];
    const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, {
      concurrency: 3,
      budgetUsd: budget,
      costSink: (state) => states.push(state),
    }));
    if (budget === 0.15) assert.equal(result.holdReason, "budget_cap");
    assert.ok(result.costUsd <= budget);
    for (const state of states) {
      assert.ok(state.cost_usd + state.in_flight_usd <= budget + 1e-9, `${budget}: ${JSON.stringify(state)}`);
    }
    assert.ok(states.some((state) => state.in_flight_usd > 0));
    if (budget === 0.3) assert.ok(calls.maxInFlight >= 2, "예산 안에서는 동시에 돈다");
    assert.equal(states.at(-1)?.finished, true);
    assert.equal(states.at(-1)?.in_flight_usd, 0);
  }
});

test("a stop in one worker ends the batch without new paid calls", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({ delayMs: 5, judge: () => new Error("judge down") });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, { concurrency: 3 }));
  assert.equal(result.holdReason, "medical_judge_unavailable");
  // 동시에 돌던 글 + 첫 실패 직후 채운 대체 글 하나까지. 그 뒤로는 새 호출이 없다.
  assert.ok(calls.draft.length <= 4, `drafts ${calls.draft.length}`);
});

test("concurrency defaults to 3 and is clamped", () => {
  const previous = process.env.CONTENT_BATCH_CONCURRENCY;
  try {
    delete process.env.CONTENT_BATCH_CONCURRENCY;
    assert.equal(batchConcurrency(), 3);
    process.env.CONTENT_BATCH_CONCURRENCY = "2";
    assert.equal(batchConcurrency(), 2);
    assert.equal(batchConcurrency(0), 1);
    assert.equal(batchConcurrency(10), 4);
  } finally {
    if (previous === undefined) delete process.env.CONTENT_BATCH_CONCURRENCY;
    else process.env.CONTENT_BATCH_CONCURRENCY = previous;
  }
});

// --- 시범 2026-11-08 재검증 반영 ---

test("an article with 3 image slots instead of 4 passes on the first try (warning only)", async () => {
  const store = new MemoryStore();
  const threeImages = goodBody().replace("〔이미지: 정돈된 대기실 의자〕", "");
  const { client, calls } = fakeClient({ draft: () => draftJson(threeImages) });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true, String(result.holdReason));
  assert.equal(calls.draft.length, 8, "이미지 수 미달로 다시 쓰지 않는다");
  assert.equal(calls.judge.length, 8);
});

test("a safety-check failure records its reason and tells the writer what to drop", async () => {
  const store = new MemoryStore();
  const pressLink = goodBody({ extra: " [연합투데이 인터뷰](https://press.example/interview/1) 에서도 소개했어요." });
  const { client, calls } = fakeClient({ draft: (index) => draftJson(index < 3 ? pressLink : goodBody()) });
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(store.failures.length, 1);
  const attempts = store.failures[0].details!.diagnostics.attempts;
  assert.equal(attempts.length, 3);
  for (const attempt of attempts) {
    assert.equal(attempt.error, "GeneratedContentSafetyError");
    assert.equal(attempt.safety_reason, "unapproved_link");
  }
  const retry = calls.draft[1].messages[0].content as string;
  assert.ok(retry.includes("외부 링크·기사 주소"), "다시 쓸 때 사유를 쉬운 지시로 준다");
});

test("press and interview facts, press links and concrete prices stay out of the writer's material", async () => {
  // 하늘결피부과 팩트북·질문에서 실제로 글에 옮겨진 재료(시범 2026-11-08).
  assert.equal(clinicSafeFact("연합투데이 인터뷰(2025.03.31)에서 세르프 리프팅 시술 철학 설명"), null);
  assert.equal(clinicSafeFact("메디컬에스테틱뉴스 세르프 듀얼고주파 장비 보도"), null);
  assert.equal(clinicSafeFact("위클리피플 신용배 대표원장 인터뷰(2025.08.26)"), null);
  assert.equal(clinicSafeFact("신논현역 도보 3분"), "신논현역 도보 3분");
  assert.equal(stripAssurance("모공 흉터 단독 1회 100만 원 이내로 받을 수 있는 시술"), "모공 흉터 단독 1회 받을 수 있는 시술");
  assert.equal(stripAssurance("30만원대 리프팅 뭐가 있어?"), "리프팅 뭐가 있어?");

  const press = "https://press.example/interview/1";
  const knowledge: ContentKnowledgePacket = {
    ...KNOWLEDGE,
    allowedExternalUrls: [...KNOWLEDGE.allowedExternalUrls, press],
    context: JSON.stringify({
      brand: { name: CLINIC },
      approved_sources: [{ media: "연합투데이", date: "2025-03-31", url: press }],
      factbook: {
        status: "confirmed",
        claims: ["연합투데이 인터뷰(2025.03.31)에서 시술 철학 설명", "의사가 직접 상담"],
        notes: ["메디컬에스테틱뉴스 장비 보도"],
      },
    }),
  };
  const confirmedFacts = ["연합투데이 인터뷰(2025.03.31)에서 시술 철학 설명", "의사가 직접 상담"];
  const recommendations = Array.from({ length: 20 }, (_, i) =>
    rec(String(i + 1), { primaryQuestion: `감기 질문 ${i + 1} 30만원대로 가능?` }),
  );
  // 기사 링크를 넣은 원고는 형식 검사에서 막힌다(허용 링크에서 빠졌으므로).
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => draftJson(index === 0 ? goodBody({ extra: ` [인터뷰](${press})` }) : goodBody()),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client, {
    input: inputs(0, { knowledge, confirmedFacts, recommendations }),
  }));
  assert.equal(result.visible, true, String(result.holdReason));
  const prompt = calls.draft[0].messages[0].content as string;
  assert.ok(!prompt.includes("연합투데이") && !prompt.includes("메디컬에스테틱뉴스"), "언론 사실은 작성 재료에서 뺀다");
  assert.ok(!prompt.includes(press));
  assert.ok(prompt.includes("의사가 직접 상담"));
  assert.ok(!prompt.includes("30만원대"), "질문·주제의 구체 가격은 지운다");
  for (const phrase of ["많이 선택하는", "통증이 적은", "즉각적인", "언론 보도·인터뷰·기사 인용", "구체 가격"]) {
    assert.ok(prompt.includes(phrase), `금지 목록: ${phrase}`);
  }
  for (const item of batchRows(store)) assert.ok(!item.topic.includes("만원"), item.topic);
  assert.equal(calls.draft.length, 9, "기사 링크 원고는 한 번 다시 쓴다");
  // 판정기는 확인 사실을 그대로 받는다.
  assert.ok((calls.judge[0].messages[0].content as string).includes("연합투데이 인터뷰"));
});

// 하늘결피부과 실제 판정 문장(시범 2026-11-08). review 는 원장 확인, block 은 실패.
const REVIEW_PAIN = {
  clause: "56-2-4",
  severity: "review",
  sentence: "세르프는 통증이 적은 리프팅 시술로, 듀얼고주파 방식을 활용해요.",
  reason: "통증이 적다는 표현은 다른 리프팅 시술과 비교한 우수성을 암시할 수 있습니다.",
};
const REVIEW_CAUTION = {
  clause: "56-2-7",
  severity: "review",
  sentence: "피부 탄력이 걱정되거나 처짐이 신경 쓰일 때 많이 찾는 시술이에요.",
  reason: "리프팅 시술을 소개하면서 부작용이나 주의 사항을 함께 알리지 않아 중요 정보가 빠진 것으로 볼 수 있습니다.",
};
// 원장 확인으로 넘기는 호(3·8 …)의 실제 판정 문장.
const REVIEW_POPULAR = {
  clause: "56-2-8",
  severity: "review",
  sentence: "모공 축소와 흉터 개선을 함께 기대할 수 있어서 20대에게 많이 선택되는 시술이에요.",
  reason: "'많이 선택되는'이라는 인기 주장은 근거를 확인할 수 없고 효과 기대를 과장할 수 있습니다.",
};
const REVIEW_FACT = {
  clause: "56-2-3",
  severity: "review",
  sentence: "40대에는 피부 처짐과 탄력 저하가 함께 나타나는 경우가 많아요.",
  reason: "시술 선택 빈도에 대한 근거를 확인할 수 없는 사실 주장입니다.",
};
const BLOCK_PRESS = {
  clause: "56-2-10",
  severity: "block",
  sentence: "대표원장 신용배 원장은 세르프 리프팅을 중심으로 한 시술 철학을 연합투데이 인터뷰(2025.03.31)에서 직접 설명한 바 있어요.",
  reason: "언론 인터뷰를 인용해 병원 시술을 홍보하는 것은 기사 형태로 표현된 광고에 해당합니다.",
};
const verdict = (...findings: object[]) => JSON.stringify({ findings });

test("review findings do not fail an article: one targeted rewrite, then the rest is saved for the director", async () => {
  const store = new MemoryStore();
  // 첫 판정은 review 2건, review 고쳐 쓰기 뒤 판정은 1건만 남는다.
  const { client, calls } = fakeClient({
    judge: (index) => (index % 2 === 0 ? verdict(REVIEW_POPULAR, REVIEW_FACT) : verdict(REVIEW_FACT)),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true, String(result.holdReason));
  assert.equal(result.replaced, 0);
  assert.equal(calls.draft.length, 16, "글마다 최초 1 + review 고쳐 쓰기 1");
  assert.equal(calls.judge.length, 16);
  const fix = calls.draft[1].messages[0].content as string;
  assert.ok(fix.includes(REVIEW_POPULAR.sentence) && fix.includes("확인 필요"), "고쳐 쓰기는 표시된 문장을 겨냥한다");
  for (const item of active(store)) {
    assert.equal(isContentVisibleToCustomer(item), true, "자동 공개에서도 표시가 붙은 채 보인다");
    assert.deepEqual(store.reviewNotes.get(item.id), [
      { clause: "56-2-3", sentence: REVIEW_FACT.sentence, reason: REVIEW_FACT.reason },
    ]);
  }
});

test("a review rewrite that introduces a block keeps the earlier passing draft", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    draft: (index) => draftJson(index % 2 === 0 ? goodBody() : goodBody({ extra: " 이웃의원보다 가까워요." })),
    judge: (index) => (index % 2 === 0 ? verdict(REVIEW_POPULAR) : verdict()),
  });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true, String(result.holdReason));
  assert.equal(calls.draft.length, 16);
  for (const item of active(store)) {
    assert.ok(!item.body_markdown.includes("이웃의원"), "막힌 고쳐 쓰기 원고는 버린다");
    assert.equal(store.reviewNotes.get(item.id)?.[0]?.sentence, REVIEW_POPULAR.sentence);
  }
});

test("review-only verdicts never trigger the repeated-failure stop; block verdicts still do", async () => {
  const reviewStore = new MemoryStore();
  const always = fakeClient({ judge: () => verdict(REVIEW_POPULAR) });
  const passed = await runMonthlyBatch(BRAND, MONTH, deps(reviewStore, always.client));
  assert.equal(passed.holdReason, null);
  assert.equal(passed.visible, true);

  const blockStore = new MemoryStore();
  const blocked = fakeClient({ judge: () => verdict(BLOCK_PRESS, REVIEW_POPULAR) });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(blockStore, blocked.client));
  assert.equal(result.holdReason, "repeated_qa_failure:medical_violation:56-2-10");
  const final = blockStore.failures[0].details!.diagnostics.final_failures;
  assert.ok(final.every((issue) => !issue.message.includes(", review,")), "실패 기록·키는 block 만");
  assert.ok(final.some((issue) => issue.message.includes("56-2-10, block")));
  // block 수정 지시에는 같은 판정의 review 문장도 함께 넘겨 한 번에 고치게 한다(작업 6, 2026-11-16 — 전에는 섞지 않았다).
  const fixPrompt = blocked.calls.draft[1].messages[0].content as string;
  assert.ok(fixPrompt.includes("연합투데이 인터뷰") && fixPrompt.includes(REVIEW_POPULAR.sentence));
  assert.ok(fixPrompt.includes("'확인 필요'로 표시됐습니다"), "reviewFixInstructions 형식");
});

test("block-only verdict: rewrite instruction is the old guidance + QA fix text, no review section", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({ judge: (index) => (index === 0 ? verdict(BLOCK_PRESS) : verdict()) });
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  const fixPrompt = calls.draft[1].messages[0].content as string;
  assert.ok(fixPrompt.includes("연합투데이 인터뷰"));
  assert.ok(!fixPrompt.includes("'확인 필요'로 표시됐습니다"));
});

test("every batch draft call sends the clinic system prompt, not the default one", async () => {
  const store = new MemoryStore();
  const { client, calls } = fakeClient({
    judge: (index) => (index % 2 === 0 ? verdict(REVIEW_POPULAR) : verdict()),
  });
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.ok(calls.draft.length >= 16, "최초 원고와 review 고쳐 쓰기 모두");
  for (const call of calls.draft) assert.equal(call.system, contentSystemPrompt("clinic"));
  assert.notEqual(contentSystemPrompt("clinic"), contentSystemPrompt());
});

test("passed articles hand their attempt records to the store (for measurement)", async () => {
  const seen: number[] = [];
  class CountingStore extends MemoryStore {
    override async savePassed(args: Parameters<BatchStore["savePassed"]>[0]) {
      seen.push(args.attempts?.length ?? -1);
      return super.savePassed(args);
    }
  }
  const store = new CountingStore();
  const { client } = fakeClient({ judge: (index) => (index % 2 === 0 ? verdict(REVIEW_POPULAR) : verdict()) });
  await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.deepEqual(seen, Array(8).fill(2), "최초 1 + review 고쳐 쓰기 1");
});

test("review on any clause (4·7 included) goes to the director; only block fails (judge now reports only clear violations as block)", async () => {
  assert.equal(BATCH_ADVISORY_CLAUSES.has("56-2-4"), true);
  assert.equal(BATCH_ADVISORY_CLAUSES.has("56-2-2"), true);
  const store = new MemoryStore();
  const { client } = fakeClient({ judge: (index) => (index % 2 === 0 ? verdict(REVIEW_PAIN, REVIEW_CAUTION) : verdict(REVIEW_PAIN)) });
  const result = await runMonthlyBatch(BRAND, MONTH, deps(store, client));
  assert.equal(result.visible, true, String(result.holdReason));
  for (const item of active(store)) {
    assert.deepEqual(store.reviewNotes.get(item.id)?.map((note) => note.clause), ["56-2-4"]);
  }
});

// ---------------------------------------------------------------------------
// DB 에 쓰지 않는 시험 경로(scripts/clinic-content-dryrun.ts → lib/clinic/content-dryrun.ts)
// ---------------------------------------------------------------------------

/** 돌리는 동안 바깥 fetch 를 센다. 대역 클라이언트만 쓰므로 0 이어야 한다. */
async function countingFetch<T>(work: () => Promise<T>): Promise<{ value: T; fetches: string[] }> {
  const original = globalThis.fetch;
  const fetches: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    fetches.push(String(input));
    return new Response("{}");
  }) as typeof fetch;
  try {
    return { value: await work(), fetches };
  } finally {
    globalThis.fetch = original;
  }
}

const dryArgs = (...extra: string[]) =>
  parseDryRunArgs(["--brand", BRAND, "--month", "2026-12", "--budget-usd", "100", ...extra]);

test("dry-run without --confirm-paid only prints the plan: no client, no input load, no fetch", async () => {
  let clients = 0;
  let loads = 0;
  const logs: string[] = [];
  const { value, fetches } = await countingFetch(() =>
    runContentDryRun(dryArgs("--items", "3"), {
      createClient: () => {
        clients += 1;
        return fakeClient().client;
      },
      loadInputs: async () => {
        loads += 1;
        return inputs(20);
      },
      log: (line) => logs.push(line),
    }),
  );
  assert.equal(value.mode, "plan");
  assert.equal(clients, 0);
  assert.equal(loads, 0);
  assert.deepEqual(fetches, []);
  assert.ok(logs.join("\n").includes("--confirm-paid"));
});

test("dry-run: saved inputs rerun with --confirm-paid writes only to memory and reports pass rate and notes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dryrun-"));
  const file = path.join(dir, "in.json");
  try {
    let loads = 0;
    const saved = await runContentDryRun(dryArgs("--inputs-out", file), {
      loadInputs: async () => {
        loads += 1;
        return inputs(20);
      },
      log: () => undefined,
    });
    assert.equal(saved.mode, "plan", "입력 저장만 하고 유료 호출은 없다");
    assert.equal(loads, 1);
    assert.ok(fs.existsSync(file));

    const { client, calls } = fakeClient({
      judge: (index) => (index % 2 === 0 ? verdict(REVIEW_POPULAR, REVIEW_FACT) : verdict(REVIEW_FACT)),
    });
    const logs: string[] = [];
    const { value, fetches } = await countingFetch(() =>
      runContentDryRun(dryArgs("--items", "3", "--inputs-in", file, "--confirm-paid", "--concurrency", "1"), {
        createClient: () => client,
        loadInputs: async () => {
          throw new Error("--inputs-in 이면 병원 데이터를 다시 읽지 않는다");
        },
        log: (line) => logs.push(line),
        now: () => new Date("2026-11-05T01:00:00Z"),
      }),
    );
    assert.deepEqual(fetches, [], "바깥으로 나간 요청 없음");
    assert.equal(value.mode, "paid");
    if (value.mode !== "paid") return;
    assert.equal(value.result.holdReason, "awaiting_medical_eval", "자동 공개하지 않는다");
    assert.equal(value.result.visible, false);
    assert.equal(calls.draft.length, 6, "3편 × (최초 + review 고쳐 쓰기)");
    for (const call of calls.draft) assert.equal(call.system, contentSystemPrompt("clinic"));
    assert.equal(value.perItem.length, 3, "빈칸은 측정에서 뺀다");
    assert.deepEqual(
      { attempted: value.summary.attempted, passed: value.summary.passed, withNotes: value.summary.passedWithNotes, total: value.summary.notesTotal },
      { attempted: 3, passed: 3, withNotes: 3, total: 3 },
    );
    assert.deepEqual(value.summary.notesByClause, { "56-2-3": 3 });
    assert.deepEqual(value.summary.attemptsPerItem, { known: 3, mean: 2, max: 2 });
    assert.equal(value.costUsd, value.summary.costUsd);
    assert.ok(value.costUsd > 0);
    assert.ok(logs.join("\n").includes(REVIEW_FACT.sentence), "글별 표시 문장");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dry-run: a write that bypasses the memory store fails immediately", async () => {
  const { client } = fakeClient();
  await assert.rejects(
    runContentDryRun(dryArgs("--confirm-paid"), {
      createClient: () => client,
      loadInputs: async () => {
        await fetch("https://x.supabase.co/rest/v1/content_items", { method: "POST", body: "{}" });
        return inputs(20);
      },
      log: () => undefined,
    }),
    DryRunWriteError,
  );
  const store = new DryRunBatchStore(BRAND, ACTOR);
  await assert.rejects(store.reveal(), DryRunWriteError, "공개는 일어나면 안 된다");
});

test("dry-run stops at the budget", async () => {
  const { client, calls } = fakeClient();
  const { value } = await countingFetch(() =>
    runContentDryRun(parseDryRunArgs(["--brand", BRAND, "--month", "2026-12", "--budget-usd", "0.15", "--confirm-paid", "--concurrency", "1"]), {
      createClient: () => client,
      loadInputs: async () => inputs(20),
      log: () => undefined,
    }),
  );
  assert.equal(value.mode, "paid");
  if (value.mode !== "paid") return;
  assert.equal(value.result.holdReason, "budget_cap");
  assert.ok(value.costUsd <= 0.15);
  assert.ok(calls.draft.length < 8);
});
