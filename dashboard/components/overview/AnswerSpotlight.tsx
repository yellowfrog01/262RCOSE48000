import Link from "next/link";
import { Sparkles, ArrowUpRight } from "lucide-react";
import { CATEGORY_LABELS, CATEGORY_COLORS, CATEGORY_ORDER } from "@/lib/constants";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import { coreMetric, severityOf, verdictText, SEVERITY_DOT } from "@/lib/prompts/metrics";
import type { ByPrompt } from "@/types";

// 체인시프트 클론 개요의 "AI 검색 답변 상세보기" 섹션을 우리 진단 데이터로 재구성.
// 외부 정보모델은 차용하지 않고(우리는 4유형·표본수 기반), 카드 레이아웃·시각언어만 빌려옴.
// 각 카드 = 한 프롬프트의 대표 AI 응답. 클릭하면 프롬프트 상세(모달)로 이동.

const MAX_CARDS = 6;

// 응답 미리보기가 있는 프롬프트 중 우리 브랜드가 실제로 언급된 건을 유형별로 골고루 대표 카드로 노출.
function pickAnswers(rows: ByPrompt[]): ByPrompt[] {
  const valid = rows.filter(
    (r) =>
      (r.sample_response_preview || "").trim().length > 0 &&
      (r.mention_count ?? 0) > 0
  );

  const groups: Record<string, ByPrompt[]> = {
    NEUTRAL: [],
    BRAND_ONLY: [],
    COMP_ONLY: [],
    H2H: [],
  };

  for (const r of valid) {
    if (r.category_code in groups) {
      groups[r.category_code].push(r);
    }
  }

  // 각 그룹을 매칭률/승률 등 지표가 우수한 순서대로 정렬
  for (const code of Object.keys(groups)) {
    groups[code].sort((a, b) => coreMetric(b).value - coreMetric(a).value);
  }

  const picked: ByPrompt[] = [];
  const codes = ["NEUTRAL", "BRAND_ONLY", "COMP_ONLY", "H2H"] as const;

  let i = 0;
  while (picked.length < MAX_CARDS) {
    let addedAny = false;
    for (const code of codes) {
      const list = groups[code];
      if (i < list.length) {
        picked.push(list[i]);
        addedAny = true;
        if (picked.length >= MAX_CARDS) break;
      }
    }
    if (!addedAny) break;
    i++;
  }

  return picked;
}

export function AnswerSpotlight({
  brand,
  brandName,
  rows,
  model,
  engineParam = null,
}: {
  brand: string;
  brandName: string;
  rows: ByPrompt[];
  model: string | null;
  engineParam?: string | null;
}) {
  const answers = pickAnswers(rows);
  const engineLabel = (model || "AI 검색").split("[")[0];
  const query = engineParam ? `?engines=${encodeURIComponent(engineParam)}` : "";

  return (
    <section>
      <div className="mb-3">
        <h2 className="text-[16px] font-bold tracking-tight text-ink-900">
          {brandName} 언급 AI 검색 답변 상세보기
        </h2>
        <p className="mt-0.5 text-[12px] text-ink-500">
          잠재 고객의 질문에 AI가 실제로 내놓은 답변입니다 — 카드를 누르면 회차별 전체 응답과 근거를 확인할 수 있어요.
        </p>
      </div>

      {answers.length === 0 ? (
        <DataSlotPlaceholder
          title="언급 답변 대기 중"
          message="이번 회차에는 브랜드가 언급된 대표 답변이 없습니다. 다음 진단에서도 이 상세보기 영역은 같은 위치에 유지됩니다."
          className="min-h-[230px]"
        />
      ) : (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {answers.map((r) => {
          const m = coreMetric(r);
          const sev = severityOf(r);
          const catLabel = CATEGORY_LABELS[r.category_code] || r.category || r.category_code;
          const catColor = CATEGORY_COLORS[r.category_code] || "#71717a";
          return (
            <Link
              key={r.prompt_id}
              href={`/${brand}/prompts/${r.prompt_id}${query}`}
              className="group flex flex-col rounded-2xl border border-hairline bg-surface p-4 transition hover:border-accent/30 hover:bg-ink-100/40"
            >
              {/* 엔진 + 유형 배지 */}
              <div className="mb-3 flex items-center gap-2">
                <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                </span>
                <span className="truncate text-[12px] font-semibold text-ink-700">{engineLabel}</span>
                <span
                  className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold"
                  style={{ color: catColor, backgroundColor: `${catColor}1a` }}
                >
                  {catLabel}
                </span>
              </div>

              {/* 질문 */}
              <p className="mb-2 line-clamp-2 text-[13px] font-medium leading-relaxed text-ink-900">
                {r.prompt_text || "—"}
              </p>

              {/* 응답 미리보기 */}
              <p className="mb-3.5 line-clamp-3 text-[12px] leading-relaxed text-ink-500">
                {r.sample_response_preview}
              </p>

              {/* 푸터 — 표본수 + 핵심지표 + 한 줄 평가 */}
              <div className="mt-auto flex items-center gap-2 border-t border-hairline pt-3">
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${SEVERITY_DOT[sev]}`} />
                <span className="truncate text-[11px] text-ink-500" title={verdictText(r)}>
                  {m.label} <span className="font-semibold tabular-nums text-ink-700">{m.value.toFixed(0)}%</span>
                  <span className="text-ink-400"> · n={m.n}</span>
                </span>
                <ArrowUpRight className="ml-auto h-3.5 w-3.5 shrink-0 text-ink-300 transition group-hover:text-accent" strokeWidth={2} />
              </div>
            </Link>
          );
        })}
      </div>
      )}

      <div className="mt-5 flex justify-center">
        <Link
          href={`/${brand}/prompts${query}`}
          className="rounded-xl border border-hairline bg-surface px-8 py-2.5 text-[13px] font-medium text-ink-600 transition hover:bg-ink-100/60"
        >
          전체 프롬프트 응답 보기
        </Link>
      </div>
    </section>
  );
}
