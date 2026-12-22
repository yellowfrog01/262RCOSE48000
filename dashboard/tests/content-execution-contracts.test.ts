import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ContentGenerationRequestSchema,
  ContentPublishRequestSchema,
  GeneratedContentSafetyError,
  GitHubMdxTargetConfigSchema,
  assertSafeGeneratedMarkdown,
  contentPublicationSlug,
  serializeContentMdx,
} from "../lib/content/execution-contracts";
import { buildContentGenerationPrompt } from "../lib/content/generation";
import { loadContentKnowledge } from "../lib/content/knowledge";
import type { ContentItem } from "../lib/content/contracts";

const item: ContentItem = {
  id: "11111111-2222-4333-8444-555555555555",
  brand_slug: "example_clinic",
  title: '안전한 "제목"\n---',
  topic: "어떤 기준으로 선택해야 하나요?",
  content_type: "comparison",
  length: "medium",
  goal: "근거가 있는 선택 기준을 제공합니다.",
  status: "drafting",
  summary: "선택 기준 요약",
  body_markdown: "## 선택 기준\n\n기준을 같은 순서로 비교합니다.",
  meta_title: "",
  meta_description: "",
  slug: "",
  target_axis: "",
  published_url: null,
  created_by: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  updated_by: null,
  version: 3,
  created_at: "2026-07-20T00:00:00.000Z",
  updated_at: "2026-07-23T00:00:00.000Z",
};

test("execution requests reject client-owned routing and provider fields", () => {
  assert.equal(
    ContentGenerationRequestSchema.safeParse({
      version: 1,
      brand: "other",
      model: "client-model",
    }).success,
    false,
  );
  assert.equal(
    ContentPublishRequestSchema.safeParse({
      version: 1,
      target_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      repo: "attacker/repo",
      token: "secret",
    }).success,
    false,
  );
  assert.equal(
    ContentGenerationRequestSchema.safeParse({
      version: 1,
      feedback: "비교 기준을 더 명확하게 작성해 주세요.",
    }).success,
    true,
  );
});

test("GitHub target routing is a strict safe repository path", () => {
  const valid = {
    repo: "owner/repo",
    branch: "main",
    content_dir: "content/posts",
    public_path: "/blog/{slug}",
  };
  assert.equal(GitHubMdxTargetConfigSchema.safeParse(valid).success, true);
  assert.equal(
    GitHubMdxTargetConfigSchema.safeParse({
      ...valid,
      content_dir: "../private",
    }).success,
    false,
  );
  assert.equal(
    GitHubMdxTargetConfigSchema.safeParse({
      ...valid,
      credential_ref: "GITHUB_TOKEN",
    }).success,
    false,
  );
});

test("generated Markdown allows only simple approved links", () => {
  const approved = "https://brand.example/source";
  assert.doesNotThrow(() =>
    assertSafeGeneratedMarkdown(
      `[내부](/guide)와 [공식 출처](${approved})`,
      [approved],
    ),
  );
  // 태그를 만들 수 없는 부등호/블록 인용은 정상 마크다운이다.
  assert.doesNotThrow(() =>
    assertSafeGeneratedMarkdown(
      "결정이 어렵다면:\n\n> 하루 10분을 낼 수 있나요?\n\n표본이 1 < 2 인 경우",
      [approved],
    ),
  );

  const rejected = [
    "<script>alert(1)</script>",
    "<script\n>alert(1)</script>",
    "<iframe\nsrc=\"https://evil.example\">",
    "{dangerousExpression}",
    "import Widget from './widget'",
    "![추적 이미지](https://brand.example/source)",
    "[악성](javascript:alert(1))",
    "[악성](https://evil.example)",
    "https://evil.example/path",
    "[악성][ref]\n\n[ref]: https://evil.example",
    "[악성](https://evil.example 'title')",
    "[악성](https://evil.example (title))",
  ];
  for (const markdown of rejected) {
    assert.throws(
      () => assertSafeGeneratedMarkdown(markdown, [approved]),
      GeneratedContentSafetyError,
      markdown,
    );
  }
});

test("generated Markdown allows images only from the content image storage origin", () => {
  const storagePrefix = "https://project.supabase.co/storage/v1/object/public/content-images/";
  const ownImage = `${storagePrefix}example_clinic/item-1/slot-0-abc123.png`;
  assert.doesNotThrow(() =>
    assertSafeGeneratedMarkdown(
      `〔이미지: 케겔 힙머신〕\n\n![케겔 힙머신](${ownImage})`,
      [],
      storagePrefix,
    ),
  );

  // 스토리지 origin이 주어져도 다른 호스트 이미지는 여전히 거부한다.
  assert.throws(
    () =>
      assertSafeGeneratedMarkdown(
        "![추적 이미지](https://evil.example/pixel.png)",
        [],
        storagePrefix,
      ),
    GeneratedContentSafetyError,
  );

  // origin을 안 주면(생성 직후 검사) 기존과 동일하게 모든 이미지를 거부한다.
  assert.throws(
    () => assertSafeGeneratedMarkdown(`![캡션](${ownImage})`, []),
    GeneratedContentSafetyError,
  );
});

