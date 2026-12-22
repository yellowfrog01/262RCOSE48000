import { notFound } from "next/navigation";
import { ContentWorkspace } from "@/components/content/ContentWorkspace";
import { ClinicContentList } from "@/components/clinic/ClinicContentList";
import { getSession } from "@/lib/auth";
import { loadClinicContentViews } from "@/lib/clinic/content-confirm";
import { loadClinicContentStatus } from "@/lib/clinic/content-status-store";
import {
  ContentStorageUnavailableError,
  listContentItems,
  type ContentListResult,
} from "@/lib/content";
import { getServiceClient, supabaseEnabled } from "@/lib/supabase";
import {
  isContentVisibleToCustomer,
  toContentViewItem,
  type ContentTargetView,
  type ContentViewItem,
} from "@/lib/content/contracts";
import {
  getContentExecutionCapabilities,
  loadLatestGenerationPlans,
  type StoredGenerationPlan,
} from "@/lib/content/execution";
import type { ContentExecutionCapabilities } from "@/lib/content/execution-contracts";
import { loadGeoScoringContext } from "@/lib/content/knowledge";
import {
  loadContentAttributions,
  type ContentItemAttribution,
} from "@/lib/content/attribution";
import { listContentTargetsByItem } from "@/lib/content/targets";
import {
  applyApprovalPolicy,
  APPROVAL_UNAVAILABLE,
  type ContentApprovalView,
} from "@/lib/content/approval";
import {
  buildContentProvenance,
  parseProvenancePlan,
  type ContentProvenance,
} from "@/lib/content/provenance";
import { loadFactbook, type FactbookState } from "@/lib/brands/factbook";
import { loadBrandConfig, loadBrandData } from "@/lib/report/data";
import { getValueAxes } from "@/lib/value-axes";
import { resolveValueAxes } from "@/lib/value-axes/contracts";
import { buildAxisScoreboard } from "@/lib/value-axes/report";
import type { WorkspaceValueAxis } from "@/components/content/ContentWorkspace";
import { isValidSlug } from "@/lib/paths";
import { isDbBackend } from "@/lib/runs";
import { loadTopicRecommendations } from "@/lib/content/topic-recommendation-loader";

export const dynamic = "force-dynamic";

async function loadContentState(brand: string): Promise<ContentListResult> {
  try {
    return await listContentItems(brand);
  } catch (error) {
    if (error instanceof ContentStorageUnavailableError) {
      console.error("[content-page] content storage unavailable", error.cause);
      return { availability: false, items: [] };
    }
    throw error;
  }
}

const EMPTY_EXECUTION: ContentExecutionCapabilities = {
  ai_generation: {
    available: false,
    model: null,
    unavailable_reason: null,
  },
  publication_targets: [],
  publication_attempts: [],
};

const EXECUTION_STORAGE_UNAVAILABLE: ContentExecutionCapabilities = {
  ...EMPTY_EXECUTION,
  ai_generation: {
    available: false,
    model: null,
    unavailable_reason: "storage_not_ready",
  },
};

async function loadExecutionState(
  brand: string,
): Promise<ContentExecutionCapabilities> {
  try {
    return await getContentExecutionCapabilities(brand);
  } catch (error) {
    if (error instanceof ContentStorageUnavailableError) {
      console.error("[content-page] execution storage unavailable", error.cause);
      return EXECUTION_STORAGE_UNAVAILABLE;
    }
    throw error;
  }
}

const DEMO_REVIEW_ID = "00000000-0000-4000-8000-0000000000d1";
const DEMO_PUBLISHED_ID = "00000000-0000-4000-8000-0000000000d2";

