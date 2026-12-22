"use client";

import {
  BadgeCheck,
  BookOpenCheck,
  Compass,
  Crosshair,
  Lightbulb,
  ListChecks,
  Quote,
  Target,
  UserRound,
} from "lucide-react";
import type { ContentProvenance } from "@/lib/content/provenance";
import { analyzeBodyCoverage } from "@/lib/content/coverage";
import type {
  ContentLength,
  ContentType,
  ContentViewItem,
} from "@/lib/content/contracts";

/**
 * 콘텐츠 제작 근거 탭 — "왜 이 콘텐츠를 만들었고, 실제로 그 일을 하는가"를
 * 진단 수치와 본문 자체로 증명하는 읽기 전용 결정 보고.
 *
 * 구성(레퍼런스의 전략 분석 결과 구조 차용, 데이터는 전부 우리 진단 산출물):
 * 콘텐츠 핵심 → 답하려는 질문과 성적 → 본문 커버리지 → 타깃 독자 →
 * 형식 선택 이유 → 사실 기준·채널 근거. 수치는 항상 건수/표본 병기.
 */

const TYPE_META: Record<
  ContentType,
  { label: string; rationale: string }
> = {
  guide: {
    label: "가이드",
    rationale: "정보 탐색형 질문에는 단계·기준을 갖춘 가이드가 AI 답변에 인용되기 쉽습니다.",
  },
  comparison: {
    label: "비교",
    rationale: "비교 질문에 답하려면 같은 기준으로 나란히 놓는 비교 형식이 필요합니다.",
  },
  faq: {
    label: "FAQ",
    rationale: "실제 질문 문장을 그대로 다루는 FAQ 형식이 AI 질문 매칭에 유리합니다.",
  },
  case: {
    label: "사례",
    rationale: "실사용 경험을 요구하는 질문에는 사례 형식이 근거로 인용됩니다.",
  },
  care: {
    label: "관리법",
    rationale: "관리·사용법 질문에는 실행 순서가 있는 절차형 콘텐츠가 필요합니다.",
  },
};

const LENGTH_LABEL: Record<ContentLength, string> = {
  short: "짧게 (1,000~1,500자)",
  medium: "보통 (1,800~2,500자)",
  long: "길게 (2,800~3,800자)",
};

function SectionTitle({
  icon: Icon,
  children,
}: {
  icon: typeof Target;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-400">
      <Icon className="h-3.5 w-3.5" /> {children}
    </div>
  );
}

export interface ProvenanceTargetAxis {
  id: string;
  label: string;
  kind: "universal" | "brand";
  /** 축의 현재 성적 한 줄 (없으면 "") */
  metric: string;
  weak: boolean;
}