test("publication slug and MDX are deterministic and frontmatter-safe", () => {
  const first = serializeContentMdx(item, "예시병원", "2026-07-23");
  const second = serializeContentMdx(item, "예시병원", "2026-07-23");
  assert.deepEqual(first, second);
  assert.equal(first.slug, contentPublicationSlug(item));
  assert.equal(first.slug, "comparison-111111112222");
  assert.match(first.mdx, /^---\ntitle: "안전한 \\"제목\\"\\n---"/);
  assert.match(first.mdx, /published_at: "2026-07-23"/);
  assert.ok(first.mdx.endsWith(`${item.body_markdown}\n`));
  // 메타 필드가 비어 있으면 기존 출력과 완전히 동일해야 한다(하위 호환).
  assert.doesNotMatch(first.mdx, /meta_title:/);
  assert.match(first.mdx, /description: "선택 기준 요약"/);
});

test("operator meta fields override slug, description and add meta_title", () => {
  const withMeta = serializeContentMdx(
    {
      ...item,
      meta_title: "선택 기준 총정리",
      meta_description: "비교 기준 3가지를 정리한 메타 설명",
      slug: "topper-selection-guide",
    },
    "예시병원",
    "2026-07-23",
  );
  assert.equal(withMeta.slug, "topper-selection-guide");
  assert.match(withMeta.mdx, /meta_title: "선택 기준 총정리"/);
  assert.match(withMeta.mdx, /slug: "topper-selection-guide"/);
  assert.match(withMeta.mdx, /description: "비교 기준 3가지를 정리한 메타 설명"/);
  // 페이지 제목(H1) frontmatter 는 meta_title 로 대체되지 않는다.
  assert.match(withMeta.mdx, /^---\ntitle: "안전한 \\"제목\\"\\n---"/);
});

