/**
 * 토스뱅크 아티클 스타일 이미지 생성 프롬프트 빌더.
 *
 * 실제 토스 히어로 이미지 2장(직접 다운로드해 육안 확인, 2026-08-10)을 근거로
 * 표지 스타일을 고정했다 — 3D 소프트 렌더링, 텍스트 없음, 주제색 그라디언트,
 * 반짝이 장식, 살짝 기울어진 구도.
 *
 * 본문 이미지는 인포그래픽(글자·라벨 포함)이 아니라 실사(사진) 이미지로
 * 설계한다 — 생성형 모델의 한글 텍스트 렌더링 한계를 아예 피하는 방향
 * (2026-08-10 방향 전환). 비교·데이터는 표나 리스트로만 표현하고, 이미지는
 * 글의 흐름에 맞는 실제 상황 사진 용도로만 쓴다.
 *
 * 이 모듈은 프롬프트 "문자열"만 만든다 — 실제 이미지 API 호출은 하지 않는다
 * (운영자가 복사해 클링 등에서 직접 생성).
 */

export type ImageSlotKind = "hero" | "section";

const HERO_STYLE_GUIDE =
  "3D soft-render illustration in the style of modern Korean fintech app editorial covers " +
  "(clay/glass material, smooth rounded shapes, soft studio lighting, subtle drop shadow), " +
  "single focal subject floating at a slight tilt, small four-point sparkle accents nearby, " +
  "soft single-hue pastel gradient background matching the accent color, generous negative space, " +
  "centered composition, no text, no letters, no logos, no watermark, no realistic human faces";

const SECTION_STYLE_GUIDE =
  "natural, candid photograph (not illustration, not 3D render), soft natural or warm indoor lighting, " +
  "shallow depth of field, realistic everyday setting matching the described moment, " +
  "editorial lifestyle photography style, no text, no letters, no logos, no watermark, no infographic elements";

function normalizeAccentColor(accentColor?: string): string {
  const trimmed = accentColor?.trim();
  return trimmed ? trimmed : "브랜드 포인트 컬러(직접 지정)";
}

/** 표지(히어로) 이미지 — 본문과 분리된 최상단 1장. 3D 소프트 렌더, 텍스트 없음. */
export function buildHeroImagePrompt(
  caption: string,
  accentColor?: string,
): string {
  return [
    `${HERO_STYLE_GUIDE}.`,
    `Subject: ${caption}.`,
    `Accent color: ${normalizeAccentColor(accentColor)}.`,
    "Aspect ratio 16:9, high production quality, editorial cover image.",
  ].join("\n");
}

/** 본문 섹션 이미지 — 글의 흐름에 맞는 실사(사진) 한 장. 텍스트·라벨 없음. */
export function buildSectionImagePrompt(
  caption: string,
  accentColor?: string,
): string {
  return [
    `${SECTION_STYLE_GUIDE}.`,
    `Scene: ${caption}.`,
    `Color mood (props/wardrobe accents only, not filter): ${normalizeAccentColor(accentColor)}.`,
    "Aspect ratio 4:3, high production quality, realistic photography.",
  ].join("\n");
}

export function buildImagePrompt(args: {
  kind: ImageSlotKind;
  caption: string;
  accentColor?: string;
}): string {
  return args.kind === "hero"
    ? buildHeroImagePrompt(args.caption, args.accentColor)
    : buildSectionImagePrompt(args.caption, args.accentColor);
}

export type ImageSlotStatus = "empty" | "filled";

export interface ImageSlot {
  /** 본문 안에서 몇 번째 이미지 자리인지 (0-based, 채워진 자리도 포함). 0번은 표지(히어로). */
  index: number;
  kind: ImageSlotKind;
  status: ImageSlotStatus;
  caption: string;
  /** status가 filled일 때만 존재하는 현재 이미지 URL — 재업로드 시 미리보기용. */
  url?: string;
  /** 원본 마크다운에서 이 자리를 찾기 위한 정확한 매칭 문자열. */
  raw: string;
}

// 그룹1: 아직 채우지 않은 자리 〔이미지: 캡션〕. 그룹2·3: 이미 채운 자리 ![캡션](URL).
const IMAGE_SLOT_PATTERN =
  /〔이미지:\s*([^〕]+)〕|!\[([^\]]*)]\(([^)\s]+)\)/g;

/**
 * body_markdown에서 이미지 자리를 순서대로 추출한다 — 아직 비어 있는 자리(〔이미지: …〕)와
 * 이미 채워진 자리(![캡션](URL)) 둘 다 포함한다. 첫 번째 자리(index 0)는 항상
 * 표지(히어로)로 취급한다 — SYSTEM_PROMPT가 훅보다 앞에 표지 자리를 먼저
 * 쓰도록 강제하기 때문에, 위치만으로 히어로/본문을 구분할 수 있다.
 */
export function parseImageSlots(markdown: string): ImageSlot[] {
  const slots: ImageSlot[] = [];
  let index = 0;
  for (const match of markdown.matchAll(IMAGE_SLOT_PATTERN)) {
    const isEmpty = match[1] !== undefined;
    slots.push({
      index,
      kind: index === 0 ? "hero" : "section",
      status: isEmpty ? "empty" : "filled",
      caption: (isEmpty ? match[1] : match[2]).trim(),
      url: isEmpty ? undefined : match[3],
      raw: match[0],
    });
    index += 1;
  }
  return slots;
}

/** index번째 이미지 자리(비어 있든 이미 채워져 있든)를 새 이미지로 치환한다. */
export function replaceImageSlot(
  markdown: string,
  index: number,
  imageUrl: string,
): string {
  let seen = -1;
  return markdown.replace(
    IMAGE_SLOT_PATTERN,
    (whole, emptyCaption: string | undefined, filledCaption: string | undefined) => {
      seen += 1;
      if (seen !== index) return whole;
      const caption = (emptyCaption ?? filledCaption ?? "").trim();
      return `![${caption}](${imageUrl})`;
    },
  );
}
