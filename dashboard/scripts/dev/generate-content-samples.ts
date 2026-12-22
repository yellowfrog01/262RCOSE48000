/**
 * 콘텐츠 품질 평가용 샘플 생성 — v2 체인(전략→기획→본문→QA)을 라우트와
 * 동일한 순서로 로컬에서 태운다. DB에는 아무것도 쓰지 않는다.
 *
 * 샘플 구성:
 *   A: NEUTRAL + 보편 축(value), 팩트북 미확정 "실제 상태" → 제품 언급 0% 가드
 *   B: BRAND_ONLY + value 축, 시뮬레이션 팩트북 확정 → 목표 38% 정책
 *   C: H2H(vs 현대해상) + value 축, 시뮬레이션 확정 → comparison·목표 35%
 *
 * 실행: cd dashboard && npx tsx scripts/dev/generate-content-samples.ts
 */
import fs from "node:fs";
import path from "node:path";

for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}

const BRAND = "sample_insurer";
const OUT_DIR = path.resolve("..", "brands", BRAND, "content_samples_20260729");

// 시뮬레이션 팩트북 — 공개적으로 확인 가능한 보수적 사실만. 데모용, 발행 금지.
const SIM_FACTBOOK = {
  status: "confirmed",
  naming: [
    "브랜드 정식 명칭은 '가상화재' (법인명 가상화재해상보험 주식회사)",
    "자동차보험 온라인 채널 명칭은 '가상화재 다이렉트'",
  ],
  products: [
    "자동차보험·운전자보험·실손의료비보험 등 개인 손해보험 상품을 판매",
    "자동차보험은 설계사 채널과 온라인 다이렉트 채널에서 모두 가입 가능",
    "긴급출동 서비스 '가상카' 운영 — 견인, 배터리 충전, 타이어 교체, 잠금장치 해제, 비상 급유 등 지원",
  ],
  certifications: [],
  claims: [
    "다이렉트 채널은 설계사 대면 없이 온라인으로 견적 확인과 가입이 가능하다고 안내할 수 있다",
    "전국 단위 사고 출동·보상 조직을 운영한다고 안내할 수 있다",
  ],
  restrictions: [
    "'최저가', '업계 1위', '가장 저렴' 등 비교 우위 단정 표현 금지",
    "'무조건 보장', '전액 보장' 표현 금지",
    "구체 보험료 금액은 개인별로 다르므로 특정 금액을 확정적으로 제시하지 않는다",
  ],
  notes: ["시뮬레이션 팩트북 — 콘텐츠 품질 평가 데모용"],
};