test("initial and revision prompts retain operator instructions", () => {
  const knowledge = {
    brandName: "예시병원",
    context: '{"brand":{"name":"예시병원"}}',
    allowedExternalUrls: ["https://brand.example/source"],
    officialUrl: null,
    hash: "a".repeat(64),
    factbookConfirmed: false,
    restrictions: [],
    brandTerms: ["예시병원"],
    factReferenceText: "",
  };
  const initial = buildContentGenerationPrompt(
    { ...item, body_markdown: "" },
    knowledge,
    "FAQ를 세 개 포함해 주세요.",
  );
  assert.match(initial, /## 추가 작성 지시/);
  assert.match(initial, /FAQ를 세 개 포함해 주세요/);

  const revision = buildContentGenerationPrompt(item, knowledge, undefined);
  assert.match(revision, /## 현재 초안/);
  assert.match(revision, /기준을 같은 순서로 비교합니다/);
});

test("plan context injects target questions and product-share policy", () => {
  const knowledge = {
    brandName: "예시병원",
    context: '{"brand":{"name":"예시병원"}}',
    allowedExternalUrls: [],
    officialUrl: null,
    hash: "a".repeat(64),
    factbookConfirmed: false,
    restrictions: [],
    brandTerms: ["예시병원"],
    factReferenceText: "",
  };
  const planContext = {
    questions: [
      {
        prompt_id: "P-001",
        text: "처음 쓰는 사람도 바로 쓸 수 있나요?",
        category_code: "NEUTRAL",
        value_axis: "usability",
        target_competitor: "",
        intent_id: "intent-1",
      },
      {
        prompt_id: "P-002",
        text: "브랜드A와 브랜드B 중 뭐가 편한가요?",
        category_code: "H2H",
        value_axis: "usability",
        target_competitor: "브랜드B",
        intent_id: "intent-2",
      },
    ],
    plan: null,
    axis: null,
    axisMismatches: [],
  };
  const withQuestions = buildContentGenerationPrompt(
    item,
    knowledge,
    undefined,
    "사용 편의",
    planContext,
  );
  assert.match(withQuestions, /타겟 질문/);
  assert.match(withQuestions, /\[중립\] 처음 쓰는 사람도 바로 쓸 수 있나요\?/);
  assert.match(withQuestions, /\[직접 비교\] 브랜드A와 브랜드B 중 뭐가 편한가요\? \(비교 대상: 브랜드B\)/);
  assert.doesNotMatch(withQuestions, /제품 비중 정책/);

  const policy = {
    targetPercent: 10,
    recommendedMinPercent: 0,
    maxPercent: 15,
    firstMention: "after_neutral_answer" as const,
    ctaTarget: 0,
    ctaMax: 1,
    measurement: "",
  };
  const withPolicy = buildContentGenerationPrompt(
    item,
    knowledge,
    undefined,
    "사용 편의",
    { ...planContext, plan: { productPolicy: policy } as never },
  );
  assert.match(withPolicy, /자사 제품 비중 정책: .*목표 10% · 최대 15% · CTA 최대 1회/);
  assert.match(withPolicy, /일반 기준을 충분히 설명한 뒤/);

  const zeroPolicy = buildContentGenerationPrompt(
    item,
    knowledge,
    undefined,
    undefined,
    {
      ...planContext,
      plan: { productPolicy: { ...policy, maxPercent: 0 } } as never,
    },
  );
  assert.match(zeroPolicy, /자사 제품 고유 주장·사용법·CTA를 넣지 말 것/);

  // 컨텍스트가 없으면 기존 프롬프트와 동일 — 레거시 경로 보존.
  const legacy = buildContentGenerationPrompt(item, knowledge, undefined);
  assert.doesNotMatch(legacy, /타겟 질문/);
});

test("확정 계획은 가제와 목차 계약으로 프롬프트에 주입된다", () => {
  const knowledge = {
    brandName: "예시병원",
    context: '{"brand":{"name":"예시병원"}}',
    allowedExternalUrls: [],
    officialUrl: null,
    hash: "a".repeat(64),
    factbookConfirmed: true,
    restrictions: [],
    brandTerms: ["예시병원"],
    factReferenceText: "",
  };
  const plan = {
    version: "content-plan-v2" as const,
    generated_at: "2026-07-27T00:00:00.000Z",
    target_axis: { id: "usability", label: "사용 편의", kind: "universal" as const },
    target_questions: [
      { id: "P-001", text: "처음 써도 되나요?", category_code: "NEUTRAL" },
    ],
    search_intent: {
      task: "learn" as const,
      funnel: "awareness" as const,
      entityScope: "category" as const,
      experienceRequirement: "none" as const,
    },
    selected_type: "guide" as const,
    type_scores: { guide: 65, comparison: 0, faq: 0, case: 0, care: 0 },
    product_policy: {
      targetPercent: 10,
      recommendedMinPercent: 0,
      maxPercent: 15,
      firstMention: "after_neutral_answer" as const,
      ctaTarget: 0,
      ctaMax: 1,
      measurement: "",
    },
    title_candidates: [],
    selected_title: "처음 고를 때 확인할 기준",
    hook: "케겔 기기를 처음 쓸 때 강도를 어떻게 잡아야 할지 막막할 때가 있어요.",
    summary_points: [
      "1. 처음에는 기본 강도로 시작하면 됩니다.",
      "2. 안전 조건을 먼저 확인하세요.",
      "3. 제품 적용 예시도 함께 알아두세요.",
    ],
    hero_image_caption: "케겔 운동기구가 손 위에 떠 있는 장면",
    outline: [
      {
        id: "s1",
        level: 2 as const,
        parent_id: "",
        heading: "바로 시작해도 되나요?",
        user_question: "처음 써도 되나요?",
        answer_first: "네, 기본 강도에서 시작하면 됩니다.",
        must_cover: ["시작 강도"],
        target_question_ids: ["P-001"],
        product_role: "none" as const,
        format: "prose" as const,
        budget_percent: 60,
        has_image: false,
        image_caption: "",
        order: 1,
      },
      {
        id: "s2",
        level: 2 as const,
        parent_id: "",
        heading: "제품 적용 예시",
        user_question: "",
        answer_first: "",
        must_cover: [],
        target_question_ids: ["P-001"],
        product_role: "context" as const,
        format: "table" as const,
        budget_percent: 40,
        has_image: false,
        image_caption: "",
        order: 2,
      },
    ],
    evidence_gaps: [],
    validation_warnings: [],
  };
  const prompt = buildContentGenerationPrompt(
    { ...item, body_markdown: "" },
    knowledge,
    undefined,
    "사용 편의",
    null,
    plan,
  );
  assert.match(prompt, /제목 초안: 처음 고를 때 확인할 기준/);
  assert.match(prompt, /확정 표지·훅·3줄 요약/);
  assert.match(prompt, /표지 이미지 캡션.*케겔 운동기구가 손 위에 떠 있는 장면/);
  assert.match(prompt, /훅: 케겔 기기를 처음 쓸 때/);
  assert.match(prompt, /확정 목차/);
  assert.match(prompt, /- H2 바로 시작해도 되나요\? \(분량 약 60%\)/);
  assert.match(prompt, /첫 문장 답: 네, 기본 강도에서 시작하면 됩니다\./);
  assert.match(prompt, /형식 table · 제품 역할: 자사 제품을 예로 짧게 언급/);
});

test("brand knowledge sends only allowlisted, validated fields", async () => {
  // 실제 고객 브랜드가 아닌 고정 픽스처를 읽는다 (브랜드 이동·아카이브에 영향받지 않게).
  const previous = process.env.GEO_BRANDS_DIR;
  process.env.GEO_BRANDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "brands");
  try {
    const knowledge = await loadContentKnowledge("fixture_kb");
    assert.match(knowledge.context, /guard_rules/);
    assert.match(knowledge.context, /식약처/);
    assert.doesNotMatch(knowledge.context, /_NOTES_for_user/);
    assert.doesNotMatch(knowledge.context, /contact_email/);
    assert.doesNotMatch(knowledge.context, /"models"/);
    assert.equal(knowledge.hash.length, 64);
  } finally {
    if (previous === undefined) delete process.env.GEO_BRANDS_DIR;
    else process.env.GEO_BRANDS_DIR = previous;
  }
});