/** ?demo=1 화면 목업 — 검수 대기 1건 + 발행/효과 추적 1건을 목록 앞에 끼워 넣는다. */
function injectContentDemo(
  items: ContentViewItem[],
  targetsByItem: Map<string, ContentTargetView[]>,
  attribution: Record<string, ContentItemAttribution>,
  promptOptions: Array<{
    prompt_id: string;
    intent_id: string;
    category_code: string;
    prompt_text: string;
  }>,
) {
  const base = {
    brand_slug: "example_clinic",
    content_type: "guide" as const,
    length: "medium" as const,
    goal: null,
    meta_title: "",
    meta_description: "",
    slug: "",
    target_axis: "",
    created_at: "2026-07-01T09:00:00Z",
  };
  const reviewItem: ContentViewItem = {
    ...base,
    id: DEMO_REVIEW_ID,
    title: "[샘플] 요실금 홈트레이닝, 기기 없이 시작해도 될까?",
    topic: "요실금 초기 홈케어 — 운동 vs 기기",
    target_axis: "usability",
    status: "review",
    summary:
      "초기 요실금은 케겔 운동만으로 개선될 수 있지만, 올바른 수축을 확인하기 어렵다면 EMS 보조기기가 습관 형성에 도움이 됩니다.",
    body_markdown:
      "# 요실금 홈트레이닝, 기기 없이 시작해도 될까?\n\n초기 요실금이라면 케겔 운동부터 시작하는 것이 정석입니다. 다만 스스로 올바른 근육을 수축하는지 확인하기 어렵다는 것이 가장 큰 장벽입니다.\n\n## 언제 기기의 도움을 받을까\n\n- 4주 이상 자가 운동으로 변화가 없을 때\n- 수축 부위를 스스로 느끼기 어려울 때\n\n예시병원와 같은 EMS 방식 케겔 운동기는 저주파 자극으로 수축 부위를 인지하도록 돕는 비의료기기입니다.",
    published_url: null,
    version: 2,
    updated_at: "2026-07-20T10:00:00Z",
  };
  const publishedItem: ContentViewItem = {
    ...base,
    id: DEMO_PUBLISHED_ID,
    title: "[샘플] 케겔 운동기 고르는 법 — EMS 방식 비교 가이드",
    topic: "케겔 운동기 선택 기준",
    target_axis: "safety",
    status: "published",
    summary: "EMS 케겔 운동기 선택 시 확인할 인증·강도 조절·위생 기준 3가지.",
    body_markdown:
      "# 케겔 운동기 고르는 법\n\nEMS 방식 케겔 운동기를 고를 때는 인증, 강도 조절 단계, 위생 관리 가능 여부를 확인하세요.",
    meta_title: "케겔 운동기 고르는 법 — EMS 방식 비교 3가지 기준",
    meta_description:
      "EMS 케겔 운동기를 고를 때 확인할 인증·강도 조절·위생 기준 3가지를 비교 가이드로 정리했습니다.",
    slug: "kegel-ems-buying-guide",
    published_url: "https://blog.naver.com/example_clinic/223900000001",
    version: 5,
    updated_at: "2026-06-20T09:00:00Z",
  };
  items.unshift(reviewItem, publishedItem);

  const demoPrompts = [
    {
      prompt_id: "DEMO-NEUTRAL-01",
      intent_id: "",
      category_code: "NEUTRAL",
      prompt_text: "요실금에 좋은 홈케어 기기 추천해줘",
    },
    {
      prompt_id: "DEMO-H2H-01",
      intent_id: "",
      category_code: "H2H",
      prompt_text: "예시병원랑 엘비 케겔 운동기 중에 뭐가 더 나아?",
    },
    {
      prompt_id: "DEMO-NEUTRAL-02",
      intent_id: "",
      category_code: "NEUTRAL",
      prompt_text: "케겔 운동 기기 없이 하는 방법 알려줘",
    },
  ];
  promptOptions.push(...demoPrompts);

  targetsByItem.set(DEMO_REVIEW_ID, [
    { prompt_id: "DEMO-NEUTRAL-02", intent_id: "", source: "auto" },
  ]);
  targetsByItem.set(DEMO_PUBLISHED_ID, [
    { prompt_id: "DEMO-NEUTRAL-01", intent_id: "", source: "auto" },
    { prompt_id: "DEMO-H2H-01", intent_id: "", source: "manual" },
  ]);

  const point = (
    run_id: string,
    published_at: string,
    partial: Partial<Omit<ContentItemAttribution["prompts"][number]["after"][number], "run_id" | "published_at">>,
  ) => ({
    run_id,
    published_at,
    n: 20,
    recommended: 0,
    surfaced: 0,
    surfacingObserved: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    h2hObserved: 0,
    domainCited: false,
    ...partial,
  });
  attribution[DEMO_PUBLISHED_ID] = {
    itemId: DEMO_PUBLISHED_ID,
    publishedAt: "2026-06-20T09:00:00Z",
    urlCitedRunIds: ["20260706-demo"],
    prompts: [
      {
        prompt_id: "DEMO-NEUTRAL-01",
        intent_id: "",
        source: "auto",
        prompt_text: demoPrompts[0].prompt_text,
        category_code: "NEUTRAL",
        baseline: point("20260518-demo", "2026-05-18T09:00:00Z", { recommended: 3 }),
        after: [
          point("20260627-demo", "2026-06-27T09:00:00Z", { recommended: 6 }),
          point("20260706-demo", "2026-07-06T09:00:00Z", {
            recommended: 9,
            domainCited: true,
          }),
        ],
      },
      {
        prompt_id: "DEMO-H2H-01",
        intent_id: "",
        source: "manual",
        prompt_text: demoPrompts[1].prompt_text,
        category_code: "H2H",
        baseline: point("20260518-demo", "2026-05-18T09:00:00Z", {
          wins: 1,
          losses: 3,
          draws: 1,
          h2hObserved: 5,
        }),
        after: [
          point("20260706-demo", "2026-07-06T09:00:00Z", {
            wins: 3,
            losses: 1,
            draws: 1,
            h2hObserved: 5,
          }),
        ],
      },
    ],
  };
}

