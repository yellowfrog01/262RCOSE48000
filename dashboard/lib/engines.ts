// 엔진·언어 단일 정본(대시보드 쪽). 순수 모듈 — 서버 전용 import 금지(클라이언트 컴포넌트도 쓴다).
//
// 정본 데이터는 레포 루트 common/registry.json 이다. Vercel 은 dashboard/ 만 빌드하므로 여기 값을
// 복제하되, tests/engines-registry.test.ts 가 registry.json 과의 일치를 강제한다.
// 엔진·언어를 추가하면 common/registry.json 과 이 파일 두 곳만 고친다.

export const ENGINE_ORDER = [
  "openai",
  "anthropic",
  "gemini",
  "perplexity",
  "searchapi",
  "rufus",
] as const;

export type EngineCode = (typeof ENGINE_ORDER)[number];

export const ENGINE_LABELS: Record<EngineCode, string> = {
  openai: "ChatGPT",
  anthropic: "Claude",
  gemini: "Gemini",
  perplexity: "Perplexity",
  searchapi: "Google AI Overview",
  rufus: "Rufus (Amazon)",
};

export function isEngineCode(value: string): value is EngineCode {
  return (ENGINE_ORDER as readonly string[]).includes(value);
}

/** 등록된 엔진이면 표시 라벨, 아니면 fallback(기본: 코드 그대로). */
export function engineLabel(code: string, fallback?: string): string {
  const normalized = String(code ?? "").trim().toLowerCase();
  if (isEngineCode(normalized)) return ENGINE_LABELS[normalized];
  return fallback ?? code;
}

/** 프롬프트 언어. 첫 항목(ko)이 접미사 없는 prompt_id 의 기본 언어. */
export const LANGS = ["ko", "en", "ja", "zh", "es"] as const;

export type LangCode = (typeof LANGS)[number];

export const DEFAULT_LANG: LangCode = "ko";

export const LANG_LABELS: Record<LangCode, string> = {
  ko: "한국어",
  en: "영어",
  ja: "일본어",
  zh: "중국어",
  es: "스페인어",
};

/** prompt_id 의 `-<LANG>` 접미사(-EN/-JA/-ZH/-ES/-KO …)로 언어를 유도. 없으면 ko. */
export function langFromPromptId(promptId: string): LangCode {
  const upper = String(promptId ?? "").trim().toUpperCase();
  for (const lang of LANGS) {
    if (upper.endsWith(`-${lang.toUpperCase()}`)) return lang;
  }
  return DEFAULT_LANG;
}