export function ContentProvenancePanel({
  provenance,
  item,
  fallbackQuestions,
  canManage,
  targetAxis,
}: {
  provenance: ContentProvenance | null;
  item: ContentViewItem;
  /** 성적 데이터가 아직 없는 타겟 프롬프트 문장(연결만 된 상태) */
  fallbackQuestions: string[];
  canManage: boolean;
  /** 이 콘텐츠가 공략하는 가치 축 — 미지정이면 null */
  targetAxis: ProvenanceTargetAxis | null;
}) {
  const targets = provenance?.targets ?? [];
  const losingCount = targets.filter((target) => target.losing).length;

  // 질문 목록의 정본: 성적 있는 타겟 > 성적 없는 타겟 문장 > 주제 메모
  const questionTexts =
    targets.length > 0
      ? targets.map((target) => target.prompt_text)
      : fallbackQuestions.length > 0
        ? fallbackQuestions
        : [item.topic];

  const coverage = item.body_markdown.trim()
    ? analyzeBodyCoverage(item.body_markdown, questionTexts)
    : null;
  const coveredCount = coverage
    ? coverage.questions.filter((question) => question.covered).length
    : 0;

  const typeMeta = TYPE_META[item.content_type];

  return (
    <div className="space-y-4 px-5 pt-5 sm:px-6">
      {/* 1. 콘텐츠 핵심 — 이 콘텐츠가 세상에 주장하는 한 문장 */}
      <div className="rounded-2xl bg-accent-soft/50 p-4">
        <SectionTitle icon={Lightbulb}>콘텐츠 핵심</SectionTitle>
        <p className="mt-1.5 text-sm font-medium leading-relaxed text-teal-900">
          {item.summary?.trim() || item.topic}
        </p>
      </div>

      {/* 1.5 왜 이 콘텐츠인가 — "무엇을 타겟"이 아니라 "약해서 골랐다"의
          인과(진단 → 약점 → 선택)를 수치와 함께 보여준다 */}
      {targetAxis || targets.length > 0 ? (
        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <SectionTitle icon={Crosshair}>왜 이 콘텐츠인가</SectionTitle>
          <ol className="mt-2.5 space-y-2.5">
            {targetAxis ? (
              <li className="flex items-start gap-2.5">
                <span className="mt-0.5 flex h-5 w-9 shrink-0 items-center justify-center rounded-md bg-ink-100 text-[10px] font-bold text-ink-500">
                  진단
                </span>
                <div className="min-w-0 text-xs leading-relaxed text-ink-700">
                  AI 답변에서 우리의{" "}
                  <span className="font-semibold text-ink-900">
                    &lsquo;{targetAxis.label}&rsquo;
                  </span>{" "}
                  <span className="rounded bg-ink-100 px-1 py-0.5 text-[10px] font-semibold text-ink-500">
                    {targetAxis.kind === "brand" ? "브랜드 축" : "보편 축"}
                  </span>{" "}
                  가치는{" "}
                  {targetAxis.metric ? (
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${
                        targetAxis.weak
                          ? "bg-rose-50 text-rose-700"
                          : "bg-ink-100 text-ink-600"
                      }`}
                    >
                      {targetAxis.metric}
                    </span>
                  ) : (
                    "아직 측정 중"
                  )}
                  {targetAxis.weak
                    ? " — 다른 가치보다 전달이 약한 상태입니다."
                    : " 수준입니다."}
                </div>
              </li>
            ) : null}
            <li className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-5 w-9 shrink-0 items-center justify-center rounded-md bg-rose-50 text-[10px] font-bold text-rose-600">
                약점
              </span>
              <div className="min-w-0 text-xs leading-relaxed text-ink-700">
                {losingCount > 0 ? (
                  <>
                    타겟 질문 {targets.length}개 중{" "}
                    <span className="font-semibold text-rose-700">
                      {losingCount}개
                    </span>
                    에서 AI가 우리를 한 번도 선택하지 않았습니다. 답이 없는
                    질문은 경쟁사와 일반 정보가 그 자리를 차지합니다.
                  </>
                ) : targets.length > 0 ? (
                  <>
                    타겟 질문 {targets.length}개에서 아직 우위가 굳지
                    않았습니다 — 근거가 얇으면 다음 감사에서 밀릴 수 있습니다.
                  </>
                ) : (
                  <>이 주제의 질문에 우리 공식 답변이 아직 없습니다.</>
                )}
              </div>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-5 w-9 shrink-0 items-center justify-center rounded-md bg-accent-soft text-[10px] font-bold text-teal-700">
                선택
              </span>
              <div className="min-w-0 text-xs leading-relaxed text-ink-700">
                그래서 {targetAxis ? `'${targetAxis.label}' 가치를 중심에 두고 ` : ""}
                이 질문들에 직접 답하는{" "}
                <span className="font-semibold text-ink-900">
                  {typeMeta.label} 콘텐츠
                </span>
                를 만들어{" "}
                {losingCount > 0 ? "그 공백을 메웁니다." : "근거를 강화합니다."}
              </div>
            </li>
          </ol>
        </div>
      ) : null}

      {/* 2. 답하려는 질문과 현재 성적 — 항상 표시 */}
      <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
        <SectionTitle icon={Target}>
          답하려는 질문 {questionTexts.length}개
          {targets.length > 0 ? " · 현재 성적" : ""}
        </SectionTitle>
        <ul className="mt-2 space-y-1.5">
          {targets.length > 0
            ? targets.map((target, index) => (
                <li
                  key={target.prompt_text}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-ink-50/70 px-3 py-2 text-xs"
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-ink-200/70 px-1 text-[10px] font-bold tabular-nums text-ink-600">
                    {index + 1}
                  </span>
                  <span className="min-w-0 flex-1 text-ink-700">
                    {target.prompt_text}
                  </span>
                  <span
                    className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                      target.losing
                        ? "bg-rose-50 text-rose-700"
                        : "bg-teal-50 text-teal-700"
                    }`}
                  >
                    {target.metric}
                  </span>
                </li>
              ))
            : questionTexts.map((question, index) => (
                <li
                  key={question}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-ink-50/70 px-3 py-2 text-xs"
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-ink-200/70 px-1 text-[10px] font-bold tabular-nums text-ink-600">
                    {index + 1}
                  </span>
                  <span className="min-w-0 flex-1 text-ink-700">{question}</span>
                  <span className="shrink-0 rounded-md bg-ink-100 px-1.5 py-0.5 text-[10px] font-medium text-ink-500">
                    다음 진단에서 성적 추적
                  </span>
                </li>
              ))}
        </ul>
        {provenance && provenance.clusters.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {provenance.clusters.map((cluster) => (
              <span
                key={cluster.label}
                className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft/60 px-2.5 py-1 text-[10px] font-medium text-teal-800"
              >
                <span className="font-semibold">{cluster.label}</span>
                질문 {cluster.promptCount}개 · {cluster.metric}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {/* 3. 본문 커버리지 — 목표한 질문을 본문이 실제로 다루는지 증명 */}
      {coverage ? (
        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SectionTitle icon={ListChecks}>본문 커버리지 · 자동 분석</SectionTitle>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums ${
                coveredCount === coverage.questions.length
                  ? "bg-teal-50 text-teal-700"
                  : "bg-amber-50 text-amber-700"
              }`}
            >
              질문 {coverage.questions.length}개 중 {coveredCount}개 다룸
            </span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-ink-100">
            <div
              className={`h-full rounded-full ${
                coveredCount === coverage.questions.length ? "bg-teal-500" : "bg-amber-500"
              }`}
              style={{
                width: `${
                  coverage.questions.length > 0
                    ? (coveredCount / coverage.questions.length) * 100
                    : 0
                }%`,
              }}
            />
          </div>
          {coverage.headings.length > 0 ? (
            <ol className="mt-3 space-y-1">
              {coverage.headings.map((heading, index) => (
                <li
                  key={`${heading.heading}-${index}`}
                  className="flex items-center gap-2 text-xs text-ink-700"
                >
                  <span className="w-4 shrink-0 text-right text-[10px] tabular-nums text-ink-400">
                    {index + 1}.
                  </span>
                  <span className="min-w-0 flex-1 truncate">{heading.heading}</span>
                  {heading.questionIndex ? (
                    <span className="shrink-0 rounded bg-teal-50 px-1.5 py-0.5 text-[10px] font-semibold text-teal-700">
                      질문 {heading.questionIndex}
                    </span>
                  ) : (
                    <span className="shrink-0 rounded bg-ink-100 px-1.5 py-0.5 text-[10px] font-medium text-ink-500">
                      보강
                    </span>
                  )}
                </li>
              ))}
            </ol>
          ) : null}
          <p className="mt-2 text-[10px] leading-relaxed text-ink-400">
            질문의 핵심 단어가 본문·소제목에 등장하는지로 판정합니다. &ldquo;보강&rdquo;은
            질문 외에 신뢰를 더하는 추가 내용입니다.
          </p>
        </div>
      ) : (
        <div className="rounded-2xl bg-ink-50 px-4 py-3 text-[11px] text-ink-500">
          본문이 작성되면 목표한 질문을 실제로 다루는지 소제목 단위로 자동
          분석해 보여드립니다.
        </div>
      )}

      {/* 3.5 AI 기획 계약 — 계획 호출이 확정한 제목·목차·정책과 QA 실측 */}
      {provenance?.plan ? (
        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SectionTitle icon={ListChecks}>AI 기획 계약 · 생성 시점</SectionTitle>
            {provenance.plan.qa ? (
              <span className="rounded-full bg-ink-100 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-ink-600">
                제품 비중 실측{" "}
                {provenance.plan.qa.product_share_percent === null
                  ? "—"
                  : `${provenance.plan.qa.product_share_percent}%`}
                {" · "}CTA {provenance.plan.qa.cta_count}회
              </span>
            ) : null}
          </div>
          <p className="mt-1.5 text-xs font-medium leading-relaxed text-ink-800">
            확정 가제: {provenance.plan.selected_title}
          </p>
          {provenance.plan.product_policy ? (
            <p className="mt-1 text-[10px] text-ink-500">
              제품 비중 정책 목표 {provenance.plan.product_policy.target_percent}% ·
              최대 {provenance.plan.product_policy.max_percent}% · CTA 최대{" "}
              {provenance.plan.product_policy.cta_max}회
              {provenance.plan.axis_label
                ? ` · 공략 축 '${provenance.plan.axis_label}'`
                : ""}
            </p>
          ) : null}
          <ol className="mt-2 space-y-0.5">
            {provenance.plan.outline.map((section, index) => (
              <li
                key={`${section.heading}-${index}`}
                className={`flex items-center gap-2 text-xs text-ink-700 ${
                  section.level === 3 ? "pl-6" : ""
                }`}
              >
                <span className="shrink-0 rounded bg-ink-100 px-1 text-[10px] font-semibold text-ink-500">
                  H{section.level}
                </span>
                <span className="min-w-0 flex-1 truncate">{section.heading}</span>
                {section.level === 2 && section.budget_percent > 0 ? (
                  <span className="shrink-0 text-[10px] tabular-nums text-ink-400">
                    ~{section.budget_percent}%
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
          <p className="mt-2 text-[10px] leading-relaxed text-ink-400">
            생성 전에 확정된 목차 계약입니다. 본문은 이 구조를 따르며, 제품 비중과
            CTA는 자동 QA가 실측해 상한을 검사했습니다.
          </p>
        </div>
      ) : null}

      {/* 4~5. 타깃 독자 + 형식 선택 */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <SectionTitle icon={UserRound}>타깃 독자</SectionTitle>
          <p className="mt-1.5 text-xs leading-relaxed text-ink-700">
            {provenance?.persona ??
              "브랜드 페르소나가 등록되면 이 콘텐츠가 겨냥하는 독자를 여기에 표시합니다."}
          </p>
        </div>
        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <SectionTitle icon={Compass}>형식 선택</SectionTitle>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {(Object.keys(TYPE_META) as ContentType[]).map((type) => (
              <span
                key={type}
                className={`rounded-md px-2 py-0.5 text-[10px] font-semibold ${
                  type === item.content_type
                    ? "bg-ink-900 text-white"
                    : "bg-ink-50 text-ink-400"
                }`}
              >
                {TYPE_META[type].label}
              </span>
            ))}
          </div>
          <p className="mt-1.5 text-[11px] leading-relaxed text-ink-600">
            {typeMeta.rationale}
          </p>
          <p className="mt-1 text-[10px] text-ink-400">
            분량 {LENGTH_LABEL[item.length]}
          </p>
        </div>
      </div>

      {/* 6. 사실 기준 + 채널 근거 */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <SectionTitle icon={BookOpenCheck}>사실 기준</SectionTitle>
          {provenance?.factbook ? (
            <p className="mt-1.5 text-xs leading-relaxed text-ink-700">
              팩트북 v{provenance.factbook.version} 기준으로 작성
              {provenance.factbook.confirmed ? (
                <span className="ml-1 inline-flex items-center gap-0.5 font-semibold text-teal-700">
                  <BadgeCheck className="h-3 w-3" /> 고객 확인 완료
                </span>
              ) : (
                <span className="ml-1 font-medium text-amber-600">확인 대기 중</span>
              )}
              <span className="mt-1 block text-[11px] leading-relaxed text-ink-500">
                제품 명칭·스펙·인증·허용 표현은 확인된 사실 목록 안에서만
                사용합니다.
              </span>
            </p>
          ) : (
            <p className="mt-1.5 text-xs leading-relaxed text-ink-500">
              팩트북이 확인되면 이 콘텐츠가 따르는 사실 기준을 표시합니다.
            </p>
          )}
        </div>
        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <SectionTitle icon={Quote}>이 시장에서 AI가 인용하는 채널</SectionTitle>
          {provenance && provenance.citationChannels.length > 0 ? (
            <div className="mt-2 space-y-1.5">
              {provenance.citationChannels.map((channel) => (
                <div key={channel.label} className="flex items-center gap-2 text-[11px]">
                  <span className="w-16 shrink-0 truncate font-medium text-ink-600">
                    {channel.label}
                  </span>
                  <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink-100">
                    <span
                      className="block h-full rounded-full bg-accent"
                      style={{ width: `${Math.min(100, channel.pct)}%` }}
                    />
                  </span>
                  <span className="w-9 shrink-0 text-right tabular-nums text-ink-500">
                    {channel.pct.toFixed(0)}%
                  </span>
                </div>
              ))}
              <p className="pt-0.5 text-[10px] leading-relaxed text-ink-400">
                실제 AI 답변의 인용 출처 분포 — 발행 채널을 정할 때의 근거입니다.
              </p>
            </div>
          ) : (
            <p className="mt-1.5 text-xs leading-relaxed text-ink-500">
              인용 출처 진단이 쌓이면 어떤 채널에 발행해야 하는지의 근거를
              표시합니다.
            </p>
          )}
        </div>
      </div>

      {/* 운영자 전용 — 내부 작업 목표 브리프 */}
      {canManage && item.goal ? (
        <div className="rounded-2xl bg-ink-50 p-4">
          <SectionTitle icon={Compass}>작업 목표 · 내부</SectionTitle>
          <p className="mt-1.5 whitespace-pre-line text-xs leading-relaxed text-ink-600">
            {item.goal}
          </p>
        </div>
      ) : null}
    </div>
  );
}
