import { notFound } from "next/navigation";
import {
  BookOpenCheck,
  CalendarClock,
  Compass,
  MessageSquareQuote,
  PlusCircle,
} from "lucide-react";
import {
  ContentStorageUnavailableError,
  listContentItems,
} from "@/lib/content";
import { isContentVisibleToCustomer } from "@/lib/content/contracts";
import { loadContentKnowledge } from "@/lib/content/knowledge";
import { loadBrandData } from "@/lib/report/data";
import { isValidSlug } from "@/lib/paths";
import {
  topicKnowledgeFromContentContext,
  EMPTY_TOPIC_KNOWLEDGE,
  type TopicKnowledge,
} from "@/lib/content/topic-opportunities";
import { buildCeoCitations, buildCeoValueAxes } from "@/lib/ceo-home";
import { CitationTerrainCard } from "@/components/ceo/CeoCitationSources";
import { CeoValueAxisSection } from "@/components/ceo/CeoValueAxisSection";

export const dynamic = "force-dynamic";

const CONTENT_STATUS_LABEL: Record<string, string> = {
  review: "작성 완료 · 검수 중",
  approved: "검수 완료 · 발행 준비",
};

const ADD_ONS = [
  {
    title: "언론·전문 매체 게재",
    body: "AI가 인용하는 외부 매체에 브랜드 콘텐츠를 게재해 인용 기반을 넓힙니다.",
  },
  {
    title: "AI 유입 실측 연동",
    body: "GA4 또는 자체 측정을 연결해 AI 검색에서 온 실제 방문·문의를 집계합니다.",
  },
  {
    title: "브랜드 정보 정비",
    body: "AI가 참조하는 공식 프로필·제품 정보를 일관되게 정리합니다.",
  },
] as const;

