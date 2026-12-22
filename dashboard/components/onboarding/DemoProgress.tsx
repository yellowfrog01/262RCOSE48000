"use client";

import { useEffect } from "react";
import { Loader2 } from "lucide-react";

const stages = {
  created: ["공개 정보 조사 중", "awaiting_customer", "onboarding"],
  generating: ["진단 질문 생성 중", "prompts_review", "prompts"],
  audit_ready: ["첫 AI 진단 진행 중", "live", ""],
} as const;

/** 로컬 발표에서만 사용한다. 실제 상태 전환과 최소 표시 시간이 모두 충족되어야 이동한다. */
export function DemoProgress({ brand, stage, delay }: {
  brand: string;
  stage: keyof typeof stages;
  delay: number;
}) {
  const [label, target, path] = stages[stage];
  useEffect(() => {
    const controller = new AbortController();
    async function check() {
      try {
        const response = await fetch(`/api/brands/${brand}/onboarding`, {
          cache: "no-store", signal: controller.signal,
        });
        if (response.ok && (await response.json()).state?.status === target) {
          window.location.replace(path ? `/${brand}/${path}` : `/${brand}`);
          return;
        }
      } catch {
        // 개발 서버가 다시 컴파일되는 동안에는 다음 조회에서 재시도한다.
      }
      if (!controller.signal.aborted) timer = window.setTimeout(check, 1000);
    }
    let timer = window.setTimeout(check, delay * 1000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [brand, delay, path, target]);

  return (
    <div role="status" className="rounded-xl border border-hairline bg-surface p-8">
      <h1 className="flex items-center gap-3 text-xl font-bold">
        <Loader2 className="animate-spin text-accent" />{label}
      </h1>
      <p className="mt-3 text-sm text-ink-600">준비가 끝나면 다음 화면으로 자동 이동합니다.</p>
    </div>
  );
}