/** ?demo=1 — 샘플 아이템 2건의 제작 근거를 실데이터풍 수치로 채운다. */
function injectDemoProvenance(
  provenanceByItem: Record<string, ContentProvenance>,
) {
  provenanceByItem[DEMO_REVIEW_ID] = {
    targets: [
      {
        prompt_text: "케겔 운동 기기 없이 하는 방법 알려줘",
        category_code: "NEUTRAL",
        metric: "AI 추천 0 / 20회",
        losing: true,
      },
    ],
    clusters: [
      {
        label: "유스케이스 질문군",
        promptCount: 5,
        metric: "추천률 2.5% (1 / 40회)",
      },
    ],
    persona: "40대 산후 5년차, 출산 후 골반저근 약화 고민, 집에서 혼자 사용",
    factbook: { version: 2, confirmed: true },
    citationChannels: [
      { label: "블로그", pct: 41 },
      { label: "커뮤니티", pct: 18 },
      { label: "뉴스·매거진", pct: 12 },
    ],
    plan: null,
  };
  provenanceByItem[DEMO_PUBLISHED_ID] = {
    targets: [
      {
        prompt_text: "요실금에 좋은 홈케어 기기 추천해줘",
        category_code: "NEUTRAL",
        metric: "AI 추천 3 / 20회",
        losing: false,
      },
      {
        prompt_text: "예시병원랑 엘비 케겔 운동기 중에 뭐가 더 나아?",
        category_code: "H2H",
        metric: "승 1 · 무 1 · 패 3 / 5회",
        losing: false,
      },
    ],
    clusters: [
      {
        label: "카테고리 일반 질문군",
        promptCount: 46,
        metric: "추천률 3.5% (13 / 368회)",
      },
      {
        label: "엘비 직접 비교 질문군",
        promptCount: 15,
        metric: "승 12 · 무 5 · 패 43",
      },
    ],
    persona: "40대 산후 5년차, 출산 후 골반저근 약화 고민, 집에서 혼자 사용",
    factbook: { version: 2, confirmed: true },
    citationChannels: [
      { label: "블로그", pct: 41 },
      { label: "커뮤니티", pct: 18 },
      { label: "뉴스·매거진", pct: 12 },
    ],
    plan: {
      generated_at: "2026-07-20T02:00:00.000Z",
      selected_title: "요실금 홈케어 기기, 처음이라면 확인할 5가지 기준",
      selected_type: "guide",
      axis_label: "사용 편의",
      outline: [
        { level: 2, heading: "처음 써도 괜찮은 기준은 무엇인가요?", budget_percent: 25 },
        { level: 2, heading: "시작 전 확인할 사용 환경과 안전 조건", budget_percent: 25 },
        { level: 2, heading: "처음 설정하고 사용하는 순서", budget_percent: 20 },
        { level: 2, heading: "흔한 실수와 주의할 점", budget_percent: 15 },
        { level: 2, heading: "예시병원를 예로 적용해 보면", budget_percent: 15 },
      ],
      product_policy: { target_percent: 10, max_percent: 15, cta_max: 1 },
      qa: {
        product_share_percent: 12,
        cta_count: 1,
        covered_questions: 2,
        total_questions: 2,
        warning_count: 1,
        unverified_numbers: [
          {
            claim: "10단계",
            excerpt: "예시병원는 강도 10단계 조절로 초보자도 낮은 강도부터 시작할 수 있습니다.",
          },
        ],
      },
    },
  };
}