export default async function PlanPage({ params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) notFound();

  const [data, knowledgeResult] = await Promise.all([
    loadBrandData(params.brand, null, null, {
      includeCitationSummary: true,
      includeParsedEnrichment: false,
    }),
    loadContentKnowledge(params.brand).catch(() => null),
  ]);
  if (!data) notFound();

  let upcoming: Array<{ id: string; title: string; topic: string; status: string }> = [];
  try {
    const contentState = await listContentItems(params.brand);
    upcoming = contentState.items
      .filter((item) => isContentVisibleToCustomer(item) && item.status !== "published")
      .slice(0, 5)
      .map((item) => ({
        id: item.id,
        title: item.title,
        topic: item.topic,
        status: item.status,
      }));
  } catch (error) {
    if (!(error instanceof ContentStorageUnavailableError)) {
      console.error("[plan-page] content load failed", error);
    }
  }

  const knowledge: TopicKnowledge = knowledgeResult
    ? topicKnowledgeFromContentContext(knowledgeResult.context)
    : EMPTY_TOPIC_KNOWLEDGE;

  // AI 인용 지형 — 인용 "양"이 아니라 "어디에 실려야 하나"의 방향 정보.
  const citations = buildCeoCitations(data.citationSummary);
  // 가치 축 공백 — 아래 발행 계획의 "왜". v8 이전 산출물이면 null(섹션 숨김).
  const valueAxes = await buildCeoValueAxes(params.brand, data.byPrompt);
  const brandName = data.summary?.brand_name || params.brand;

  return (
    <div className="space-y-8 pb-10">
      <header>
        <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-accent">
          <Compass className="h-3.5 w-3.5" /> 앞으로 할 일
        </div>
        <h2 className="text-2xl font-semibold tracking-tight text-ink-900 dark:text-ink-50">
          다음 계획과 콘텐츠 가이드
        </h2>
        <p className="mt-1 text-sm text-ink-500">
          다음 발행 계획과, {brandName}의 콘텐츠가 AI에 잘 인용되기 위한 기준입니다.
        </p>
      </header>

      <CeoValueAxisSection axes={valueAxes} />

      <section>
        <h3 className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-ink-900 dark:text-ink-50">
          <CalendarClock className="h-4 w-4 text-accent" /> 다음 발행 예정
        </h3>
        {upcoming.length > 0 ? (
          <ul className="space-y-2">
            {upcoming.map((item) => (
              <li
                key={item.id}
                className="rounded-2xl border border-hairline bg-surface px-4 py-3.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-semibold text-ink-800 dark:text-ink-100">
                    {item.title}
                  </span>
                  <span className="rounded-full bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-700">
                    {CONTENT_STATUS_LABEL[item.status] ?? item.status}
                  </span>
                </div>
                <p className="mt-1 line-clamp-1 text-[11px] text-ink-500">
                  답하려는 질문: {item.topic}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded-2xl border border-dashed border-ink-200 px-4 py-4 text-xs text-ink-400 dark:border-ink-700">
            다음 진단 결과를 바탕으로 발행 계획이 준비되면 여기에 표시됩니다.
          </p>
        )}
      </section>

      <section>
        <h3 className="mb-1.5 flex items-center gap-1.5 text-sm font-semibold text-ink-900 dark:text-ink-50">
          <BookOpenCheck className="h-4 w-4 text-accent" /> AI는 어떤 자료를 참고하나
        </h3>
        <p className="mb-3 text-[11px] leading-relaxed text-ink-500">
          {brandName} 관련 질문에 AI가 실제로 인용한 출처의 구성입니다. 자체 제작
          콘텐츠를 만들 때도 이 채널·형태를 우선하면 인용될 확률이 높아집니다.
        </p>
        <CitationTerrainCard brand={params.brand} citations={citations} />
      </section>

      {knowledge.canonicalDefinition || knowledge.products.length > 0 ? (
        <section>
          <h3 className="mb-1.5 flex items-center gap-1.5 text-sm font-semibold text-ink-900 dark:text-ink-50">
            <MessageSquareQuote className="h-4 w-4 text-accent" /> 하나의 말 — 공식 표기 기준
          </h3>
          <p className="mb-3 text-[11px] leading-relaxed text-ink-500">
            AI는 여러 콘텐츠가 같은 표현을 쓸 때 브랜드를 하나로 인식합니다. 어떤 채널에
            글을 올리든 아래 표기를 그대로 사용해 주세요.
          </p>
          <div className="rounded-2xl border border-hairline bg-surface px-4 py-4 text-xs">
            {knowledge.canonicalDefinition ? (
              <div className="rounded-xl bg-accent-soft/60 px-3.5 py-3 leading-relaxed text-teal-900 dark:text-teal-100">
                <span className="mr-1.5 font-semibold">공식 소개 문구</span>
                {knowledge.canonicalDefinition}
              </div>
            ) : null}
            {knowledge.products.length > 0 ? (
              <div className="mt-3">
                <div className="text-[11px] font-semibold text-ink-600 dark:text-ink-300">
                  제품 공식 명칭
                </div>
                <ul className="mt-1.5 flex flex-wrap gap-1.5">
                  {knowledge.products.map((product) => (
                    <li
                      key={product.name}
                      className="rounded-lg bg-ink-100 px-2.5 py-1 font-medium text-ink-700 dark:bg-ink-800 dark:text-ink-200"
                    >
                      {product.name}
                      {product.category ? (
                        <span className="ml-1 text-[10px] text-ink-400">{product.category}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-[10px] leading-relaxed text-ink-400">
                  같은 제품을 다른 이름으로 부르면 AI가 별개 제품으로 인식해 성과가 분산됩니다.
                </p>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <section>
        <h3 className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-ink-900 dark:text-ink-50">
          <PlusCircle className="h-4 w-4 text-accent" /> 더 해볼 수 있는 것
        </h3>
        <div className="grid gap-3 sm:grid-cols-3">
          {ADD_ONS.map((addon) => (
            <div
              key={addon.title}
              className="rounded-2xl border border-dashed border-ink-200 px-4 py-4 dark:border-ink-700"
            >
              <div className="text-xs font-semibold text-ink-800 dark:text-ink-100">
                {addon.title}
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed text-ink-500">{addon.body}</p>
              <p className="mt-2 text-[10px] font-medium text-ink-400">
                진행을 원하시면 담당 컨설턴트에게 문의해 주세요.
              </p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
