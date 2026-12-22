/**
 * 질문 표시 텍스트 — [v9] 비-ko 질문은 한국어 뜻을 보여주고 원어는 보조 표기.
 *
 * 두 소스가 있다:
 *  - DB/CSV 프롬프트(PromptItem): prompt_text = 원어, prompt_text_ko = 한국어 뜻
 *  - 결과 집계(ByPrompt, 05 산출): prompt_text = 한국어 뜻(있으면), prompt_text_original = 원어
 * 어느 쪽이든 promptDisplayText 가 화면용, promptOriginalText 가 원어(둘이 같으면 빈 문자열).
 */
export type PromptTextLike = {
  prompt_text?: string | null;
  prompt_text_ko?: string | null;
  prompt_text_original?: string | null;
};

export function promptDisplayText(p: PromptTextLike): string {
  const ko = (p.prompt_text_ko ?? "").trim();
  if (ko) return ko;
  return (p.prompt_text ?? "").trim();
}

export function promptOriginalText(p: PromptTextLike): string {
  const original = (p.prompt_text_original ?? "").trim() || (p.prompt_text ?? "").trim();
  return original && original !== promptDisplayText(p) ? original : "";
}
