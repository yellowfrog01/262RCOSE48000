/**
 * sample_insurer UI 확인용 콘텐츠 시드 — content_items + content_item_prompt_targets.
 *
 * 구성 (audit_end 2026-07-28 기준):
 *   발행됨 2건  : published, 발행일(updated_at)을 audit 이전으로 두어
 *                 CEO 홈 스토리보드의 "발행 후 진단" 마커·귀속이 살아나게 함.
 *   발행예정 2건: approved(검수 완료·발행 준비) + review(작성 완료·검수 중)
 *                 → plan 페이지 "다음 발행 예정" 목록.
 *
 * 본문은 brands/sample_insurer/content_samples_20260729/*.md 재활용.
 * 재실행 시 sample_insurer 의 기존 content_items 를 지우고 다시 넣는다(멱등).
 *
 * 실행: cd dashboard && npx tsx scripts/dev/seed-sample-insurer-content.ts
 */
import fs from "node:fs";
import path from "node:path";

for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}

const BRAND = "sample_insurer";
const SAMPLES_DIR = path.resolve("..", "brands", BRAND, "content_samples_20260729");

function parseSample(file: string): { title: string; summary: string; body: string } {
  const raw = fs.readFileSync(path.join(SAMPLES_DIR, file), "utf8");
  // 헤더 블록(--- ... ---) 제거
  const afterHeader = raw.replace(/^---\n[\s\S]*?\n---\n/, "").trimStart();
  const titleMatch = afterHeader.match(/^# (.+)$/m);
  const summaryMatch = afterHeader.match(/^> \*\*요약\*\*: ([\s\S]*?)\n\n/m);
  const body = afterHeader
    .replace(/^# .+\n+/, "")
    .replace(/^> \*\*요약\*\*: [\s\S]*?\n\n/, "")
    .trim();
  return {
    title: titleMatch?.[1].trim() ?? file,
    summary: summaryMatch?.[1].replace(/\n> ?/g, " ").trim() ?? "",
    body,
  };
}

async function main() {
  const { getServiceClient } = await import("../../lib/supabase");
  const sb = getServiceClient();
  if (!sb) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");

  const admin = await sb
    .from("accounts")
    .select("id")
    .eq("is_admin", true)
    .limit(1)
    .single();
  if (admin.error) throw new Error(`admin 계정 조회 실패: ${admin.error.message}`);
  const actor = admin.data.id as string;

  const Papa = (await import("papaparse")).default;
  const csvText = fs.readFileSync(path.resolve("..", "brands", BRAND, "prompts.csv"), "utf8");
  const prompts = (
    Papa.parse(csvText.replace(/^﻿/, ""), { header: true, skipEmptyLines: true })
      .data as Array<Record<string, string>>
  ).filter((row) => row.prompt_id);
  const byId = new Map(prompts.map((row) => [row.prompt_id, row]));
  const promptText = (id: string) => byId.get(id)?.prompt_text ?? id;
  const intentId = (id: string) => byId.get(id)?.intent_id ?? "";

  const A = parseSample("A_neutral_실제상태_제품0.md");
  const B = parseSample("B_brandonly_시뮬확정_38.md");
  const C = parseSample("C_h2h_시뮬확정_비교.md");

  const items = [
    {
      title: B.title,
      topic: promptText("BRAND_ONLY-004"),
      content_type: "guide",
      length: "medium",
      goal: "다이렉트 전환을 고민하는 50대에게 유지비 절감 판단 기준을 제공",
      status: "published",
      summary: B.summary,
      body_markdown: B.body,
      meta_title: "가상화재 다이렉트 자동차보험 유지비 절감 판단법 | 50대 가장 가이드",
      meta_description:
        "가상화재 다이렉트 전환 전 확인할 보험료 구조 차이와 유지비 절감 판단 기준을 단계별로 안내합니다.",
      slug: "sample-insurer-direct-cost-guide",
      target_axis: "value",
      published_url: "https://blog.naver.com/sample_insurer_official/224001234567",
      created_at: "2026-07-08T09:30:00+09:00",
      updated_at: "2026-07-15T10:00:00+09:00",
      targets: ["BRAND_ONLY-004"],
    },
    {
      title: C.title,
      topic: promptText("H2H-006"),
      content_type: "comparison",
      length: "long",
      goal: "가상화재와 현대해상 다이렉트를 같은 기준으로 비교해 상황별 선택 기준 제공",
      status: "published",
      summary: C.summary,
      body_markdown: C.body,
      meta_title: "가상화재 vs 현대해상 다이렉트 자동차보험 비교 | 30대 첫 차",
      meta_description:
        "30대 첫 차 기준으로 가상화재와 현대해상 다이렉트 자동차보험의 보험료 구조·특약·보상 서비스를 같은 기준으로 비교합니다.",
      slug: "sample-insurer-vs-hyundai-direct",
      target_axis: "value",
      published_url: "https://blog.naver.com/sample_insurer_official/224001891234",
      created_at: "2026-07-14T14:00:00+09:00",
      updated_at: "2026-07-22T11:00:00+09:00",
      targets: ["H2H-006", "H2H-005"],
    },
    {
      title: A.title,
      topic: promptText("NEUTRAL-004"),
      content_type: "guide",
      length: "medium",
      goal: "첫 차 다이렉트 자동차보험을 고르는 30대에게 가격대별 판단 기준을 제공",
      status: "approved",
      summary: A.summary,
      body_markdown: A.body,
      meta_title: "첫 차 다이렉트 자동차보험 20만원대 가능? 30대 판단 기준",
      meta_description:
        "30대 직장인이 첫 차 다이렉트 자동차보험을 20만원대로 맞추기 위한 조건과 판단 기준을 단계별로 안내합니다.",
      slug: "first-car-direct-insurance-guide",
      target_axis: "value",
      published_url: null,
      created_at: "2026-07-24T09:00:00+09:00",
      updated_at: "2026-07-27T16:30:00+09:00",
      targets: ["NEUTRAL-004"],
    },
    {
      title: "가상화재 자동차보험 보상 처리, 사고 접수부터 종결까지 실제 절차",
      topic: promptText("BRAND_ONLY-006"),
      content_type: "faq",
      length: "medium",
      goal: "사고 경험이 있는 40대 운전자에게 보상 처리 절차의 신뢰 근거를 제공",
      status: "review",
      summary:
        "사고 접수 후 출동, 과실 협의, 수리·지급까지 가상화재 보상 처리의 실제 단계를 순서대로 설명하고, 단계별로 가입자가 확인할 수 있는 것을 안내합니다.",
      body_markdown: [
        "## 사고 직후 — 접수와 출동",
        "",
        "사고가 나면 앱 또는 콜센터로 접수하고, 긴급출동 서비스 가상카가 현장 지원(견인, 배터리 충전, 타이어 교체 등)을 담당합니다.",
        "",
        "## 과실 협의와 수리",
        "",
        "보상 담당자가 배정되면 과실 비율 협의와 수리 범위 확인이 진행됩니다. 진행 상황은 앱에서 단계별로 확인할 수 있습니다.",
        "",
        "## 지급과 종결",
        "",
        "수리비·치료비 정산이 끝나면 지급 내역이 안내되고 사건이 종결됩니다. 종결 후에도 이의가 있으면 재심사를 요청할 수 있습니다.",
      ].join("\n"),
      meta_title: "",
      meta_description: "",
      slug: "",
      target_axis: "safety",
      published_url: null,
      created_at: "2026-07-26T10:00:00+09:00",
      updated_at: "2026-07-28T09:00:00+09:00",
      targets: ["BRAND_ONLY-006"],
    },
  ] as const;

  // 멱등: 기존 sample_insurer 콘텐츠 제거 (targets 는 FK cascade)
  const del = await sb.from("content_items").delete().eq("brand_slug", BRAND);
  if (del.error) throw new Error(`기존 데이터 삭제 실패: ${del.error.message}`);

  for (const item of items) {
    const { targets, ...row } = item;
    const inserted = await sb
      .from("content_items")
      .insert({ ...row, brand_slug: BRAND, created_by: actor, updated_by: actor, version: 3 })
      .select("id,title,status")
      .single();
    if (inserted.error) {
      throw new Error(`insert 실패(${item.title}): ${inserted.error.message}`);
    }
    const links = targets.map((promptId) => ({
      content_item_id: inserted.data.id,
      brand_slug: BRAND,
      prompt_id: promptId,
      intent_id: intentId(promptId),
      source: "manual",
    }));
    const linked = await sb.from("content_item_prompt_targets").insert(links);
    if (linked.error) {
      throw new Error(`target insert 실패(${item.title}): ${linked.error.message}`);
    }
    console.log(`${inserted.data.status.padEnd(9)} ${inserted.data.title} ← [${targets.join(", ")}]`);
  }
  console.log("\n완료 — /sample_insurer (CEO 홈)과 /sample_insurer/plan 에서 확인하세요.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