/** 병원 화면: 고객에게 보이는 월간 글만. 저장소가 꺼져 있으면(unavailable) 사유 없이 "불러오지 못했다"만 보인다. */
async function ClinicContentSection({ brand, readOnly }: { brand: string; readOnly: boolean }) {
  const { views, unavailable } = supabaseEnabled()
    ? await loadClinicContentViews(brand, getServiceClient())
    : { views: [], unavailable: true };
  const config = await loadBrandConfig(brand).catch(() => null);
  const status = unavailable ? null : await loadClinicContentStatus(brand);
  return <ClinicContentList brand={brand} clinicName={config?.brand_name || undefined} items={views} readOnly={readOnly} unavailable={unavailable} status={status} />;
}

export default async function ContentPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { engine?: string; engines?: string; demo?: string; view?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();

  // 고객 계정은 병원 화면만 본다(옛 작업 공간은 운영자 전용). 운영자는 ?view=ceo 로 병원 화면을 미리 본다.
  const viewer = await getSession();
  if (!viewer?.admin || searchParams?.view === "ceo") {
    return <ClinicContentSection brand={params.brand} readOnly={Boolean(viewer?.admin)} />;
  }

  const engine = searchParams?.engines || searchParams?.engine || null;
  const session = await getSession();
  const canManage = Boolean(session?.admin);
  const [config, contentState, brandData, execution, scoring] = await Promise.all([
    loadBrandConfig(params.brand),
    loadContentState(params.brand),
    loadBrandData(params.brand, null, engine, {
      includeCitationSummary: true,
      includeParsedEnrichment: false,
    }),
    canManage ? loadExecutionState(params.brand) : Promise.resolve(EMPTY_EXECUTION),
    loadGeoScoringContext(params.brand),
  ]);

  const brandName =
    config?.brand_name || brandData?.summary?.brand_name || params.brand;

  // 가치 축 + 축별 현재 성적 — 추천 배지·공략 축 선택·제작 근거 카드가 공유한다.
  const axesResolved = resolveValueAxes(await getValueAxes(params.brand));
  const axisScoreboard = buildAxisScoreboard(brandData?.byPrompt ?? [], axesResolved);
  const axisScoreById = new Map(
    axisScoreboard.rows.map((row) => [row.axisId, row]),
  );
  const workspaceValueAxes: WorkspaceValueAxis[] = axesResolved.map((axis) => {
    const score = axisScoreById.get(axis.id);
    return {
      id: axis.id,
      label: axis.label,
      kind: axis.kind,
      metric:
        score && score.neutralRecommend.denom > 0
          ? `중립 추천 ${score.neutralRecommend.count}/${score.neutralRecommend.denom}회`
          : "",
      weak: score?.weak ?? false,
    };
  });

  // 암묵 승인 정책: review 진입 후 48시간 무이견이면 자동 승인.
  // (스윕이 items 의 status/version 을 제자리 갱신하므로 필터 전에 실행)
  let approval: ContentApprovalView = APPROVAL_UNAVAILABLE;
  try {
    approval = await applyApprovalPolicy(params.brand, contentState.items);
  } catch (error) {
    console.error("[content-page] approval policy failed", error);
  }
  const recommendations =
    canManage && brandData
      ? await loadTopicRecommendations({
          brand: params.brand,
          brandName,
          brandCategory: config?.product_category || "",
          brandUrl: config?.brand_url || "",
          brandKeywords: [
            config?.brand_name_en || "",
            ...(config?.brand_keywords ?? []),
          ].filter(Boolean),
          competitors: (config?.competitors ?? []).map((competitor) => ({
            name: competitor.name,
            keywords: competitor.keywords ?? [],
            domains: competitor.domains ?? [],
          })),
          brandData,
          contentItems: contentState.items,
        })
      : [];
  const visibleItems = contentState.items
    .filter((item) => canManage || isContentVisibleToCustomer(item))
    .map((item) => toContentViewItem(item, canManage));

  // 발행물 ↔ 타겟 프롬프트 링크와 발행 후 변화(귀속). 링크 테이블이나 DB
  // 백엔드가 없으면 빈 값으로 조용히 내려간다 — 화면은 그대로 동작한다.
  let targetsByItem = new Map<string, ContentTargetView[]>();
  let attribution: Record<string, ContentItemAttribution> = {};
  let attributionReady = isDbBackend();
  try {
    targetsByItem = await listContentTargetsByItem(
      params.brand,
      visibleItems.map((item) => item.id),
    );
    if (attributionReady && targetsByItem.size > 0) {
      const promptMeta = new Map(
        (brandData?.byPrompt ?? []).map((row) => [
          row.prompt_id,
          { prompt_text: row.prompt_text, category_code: row.category_code },
        ]),
      );
      attribution = await loadContentAttributions({
        brand: params.brand,
        items: visibleItems,
        targetsByItem,
        promptMeta,
      });
    }
  } catch (error) {
    console.error("[content-page] attribution unavailable", error);
  }

  // 콘텐츠 제작 근거 — 타겟 프롬프트 성적·질문군·페르소나·팩트북·인용 채널 조립.
  let factbookState: FactbookState | null = null;
  try {
    factbookState = await loadFactbook(params.brand);
  } catch (error) {
    console.error("[content-page] factbook load failed", error);
  }
  // 최신 성공 생성 run 의 계획·QA 스냅샷 (0020 미적용이면 빈 맵).
  let storedPlans = new Map<string, StoredGenerationPlan>();
  try {
    storedPlans = await loadLatestGenerationPlans(
      params.brand,
      visibleItems.map((item) => item.id),
    );
  } catch (error) {
    console.error("[content-page] generation plans unavailable", error);
  }
  const provenanceByItem: Record<string, ContentProvenance> = {};
  for (const item of visibleItems) {
    const stored = storedPlans.get(item.id);
    const provenance = buildContentProvenance({
      targets: targetsByItem.get(item.id) ?? [],
      byPrompt: brandData?.byPrompt ?? [],
      personas: config?.personas,
      factbook: factbookState,
      citationSummary: brandData?.citationSummary ?? null,
      plan: stored ? parseProvenancePlan(stored.plan, stored.qa) : null,
    });
    if (provenance) provenanceByItem[item.id] = provenance;
  }

  // 고객에게도 전달한다 — "다루는 질문"을 topic 메모가 아니라 실제 타겟
  // 프롬프트 문장으로 보여주기 위함. (프롬프트 목록은 근거 자료 탭에서 이미 공개)
  const promptOptions = (brandData?.byPrompt ?? []).map((row) => ({
    prompt_id: row.prompt_id,
    intent_id: row.intent_id || "",
    category_code: row.category_code,
    prompt_text: row.prompt_text,
  }));

  // ?demo=1 (개발 환경 전용): 고객 검수 액션·발행 후 효과 UI를 실데이터 없이
  // 확인하기 위한 화면 목업. DB에는 아무것도 쓰지 않으며 배포에선 무시된다.
  if (process.env.NODE_ENV === "development" && searchParams?.demo === "1") {
    injectContentDemo(visibleItems, targetsByItem, attribution, promptOptions);
    injectDemoProvenance(provenanceByItem);
    attributionReady = true;
    // 샘플 검수 건은 암묵 승인(48h 자동) 변형 UI를 보여준다.
    approval = {
      ...approval,
      autoApproveAtByItem: {
        ...approval.autoApproveAtByItem,
        [DEMO_REVIEW_ID]: "2026-07-27T19:00:00+09:00",
      },
    };
  }

  return (
    <ContentWorkspace
      key={params.brand}
      brand={params.brand}
      brandName={brandName}
      brandUrl={config?.brand_url || null}
      valueAxes={workspaceValueAxes}
      initialItems={visibleItems}
      storageAvailable={contentState.availability}
      canManage={canManage}
      recommendations={recommendations}
      execution={execution}
      scoring={scoring}
      initialTargets={Object.fromEntries(targetsByItem)}
      attribution={attribution}
      attributionReady={attributionReady}
      promptOptions={promptOptions}
      approval={approval}
      provenance={provenanceByItem}
    />
  );
}