async function main() {
  const { loadContentKnowledge } = await import("../../lib/content/knowledge");
  const { getValueAxes } = await import("../../lib/value-axes");
  const { resolveValueAxes } = await import("../../lib/value-axes/contracts");
  const { assemblePlanContext } = await import("../../lib/content/plan-context");
  const { generateContentPlan } = await import("../../lib/content/plan-generation");
  const { generateContentDraft, buildContentGenerationPrompt } = await import(
    "../../lib/content/generation"
  );
  const { runContentQa, qaFixInstructions } = await import("../../lib/content/qa");

  const csvText = fs.readFileSync(
    path.resolve("..", "brands", BRAND, "prompts.csv"),
    "utf8",
  );
  const Papa = (await import("papaparse")).default;
  const prompts = (
    Papa.parse(csvText.replace(/^﻿/, ""), {
      header: true,
      skipEmptyLines: true,
    }).data as Array<Record<string, string>>
  ).filter((row) => row.prompt_id);
  const byId = new Map(prompts.map((row) => [row.prompt_id, row]));

  const baseKnowledge = await loadContentKnowledge(BRAND);
  const axes = resolveValueAxes(await getValueAxes(BRAND));

  // 시뮬 변형: 지식 JSON의 factbook 만 교체하고 확정 상태로 만든다.
  const simContextJson = JSON.parse(baseKnowledge.context);
  simContextJson.factbook = SIM_FACTBOOK;
  const simKnowledge = {
    ...baseKnowledge,
    context: JSON.stringify(simContextJson, null, 2),
    factbookConfirmed: true,
    restrictions: SIM_FACTBOOK.restrictions,
  };
  const simFactCount =
    SIM_FACTBOOK.products.length +
    SIM_FACTBOOK.certifications.length +
    SIM_FACTBOOK.claims.length;

  const SAMPLES = [
    {
      key: "A_neutral_실제상태_제품0",
      promptIds: ["NEUTRAL-004"],
      targetAxis: "value",
      length: "medium" as const,
      knowledge: baseKnowledge,
      evidence: { factbookConfirmed: false, relevantFactCount: 0 },
      note: "실제 상태(팩트북 미확정) — 자사 제품 언급 0% 가드",
      goal: "첫 차 다이렉트 자동차보험을 고르는 30대에게 가격대별 판단 기준을 제공",
    },
    {
      key: "B_brandonly_시뮬확정_38",
      promptIds: ["BRAND_ONLY-004"],
      targetAxis: "value",
      length: "medium" as const,
      knowledge: simKnowledge,
      evidence: { factbookConfirmed: true, relevantFactCount: simFactCount },
      note: "시뮬레이션 팩트북 확정 — BRAND_ONLY 목표 38% 정책",
      goal: "다이렉트 전환을 고민하는 50대에게 유지비 절감 판단 기준을 제공",
    },
    {
      key: "C_h2h_시뮬확정_비교",
      promptIds: ["H2H-006"],
      targetAxis: "value",
      length: "long" as const,
      knowledge: simKnowledge,
      evidence: { factbookConfirmed: true, relevantFactCount: simFactCount },
      note: "시뮬레이션 확정 — H2H 비교 하드게이트·목표 35% 정책",
      goal: "가상화재와 현대해상 다이렉트를 같은 기준으로 비교해 상황별 선택 기준 제공",
    },
  ];

  fs.mkdirSync(OUT_DIR, { recursive: true });

  for (const sample of SAMPLES) {
    const started = Date.now();
    console.log(`\n=== ${sample.key} ===`);
    const rows = sample.promptIds.map((id) => byId.get(id)!);
    const targets = rows.map((row) => ({
      prompt_id: row.prompt_id,
      intent_id: row.intent_id ?? "",
      source: "manual" as const,
    }));
    const promptMeta = new Map(
      rows.map((row) => [
        row.prompt_id,
        {
          prompt_text: row.prompt_text,
          category_code: row.category_code,
          value_axis: row.value_axis ?? "",
          target_competitor: row.target_competitor ?? "",
          intent_id: row.intent_id ?? "",
        },
      ]),
    );

    const planContext = assemblePlanContext({
      item: { target_axis: sample.targetAxis },
      targets,
      promptMeta,
      axes,
      evidence: sample.evidence,
    });
    if (!planContext?.plan) {
      console.log("전략 planner 미실행 — 건너뜀");
      continue;
    }
    const strategy = planContext.plan;
    console.log(
      `전략: type=${strategy.selectedType} readiness=${strategy.generationReadiness} ` +
        `정책 목표 ${strategy.productPolicy.targetPercent}%/최대 ${strategy.productPolicy.maxPercent}% CTA≤${strategy.productPolicy.ctaMax}`,
    );
    if (strategy.generationReadiness === "blocked") {
      console.log("blocked:", strategy.evidenceGaps.map((gap) => gap.code));
      continue;
    }

    const item = {
      id: "00000000-0000-4000-8000-00000000000" + (SAMPLES.indexOf(sample) + 1),
      brand_slug: BRAND,
      title: rows[0].prompt_text.slice(0, 60),
      topic: rows[0].prompt_text,
      content_type: strategy.selectedType,
      length: sample.length,
      goal: sample.goal,
      status: "requested" as const,
      summary: "",
      body_markdown: "",
      meta_title: "",
      meta_description: "",
      slug: "",
      target_axis: sample.targetAxis,
      published_url: null,
      created_by: "00000000-0000-4000-8000-000000000099",
      updated_by: null,
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const planned = await generateContentPlan({
      item,
      knowledge: sample.knowledge,
      planContext,
    });
    console.log(
      planned.plan
        ? `기획 성공: 가제 "${planned.plan.selected_title}" · 섹션 ${planned.plan.outline.length}개 · 경고 ${planned.plan.validation_warnings.length}`
        : `기획 실패(${planned.failure}) — 계획 없이 생성`,
    );

    let generated = await generateContentDraft({
      item,
      knowledge: sample.knowledge,
      targetAxisLabel: axes.find((axis) => axis.id === sample.targetAxis)?.label,
      planContext,
      plan: planned.plan,
    });

    const qaBase = {
      brandTerms: sample.knowledge.brandTerms,
      restrictions: sample.knowledge.restrictions,
      policy: strategy.productPolicy,
      questionTexts: planContext.questions.map((question) => question.text),
      allowedExternalUrls: sample.knowledge.allowedExternalUrls,
    };
    let qa = runContentQa({
      ...qaBase,
      markdown: generated.draft.body_markdown,
      auxiliaryText: `${generated.draft.title}\n${generated.draft.summary}`,
    });
    let autoFixed = false;
    if (qa.hard_failures.length > 0) {
      console.log("QA 하드게이트:", qa.hard_failures.map((issue) => issue.code));
      const fixed = await generateContentDraft({
        item: {
          ...item,
          title: generated.draft.title,
          summary: generated.draft.summary,
          body_markdown: generated.draft.body_markdown,
        },
        knowledge: sample.knowledge,
        feedback: qaFixInstructions(qa),
        targetAxisLabel: axes.find((axis) => axis.id === sample.targetAxis)?.label,
        planContext,
        plan: planned.plan,
      });
      const fixedQa = runContentQa({
        ...qaBase,
        markdown: fixed.draft.body_markdown,
        auxiliaryText: `${fixed.draft.title}\n${fixed.draft.summary}`,
      });
      autoFixed = true;
      generated = fixed;
      qa = fixedQa;
    }

    const header = [
      "---",
      `sample: ${sample.key}`,
      `note: ${sample.note}`,
      `questions: ${planContext.questions.map((q) => `[${q.category_code}] ${q.text}`).join(" | ")}`,
      `target_axis: ${sample.targetAxis}`,
      `selected_type: ${strategy.selectedType}`,
      `product_policy: 목표 ${strategy.productPolicy.targetPercent}% / 최대 ${strategy.productPolicy.maxPercent}% / CTA ≤${strategy.productPolicy.ctaMax}`,
      `plan: ${planned.plan ? `가제 "${planned.plan.selected_title}"` : `없음(${planned.failure})`}`,
      planned.plan
        ? `outline: ${planned.plan.outline.map((s) => `${"#".repeat(s.level)} ${s.heading}${s.level === 2 ? ` (${s.budget_percent}%)` : ""}`).join(" / ")}`
        : "",
      planned.plan && planned.plan.title_candidates.length
        ? `title_candidates: ${planned.plan.title_candidates.map((t) => `${t.title}${t.rejected.length ? ` [기각: ${t.rejected.join(",")}]` : ""}`).join(" | ")}`
        : "",
      `qa_measured: 제품비중 ${qa.measured.product_share_percent ?? "—"}% · CTA ${qa.measured.cta_count}회 · 질문커버 ${qa.measured.covered_questions}/${qa.measured.total_questions}`,
      `qa_hard_failures: ${qa.hard_failures.length ? qa.hard_failures.map((i) => i.code).join(",") : "없음"}${autoFixed ? " (1회 자동 수정 수행)" : ""}`,
      `qa_warnings: ${qa.warnings.length}`,
      "---",
      "",
      `# ${generated.draft.title}`,
      "",
      `> **요약**: ${generated.draft.summary}`,
      "",
      generated.draft.body_markdown,
      "",
    ]
      .filter(Boolean)
      .join("\n");

    const outPath = path.join(OUT_DIR, `${sample.key}.md`);
    fs.writeFileSync(outPath, header, "utf8");
    console.log(
      `저장: ${outPath} (${Math.round((Date.now() - started) / 1000)}s, ` +
        `본문 ${generated.draft.body_markdown.length}자, QA 실패 ${qa.hard_failures.length})`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
