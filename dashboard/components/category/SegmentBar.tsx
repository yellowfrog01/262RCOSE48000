import { num, pct } from "@/lib/format";

// 4유형 진단 카드 공용 스택 막대.
// 칸 너비 = 개수 비중, 칸 안 표기 = "개수 (퍼센트)" (좁으면 개수만, 더 좁으면 생략).
export interface Segment {
  label: string;
  count: number;
  rate: number; // 0~100
  color: string;
  dark?: boolean; // 옅은 배경(중립/무) → 어두운 글자
}

export function SegmentBar({ segments, size = "md" }: { segments: Segment[]; size?: "md" | "lg" }) {
  const total = segments.reduce((sum, s) => sum + Math.max(s.count, 0), 0) || 1;
  const barH = size === "lg" ? "h-14 rounded-lg" : "h-9 rounded-md";
  const fullText = size === "lg" ? "text-[15px] font-bold" : "text-[12px] font-semibold";
  const numText = size === "lg" ? "text-sm font-bold" : "text-[12px] font-semibold";
  return (
    <div className={`flex w-full overflow-hidden ${barH}`}>
      {segments.map((s, i) => {
        const width = (Math.max(s.count, 0) / total) * 100;
        if (width <= 0) return null;
        const fg = s.dark ? "text-ink-900/80" : "text-white";
        return (
          <div
            key={i}
            className="flex items-center justify-center overflow-hidden px-1.5"
            style={{ width: `${width}%`, background: s.color }}
            title={`${s.label} ${num(s.count)} (${pct(s.rate)})`}
          >
            {width >= 16 ? (
              <span className={`whitespace-nowrap tabular-nums ${fullText} ${fg}`}>
                {num(s.count)} ({pct(s.rate)})
              </span>
            ) : width >= 7 ? (
              <span className={`tabular-nums ${numText} ${fg}`}>{num(s.count)}</span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
