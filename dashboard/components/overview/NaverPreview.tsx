import { Card } from "@/components/primitives/Card";

/**
 * 네이버 AI 검색 노출 — 미리보기(예시) 카드.
 *
 * ⚠️ 정직성: 아래 수치는 실측이 아니라 제품 로드맵을 보여주는 **예시 화면**이다.
 * 실제 파이프라인(03_run_audit)의 엔진 데이터와 연결돼 있지 않으며, 모든 값에
 * "예시" 라벨을 명시한다. 네이버는 AI 브리핑용 공개 API가 없어(통합검색은
 * SearchAPI/공식 검색 API, AI 브리핑은 스크래핑) 측정 연동은 개발 로드맵 상태다.
 * 실측 연동 시 이 컴포넌트를 실제 엔진 데이터에 바인딩하고 예시 라벨을 제거할 것.
 */
export function NaverPreview({ brandName }: { brandName?: string }) {
  const rows = [
    { label: "통합검색 상위 노출", value: "예시", note: "스마트블록·플레이스" },
    { label: "AI 브리핑 인용", value: "예시", note: "Cue: · AI 검색" },
    { label: "지식스니펫 포함", value: "예시", note: "지식iN·인용" },
  ];

  return (
    <Card
      padding="md"
      className="border border-dashed border-neutral-300 dark:border-neutral-600"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            aria-hidden
            className="inline-block h-2.5 w-2.5 rounded-[3px]"
            style={{ backgroundColor: "#03C75A" }}
          />
          <h3 className="text-sm font-semibold text-neutral-800 dark:text-neutral-100">
            네이버 AI 검색 노출
            {brandName ? (
              <span className="font-normal text-neutral-500"> · {brandName}</span>
            ) : null}
          </h3>
        </div>
        <span className="rounded-full border border-neutral-300 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-neutral-500 dark:border-neutral-600 dark:text-neutral-400">
          예시 · 측정 로드맵
        </span>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-3">
        {rows.map((r) => (
          <div
            key={r.label}
            className="rounded-md border border-neutral-200 bg-neutral-50/60 p-3 dark:border-neutral-700 dark:bg-neutral-800/40"
          >
            <div className="text-[11px] leading-tight text-neutral-500 dark:text-neutral-400">
              {r.label}
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="text-lg font-semibold tabular-nums text-neutral-400 dark:text-neutral-500">
                {r.value}
              </span>
            </div>
            <div className="mt-0.5 text-[10px] text-neutral-400 dark:text-neutral-500">
              {r.note}
            </div>
          </div>
        ))}
      </div>

      <p className="mt-3 text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
        네이버 통합검색·AI 검색(AI 브리핑·Cue:) 노출 측정은 개발 로드맵입니다. 위는 화면 구성을
        보여주는 <span className="font-medium text-neutral-600 dark:text-neutral-300">예시</span>이며,
        실측 수치가 아닙니다. 한국 시장 최대 채널인 네이버를 챗GPT·클로드·제미나이와 동일한
        통제실험 방식으로 측정하는 것이 다음 단계입니다.
      </p>
    </Card>
  );
}
