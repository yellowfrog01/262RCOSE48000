import { Info } from "lucide-react";

/** 제목 옆 ⓘ 도움말. 클릭하면 한두 문장 풀이가 펼쳐진다(서버 컴포넌트, JS 불필요). */
export function MetricHelp({ text, label = "이 숫자는?" }: { text: string; label?: string }) {
  return (
    <details className="relative inline-block align-middle">
      <summary
        aria-label={label}
        title={label}
        className="flex h-6 w-6 cursor-pointer select-none list-none items-center justify-center rounded-full text-ink-500 hover:text-accent [&::-webkit-details-marker]:hidden"
      >
        <Info className="h-4 w-4" />
      </summary>
      <p className="absolute left-1/2 z-20 mt-1 w-[min(18rem,70vw)] -translate-x-1/2 break-keep rounded-xl border border-hairline bg-surface p-3 text-[13px] font-normal leading-relaxed text-ink-700 shadow-lg dark:text-ink-200">
        {text}
      </p>
    </details>
  );
}
