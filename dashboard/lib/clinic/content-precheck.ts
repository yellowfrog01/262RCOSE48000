import type { ContentItem } from "../content/contracts";
import type { GeneratedContentDraft } from "../content/execution-contracts";
import { parseImageSlots } from "../content/image-prompts";
import { checkTossStructure } from "../content/qa";

/**
 * 유료 판정 전에 원고 모양만 본다(무과금). 2026-11-07 시범에서 원고가 본문 약 500자에서 빈 H2 로 끝났는데,
 * 그대로 판정에 넘겨 구조 실패 4건(병원 이름·FAQ·H2·이미지)과 판정 비용이 함께 나갔다.
 *
 * JSON 이 정상으로 파싱됐다면 max_tokens 잘림이 아니다(구조화 출력은 잘리면 JSON 이 깨진다).
 * 그래서 stop_reason 과 출력 토큰을 함께 기록하고, 잘림(max_tokens)과 조기 종료(end_turn 인데 짧음)를 따로 가린다.
 */

export type PrecheckCode =
  | "draft_truncated"
  | "draft_stopped_unexpectedly"
  | "body_too_short"
  | "empty_section"
  | "image_style_text"
  | "structure_incomplete";

export interface PrecheckIssue {
  code: PrecheckCode;
  message: string;
}

export interface PrecheckResult {
  issues: PrecheckIssue[];
  /**
   * 실패로 보지 않는 지적. 이미지 자리가 목표(표지 포함 4곳)보다 적은 것은 고객이 이미지를 더 넣으면 되므로
   * 다시 쓰지 않는다(시범 2026-11-08: 2,000자 원고가 "이미지 3곳뿐" 하나로 최종 실패).
   */
  warnings: PrecheckIssue[];
  /** 본문 글자 수(이미지 자리·마크다운 기호·공백 제외). */
  bodyChars: number;
  /**
   * true 면 고치지 말고 처음부터 다시 쓴다. 잘리거나 짧게 끝난 원고를 "지적된 항목만 고치고 나머지는 유지"로
   * 고치게 하면 짧은 원고가 그대로 남는다.
   */
  rewrite: boolean;
}

/** 목표 분량 하한(LENGTH_GUIDE)의 60%. 이보다 짧으면 일찍 끝난 원고로 본다. */
export const MIN_BODY_CHARS: Record<ContentItem["length"], number> = {
  short: 600,
  medium: 1_080,
  long: 1_680,
};

const IMAGE_MARKER = /〔이미지:[^〕]*〕|!\[[^\]]*]\([^)]*\)/g;

