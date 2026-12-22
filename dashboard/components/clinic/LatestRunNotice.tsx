import { LATEST_RUN_NOTICE } from "@/lib/clinic/diagnosis-copy";

/** 전문가 화면(질문 목록·상세)은 최근 1회 결과라 홈의 월 합산과 다를 수 있다는 안내. */
export function LatestRunNotice() {
  return (
    <p className="mb-4 rounded-xl bg-ink-50 px-3 py-2 text-xs leading-relaxed text-ink-600 dark:bg-zinc-900 dark:text-ink-300">
      {LATEST_RUN_NOTICE}
    </p>
  );
}
