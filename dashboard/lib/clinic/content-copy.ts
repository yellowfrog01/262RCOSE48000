/**
 * 병원 콘텐츠 화면의 문구와 복사용 변환(순수, 브라우저·서버 공용). node 전용 모듈을 import 하지 않는다.
 */
import type { ClinicImagePrompt } from "../content/contracts";

/**
 * 내용 확인 문구. 변호사 회신 전까지는 초안이다 — 바꿀 때는 이 상수만 고친다.
 * 확인 기록(content_confirmations)은 문구를 저장하지 않고 본문 해시만 저장하므로, 문구를 바꿔도 기존 기록은 유효하다.
 */
export const CONFIRM_STATEMENT = "내용을 읽었고, 사실이 맞는지 확인했습니다. 게시 책임은 병원에 있습니다.";
export const CONFIRM_STATEMENT_STATUS: "draft_pending_legal" | "final" = "draft_pending_legal";
export const CONFIRM_CHECK_LABEL = "내용을 확인했습니다";
export const COPY_LOCKED_HINT = "글을 읽고 아래 확인란에 체크하면 복사할 수 있습니다.";
export const STALE_CONTENT_TEXT = "글 내용이 바뀌었습니다. 화면을 새로고침한 뒤 다시 확인해 주세요.";
export const URL_SAVED_TEXT = "게시 주소를 저장했습니다.";

/**
 * 월간 글의 "원장님 확인 필요" 표시 한 건. 의료광고 판정에서 review(단정할 수 없음)로 나온 문장이다.
 * block 은 글이 통과하지 못하므로 여기 오지 않는다. 저장 위치: content_generation_runs.qa_json.review_notes.
 */
export interface ClinicReviewNote {
  clause: string;
  sentence: string;
  reason: string;
}

export const REVIEW_NOTES_TITLE = "원장님 확인 필요";
export const REVIEW_NOTES_INTRO =
  "아래 문장은 의료광고 기준에 걸릴 수 있어 표시해 두었습니다. 사실과 맞는지, 이대로 게시해도 되는지 확인해 주세요. 고치고 싶으면 운영팀에 알려 주세요.";
export const REVIEW_CONFIRM_CHECK_LABEL = "표시된 문장까지 확인했습니다";

const REVIEW_PLAIN_REASON: Record<string, string> = {
  "56-2-1": "아직 평가받지 않은 새 의료기술처럼 읽힐 수 있어요.",
  "56-2-2": "효과를 장담하거나 후기처럼 읽힐 수 있어요.",
  "56-2-3": "사실과 다르게 읽힐 수 있어요. 사실이 맞는지 봐 주세요.",
  "56-2-4": "다른 병원과 비교하는 것처럼 읽힐 수 있어요.",
  "56-2-5": "다른 병원을 낮추는 것처럼 읽힐 수 있어요.",
  "56-2-6": "시술 장면을 직접 보여 주는 것처럼 읽힐 수 있어요.",
  "56-2-7": "부작용·주의사항 안내가 부족해 보일 수 있어요.",
  "56-2-8": "근거를 확인하기 어려운 과장으로 읽힐 수 있어요.",
  "56-2-9": "법적 근거가 없는 자격·명칭처럼 읽힐 수 있어요.",
  "56-2-10": "기사나 전문가 의견을 빌린 광고처럼 읽힐 수 있어요.",
  "56-2-11": "심의 관련 표현으로 읽힐 수 있어요.",
  "56-2-12": "외국인 환자 유치 광고처럼 읽힐 수 있어요.",
  "56-2-13": "비용 할인·면제 광고처럼 읽힐 수 있어요.",
  "56-2-14": "상·인증·추천을 내세우는 것처럼 읽힐 수 있어요.",
};

/** 표시 사유 한 줄(쉬운 말). 모르는 호면 일반 문구. */
export function reviewNotePlainReason(clause: string): string {
  return REVIEW_PLAIN_REASON[clause] ?? "광고 기준에 걸릴 수 있는 표현이에요.";
}

export const KIND_LABEL: Record<"gap" | "strength", string> = {
  gap: "부족한 주제",
  strength: "강점 강화",
};

const IMAGE_SLOT = /〔이미지:\s*[^〕]*〕|!\[[^\]]*]\([^)\s]*\)/g;

