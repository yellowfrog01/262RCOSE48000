import { Card } from "@/components/primitives/Card";
import type { PromptItem } from "@/lib/prompts";
import { promptDisplayText, promptOriginalText } from "@/lib/prompts/display";

/**
 * 감사 전(온보딩 프롬프트 검수 단계) 프롬프트 정의 목록 — 읽기 전용.
 * PromptTable 은 감사 결과(by_prompt) 계약이라 여기서는 쓰지 않는다.
 */

const CATEGORY_ORDER = ["NEUTRAL", "BRAND_ONLY", "H2H", "COMP_ONLY"] as const;

const CATEGORY_DESCRIPTIONS: Record<string, { label: string; hint: string }> = {
  NEUTRAL: {
    label: "중립 질문",
    hint: "브랜드를 밝히지 않고 AI에게 추천을 묻는 질문 — 자연 노출을 측정합니다.",
  },
  BRAND_ONLY: {
    label: "자사 지명 질문",
    hint: "우리 브랜드를 직접 언급하며 묻는 질문 — AI가 우리를 어떻게 설명하는지 봅니다.",
  },
  H2H: {
    label: "직접 비교 질문",
    hint: "우리와 경쟁사를 함께 놓고 비교를 요청하는 질문입니다.",
  },
  COMP_ONLY: {
    label: "경쟁사 질문",
    hint: "경쟁사를 언급한 상황에서 AI가 우리를 대안으로 꺼내는지 봅니다.",
  },
};

export function PromptDefinitionList({ prompts }: { prompts: PromptItem[] }) {
  const active = prompts.filter((prompt) => prompt.active !== false);
  const byCategory = new Map<string, PromptItem[]>();
  for (const prompt of active) {
    const key = prompt.category_code || "NEUTRAL";
    byCategory.set(key, [...(byCategory.get(key) ?? []), prompt]);
  }
  const orderedCategories = [
    ...CATEGORY_ORDER.filter((code) => byCategory.has(code)),
    ...Array.from(byCategory.keys()).filter(
      (code) => !(CATEGORY_ORDER as readonly string[]).includes(code),
    ),
  ];

  return (
    <div className="space-y-5">
      {orderedCategories.map((code) => {
        const rows = byCategory.get(code) ?? [];
        const meta = CATEGORY_DESCRIPTIONS[code] ?? { label: code, hint: "" };
        return (
          <Card key={code} className="p-5">
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="text-base font-semibold">
                {meta.label}{" "}
                <span className="text-sm font-normal text-zinc-400">{rows.length}개</span>
              </h2>
            </div>
            {meta.hint ? <p className="mt-0.5 text-xs text-zinc-500">{meta.hint}</p> : null}
            <ol className="mt-3 space-y-2">
              {rows.map((prompt) => (
                <li
                  key={prompt.prompt_id}
                  className="rounded-md border border-zinc-100 bg-zinc-50/50 px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900"
                >
                  {promptDisplayText(prompt)}
                  {promptOriginalText(prompt) ? (
                    <div className="mt-0.5 text-xs text-zinc-400" lang={prompt.lang || undefined}>
                      {promptOriginalText(prompt)}
                    </div>
                  ) : null}
                </li>
              ))}
            </ol>
          </Card>
        );
      })}
    </div>
  );
}