export function bodyCharCount(markdown: string): number {
  return markdown
    .replace(IMAGE_MARKER, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`>|\-]/g, "")
    .replace(/\s+/g, "").length;
}

/** 내용 없이 다음 제목이나 글 끝을 만나는 제목. 이미지 자리만 있는 것도 빈 섹션이다. */
export function emptyHeadings(markdown: string): string[] {
  const lines = markdown.split("\n");
  const empty: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const heading = /^(#{2,3})\s+(.*)$/.exec(lines[i].trim());
    if (!heading) continue;
    const level = heading[1].length;
    let hasContent = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j].trim();
      const next = /^(#{1,6})\s/.exec(line);
      // 하위 제목(H2 아래 H3)은 그 아래 내용이 있으면 상위 섹션도 내용이 있는 것으로 본다.
      if (next && next[1].length <= level) break;
      if (next) continue;
      if (line.replace(IMAGE_MARKER, "").trim()) {
        hasContent = true;
        break;
      }
    }
    if (!hasContent) empty.push(heading[2].trim() || "(빈 제목)");
  }
  return empty;
}

// 이미지 도구용 영문 스타일 지시(lib/content/image-prompts.ts 의 HERO/SECTION_STYLE_GUIDE 계열)가 본문에 새어 나온 흔적.
const STYLE_WORDS =
  /\b(?:photograph|photography|photorealistic|illustration|render(?:ing)?|lighting|depth of field|aspect ratio|editorial|composition|negative space|watermark|no text|no letters|no logos|pastel|gradient|studio|candid|high production quality|style)\b/i;

/** 영어 낱말이 넷 이상 이어지고 스타일 낱말이 들어 있는 줄·캡션. 병원 영문명 한두 낱말은 걸리지 않는다. */
function looksLikeStyleText(text: string): boolean {
  const words = text.match(/[A-Za-z][A-Za-z'/-]*/g) ?? [];
  return words.length >= 4 && STYLE_WORDS.test(text);
}

export function styleTextLeaks(markdown: string): string[] {
  const leaks: string[] = [];
  for (const slot of parseImageSlots(markdown)) {
    if (looksLikeStyleText(slot.caption)) leaks.push(slot.caption);
  }
  for (const raw of markdown.replace(IMAGE_MARKER, "").split("\n")) {
    const line = raw.trim();
    if (line && looksLikeStyleText(line)) leaks.push(line);
  }
  return leaks;
}

const STRUCTURE_CODES = new Set([
  "hook_missing",
  "summary_section_missing",
  "faq_section_missing",
  "image_slot_missing",
  "content_depth_insufficient",
]);
/** 판정 전 점검과 월간 관문이 실패로 보지 않는 구조 지적. */
export const STRUCTURE_WARNING_CODES: ReadonlySet<string> = new Set(["image_count_below_target"]);

export function precheckDraft(args: {
  draft: GeneratedContentDraft;
  length: ContentItem["length"];
  stopReason: string | null;
}): PrecheckResult {
  const { draft, length, stopReason } = args;
  const issues: PrecheckIssue[] = [];
  const warnings: PrecheckIssue[] = [];
  const body = draft.body_markdown;
  const bodyChars = bodyCharCount(body);
  let rewrite = false;

  if (stopReason === "max_tokens") {
    rewrite = true;
    issues.push({
      code: "draft_truncated",
      message: "응답이 출력 한도에서 잘렸습니다. 같은 구조로 처음부터 끝까지 완성하세요.",
    });
  } else if (stopReason && stopReason !== "end_turn") {
    rewrite = true;
    issues.push({
      code: "draft_stopped_unexpectedly",
      message: `응답이 정상적으로 끝나지 않았습니다(${stopReason}). 처음부터 완성된 원고를 다시 쓰세요.`,
    });
  }

  const min = MIN_BODY_CHARS[length];
  if (bodyChars < min) {
    rewrite = true;
    issues.push({
      code: "body_too_short",
      message: `본문이 ${bodyChars}자에서 끝났습니다(최소 ${min}자). 훅·3줄 요약·본문 섹션·자주 묻는 질문·결론까지 목표 분량으로 끝까지 쓰세요.`,
    });
  }

  const empty = emptyHeadings(body);
  if (empty.length > 0) {
    rewrite = true;
    issues.push({
      code: "empty_section",
      message: `내용 없는 제목이 있습니다: ${empty.map((title) => `"${title}"`).join(", ")}. 모든 제목 아래에 본문을 쓰고, 글을 제목으로 끝내지 마세요.`,
    });
  }

  const leaks = styleTextLeaks(body);
  if (leaks.length > 0) {
    issues.push({
      code: "image_style_text",
      message: `본문에 이미지 제작용 영문 지시문이 들어 있습니다: "${leaks[0].slice(0, 80)}". 이미지 캡션은 한국어로 장면만 짧게 쓰고, 조명·화풍·비율 같은 제작 지시는 쓰지 마세요.`,
    });
  }

  for (const issue of checkTossStructure(body, length).hard) {
    if (STRUCTURE_CODES.has(issue.code)) issues.push({ code: "structure_incomplete", message: issue.message });
    else if (STRUCTURE_WARNING_CODES.has(issue.code)) warnings.push({ code: "structure_incomplete", message: issue.message });
  }

  return { issues, warnings, bodyChars, rewrite };
}