/** 본문의 이미지 자리(〔이미지: …〕, ![…](…))를 "[이미지 자리: N]" 로 바꾼다. N 은 1부터. */
export function withImagePlaceholders(markdown: string): string {
  let n = 0;
  return markdown.replace(IMAGE_SLOT, () => {
    n += 1;
    return `[이미지 자리: ${n}]`;
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const isTableSeparator = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const tableCells = (line: string) =>
  line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());

function stripInline(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1$2")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}

/** 네이버 블로그 등에 붙여 넣을 평문. 마크다운 기호를 걷어 내고 이미지 자리는 표시로 남긴다. */
export function markdownToPlainText(markdown: string): string {
  const lines = withImagePlaceholders(markdown).replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const raw of lines) {
    if (isTableSeparator(raw) && raw.includes("-") && raw.includes("|")) continue;
    let line = raw;
    if (/^\s*\|.*\|\s*$/.test(line)) {
      out.push(tableCells(line).map(stripInline).join(" | "));
      continue;
    }
    line = line
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s*>\s?/, "")
      .replace(/^\s*[-*+]\s+/, "• ");
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("");
      continue;
    }
    out.push(stripInline(line).replace(/\s+$/, ""));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function inlineHtml(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" rel="noopener noreferrer" target="_blank">$1</a>',
    );
}

/**
 * HTML 편집기에 붙여 넣을 HTML. 모든 글자를 먼저 이스케이프하고 허용한 태그만 다시 만든다 —
 * 스크립트·이벤트 속성·javascript: 링크는 만들어지지 않는다(링크는 http/https 만).
 */
export function markdownToHtml(markdown: string): string {
  const lines = withImagePlaceholders(markdown).replace(/\r\n?/g, "\n").split("\n");
  const html: string[] = [];
  let paragraph: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | null = null;
  let table: string[][] | null = null;

  const flushParagraph = () => {
    if (paragraph.length) html.push(`<p>${paragraph.map(inlineHtml).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list) html.push(`<${list.tag}>${list.items.map((item) => `<li>${inlineHtml(item)}</li>`).join("")}</${list.tag}>`);
    list = null;
  };
  const flushTable = () => {
    if (table && table.length) {
      const [head, ...body] = table;
      html.push(
        `<table><thead><tr>${head.map((c) => `<th>${inlineHtml(c)}</th>`).join("")}</tr></thead>` +
          `<tbody>${body.map((row) => `<tr>${row.map((c) => `<td>${inlineHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
      );
    }
    table = null;
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushTable();
  };

  for (const line of lines) {
    if (!line.trim()) {
      flushAll();
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushParagraph();
      flushList();
      if (isTableSeparator(line)) continue;
      (table ??= []).push(tableCells(line));
      continue;
    }
    flushTable();
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      const level = Math.min(heading[1].length, 4);
      html.push(`<h${level}>${inlineHtml(heading[2].trim())}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushAll();
      html.push("<hr>");
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushParagraph();
      const tag = bullet ? "ul" : "ol";
      if (list && list.tag !== tag) flushList();
      (list ??= { tag, items: [] }).items.push((bullet ?? numbered)![1]);
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      flushAll();
      html.push(`<blockquote>${inlineHtml(quote[1])}</blockquote>`);
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushAll();
  return html.join("\n");
}

/** 글을 올리는 곳. 곳마다 복사 방식이 다르다. */
export type ContentDestination =
  | "naver_blog"
  | "website"
  | "plain"
  | "naver_place"
  | "google_profile"
  | "kakao_channel"
  | "instagram"
  | "facebook_threads";

export const DESTINATION_GROUPS: ReadonlyArray<{ label: string; options: ReadonlyArray<{ value: ContentDestination; label: string }> }> = [
  {
    label: "글 전체 올리기",
    options: [
      { value: "naver_blog", label: "네이버 블로그" },
      { value: "website", label: "홈페이지·다른 블로그" },
      { value: "plain", label: "기타(글자만)" },
    ],
  },
  {
    label: "짧은 소식 올리기",
    options: [
      { value: "naver_place", label: "네이버 플레이스 소식" },
      { value: "google_profile", label: "구글 비즈니스 프로필" },
      { value: "kakao_channel", label: "카카오톡 채널 소식" },
      { value: "instagram", label: "인스타그램" },
      { value: "facebook_threads", label: "페이스북·스레드" },
    ],
  },
];

const FULL_POST_DESTINATIONS: ReadonlySet<ContentDestination> = new Set(["naver_blog", "website", "plain"]);
const ALL_DESTINATIONS: ReadonlySet<string> = new Set(DESTINATION_GROUPS.flatMap((group) => group.options.map((option) => option.value)));

export const isShortDestination = (destination: ContentDestination) => !FULL_POST_DESTINATIONS.has(destination);
export const isContentDestination = (value: unknown): value is ContentDestination => typeof value === "string" && ALL_DESTINATIONS.has(value);

/** 제목 칸이 따로 있으므로 본문 첫 줄의 큰 제목은 복사에서 뺀다. */
export function stripLeadingTitle(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n").replace(/^\s*#\s+[^\n]*\n*/, "");
}

/** 표를 "첫 칸 + 항목: 값" 목록으로 푼다. 표가 그대로 붙지 않는 편집기용. */
export function tablesToLists(markdown: string): string {
  const out: string[] = [];
  let rows: string[][] = [];
  const flush = () => {
    const [head, ...body] = rows;
    for (const row of body) {
      out.push(`**${row[0] ?? ""}**`, "");
      row.slice(1).forEach((cell, index) => out.push(`- ${head[index + 1] ?? ""}: ${cell}`));
      out.push("");
    }
    rows = [];
  };
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (!isTableSeparator(line)) rows.push(tableCells(line));
      continue;
    }
    if (rows.length) flush();
    out.push(line);
  }
  if (rows.length) flush();
  return out.join("\n");
}

/** 네이버 블로그용 서식: 표는 목록으로, 소제목은 굵은 글씨로. */
export function markdownToNaverHtml(markdown: string): string {
  return markdownToHtml(tablesToLists(stripLeadingTitle(markdown))).replace(/<h([1-4])>(.*?)<\/h\1>/g, "<p><strong>$2</strong></p>");
}

export function markdownToNaverText(markdown: string): string {
  return markdownToPlainText(tablesToLists(stripLeadingTitle(markdown)));
}

export function imageSlotCount(markdown: string): number {
  return markdown.match(IMAGE_SLOT)?.length ?? 0;
}

export const IMAGE_SLOT_SAVE_CHECK = "본문의 '[이미지 자리]' 문구를 이미지로 바꾸거나 지우셨나요?";

/**
 * 짧은 소식: 새 글을 만들지 않고, 병원이 확인한 제목과 요약에 전문 링크만 붙인다.
 * 링크가 눌리지 않는 인스타그램은 프로필 링크로 안내한다.
 */
export function shortPostParts(
  post: { title: string; summary: string; body_markdown: string },
  url: string | null,
  destination: ContentDestination,
): { title: string; summary: string; link: string } {
  const summary =
    post.summary.trim() ||
    markdownToPlainText(stripLeadingTitle(post.body_markdown))
      .split("\n")
      .find((line) => line.trim() && !line.startsWith("[이미지 자리")) ||
    "";
  const link = destination === "instagram" ? "자세한 내용은 프로필 링크에서 확인해 주세요." : url ? `자세한 내용: ${url}` : "";
  return { title: post.title.trim(), summary: summary.trim(), link };
}

export function shortPostText(
  post: { title: string; summary: string; body_markdown: string },
  url: string | null,
  destination: ContentDestination,
): string {
  const { title, summary, link } = shortPostParts(post, url, destination);
  return [title, summary, link].filter(Boolean).join("\n\n");
}

export function destinationLabel(destination: ContentDestination): string {
  for (const group of DESTINATION_GROUPS) {
    const found = group.options.find((option) => option.value === destination);
    if (found) return found.label;
  }
  return "";
}

/** 미리보기 전용: 복사 HTML 의 이미지 자리 문단을 눈에 보이는 빈 칸으로 바꾼다. 복사 내용은 바꾸지 않는다. */
export function withPreviewImageSlots(html: string, captions: readonly string[]): string {
  return html.replace(/<p>\[이미지 자리: (\d+)\]<\/p>/g, (_, n: string) => {
    const caption = captions[Number(n) - 1];
    return `<div data-image-slot="">이미지 자리 ${n}${caption ? ` · ${escapeHtml(caption)}` : ""}</div>`;
  });
}

/** 이미지 프롬프트 한 건을 복사용 한 덩어리로. prompt 와 avoid 를 한 글에 담는다. */
export function imagePromptCopyText(entry: Pick<ClinicImagePrompt, "prompt" | "avoid">): string {
  const avoid = entry.avoid.trim();
  return avoid ? `${entry.prompt.trim()}\n\n피해야 할 것: ${avoid}` : entry.prompt.trim();
}
