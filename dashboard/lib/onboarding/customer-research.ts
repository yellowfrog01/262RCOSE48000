/**
 * 조사(research) 결과를 고객 화면에 싣기 전에 거른다(순수 — 클라이언트·서버 공용).
 *
 * 조사원은 item.note 에 운영자용 검토 메모("browser_targets 참조", "운영자가 확인해 주세요" 등)와
 * 고객에게 던질 질문을 함께 쓴다. 스키마가 strict 라 필드를 나누지 못하므로 여기서
 * (1) "운영자용" 메모는 통째로 숨기고 (2) 나머지는 문장 단위로 내부 용어가 든 문장을 버리고 (3) 질문 머리말을 뗀다.
 * value 줄에도 같은 규칙(더 좁게)을 쓴다. 고객에게 보일 만한 문장이 남지 않으면 빈 문자열이다.
 */
import type { ResearchItem, ResearchPayload } from "./contracts";

/** 이 접두사로 시작하는 note 는 측정 설계 메모라 고객에게 보이지 않는다. */
export const OPERATOR_NOTE_PREFIX = "운영자용";

/** 고객 폼에서 숨기는 고정 key — 3섹션 자유 서술 질문과 중복. */
export const CUSTOMER_HIDDEN_KEYS = new Set(["local_competitors", "keywords"]);

/** 고객 폼 표시 라벨(기본 항목). */
export const CUSTOMER_LABELS: Record<string, string> = {
  url: "홈페이지·대표 페이지",
  region: "병원 지역",
  specialty: "진료과목",
  platform: "운영·입점 플랫폼",
  channels: "운영 중인 채널 (SNS·블로그)",
  press: "언론보도·수상 이력",
  products: "주력 제품·서비스",
  personas: "주 고객층",
  timing: "성수기·시즌성 (문의가 몰리는 시기)",
  address: "주소·연락처",
  owner_credentials: "대표자 이력",
  booking: "예약·상담 방식",
  coverage_area: "서비스 가능 지역",
  credentials: "자격·보증·AS",
  quote_process: "상담·견적 방식",
  sku_pricing: "주력 제품·가격대",
  certifications: "인증·검증",
  logistics: "배송·환불 정책",
  // AI 오답 감시 기준 항목(2026-11-16). 조사원이 붙인 라벨보다 이 라벨이 앞선다(CUSTOMER_FIXED_LABEL_KEYS).
  phone: "대표 전화번호",
  hours: "진료시간·휴진일",
  staff: "의료진 (이름·직함)",
};

/**
 * 조사원이 쓴 라벨 대신 고정 라벨을 쓰는 key. 기존 항목은 지금처럼 조사원 라벨이 앞선다.
 * 새 항목은 조사원 라벨이 매번 달라("phone 번호(운영자 확인)" 등) 고객 화면에서 고정한다.
 */
export const CUSTOMER_FIXED_LABEL_KEYS = new Set(["phone", "hours", "staff"]);

/** 고객 폼이 보여 줄 항목 라벨. */
export function customerItemLabel(item: Pick<ResearchItem, "key" | "label">): string {
  if (CUSTOMER_FIXED_LABEL_KEYS.has(item.key)) return CUSTOMER_LABELS[item.key];
  const own = item.label.trim();
  if (own && own !== item.key) return own;
  return CUSTOMER_LABELS[item.key] ?? own;
}

/** 운영자·검증 과정을 가리키는 문장은 고객 화면에 맞지 않는다. */
const INTERNAL_SENTENCE =
  /운영자|browser_targets|\bvalue\b|조사원|교차\s*확인|독립\s*출처|\bconfirmed\b|not_found|브라우저\s*후속|\[[^\]]*(?:미확인|처리)[^\]]*\]/i;
/** value 줄은 사실 문구라 확실한 내부 표시만 버린다. */
const INTERNAL_VALUE_LINE = /운영자\s*제공|browser_targets|value에서|운영자가\s*확인|\[[^\]]*(?:미확인|처리)[^\]]*\]/i;
const QUESTION_LABEL = /^\s*(?:고객\s*확인\s*질문|질문\s*\d*\s*개?)\s*[:：]\s*/;

/** note 한 덩어리를 고객에게 보일 질문 문구로. 보일 것이 없으면 "". */
export function customerNote(note: string | null | undefined): string {
  const text = (note ?? "").trim();
  if (!text || text.startsWith(OPERATOR_NOTE_PREFIX)) return "";
  const kept: string[] = [];
  for (const line of text.split(/\n+/)) {
    const stripped = line.replace(QUESTION_LABEL, "").trim();
    if (!stripped) continue;
    const sentences = stripped.split(/(?<=[.!?。])\s+/).filter((sentence) => !INTERNAL_SENTENCE.test(sentence));
    const joined = sentences.join(" ").trim();
    if (joined) kept.push(joined);
  }
  return kept.join("\n");
}

/** value 줄에서 내부 표시가 든 줄을 뺀다. */
export function customerValueLines(lines: readonly string[]): string[] {
  return lines.filter((line) => !INTERNAL_VALUE_LINE.test(line));
}

/**
 * 고객에게 숨길 항목: 고정 숨김 key, 또는 조사원이 추가한 커스텀 key 인데 note 가 "운영자용" 으로 시작하는 것.
 * 기본 항목(CUSTOMER_LABELS 의 key)은 note 가 운영자용이어도 값 확인은 받는다.
 */
export function hiddenFromCustomer(item: Pick<ResearchItem, "key" | "note">): boolean {
  if (CUSTOMER_HIDDEN_KEYS.has(item.key)) return true;
  return !(item.key in CUSTOMER_LABELS) && item.note.trim().startsWith(OPERATOR_NOTE_PREFIX);
}

/** 고객 폼이 항목 아래에 보여 줄 질문. */
export function customerQuestion(item: Pick<ResearchItem, "note">): string {
  return customerNote(item.note);
}

/**
 * 서버에서 고객용 화면으로 넘기기 전에 쓴다 — 내부 메모가 브라우저에 실려 가지 않게 note·value 를 미리 거른다.
 * 숨길 항목은 hiddenFromCustomer 가 계속 true 가 되도록 note 를 "운영자용" 표시만 남긴다.
 */
export function sanitizeResearchForCustomer(research: ResearchPayload | null): ResearchPayload | null {
  if (!research) return research;
  return {
    ...research,
    items: research.items.map((item) => ({
      ...item,
      note: hiddenFromCustomer(item) ? OPERATOR_NOTE_PREFIX : customerNote(item.note),
      value: customerValueLines(item.value),
    })),
  };
}

/**
 * 제출 때 서버(auto-design)가 반드시 요구하는 항목 중 입력 단계에서 미리 확인할 수 있는 것.
 * 서버 규칙의 대체 근거를 그대로 따른다: 지역=region|address|coverage_area, 진료과목=specialty|category, 주소=url|blog.
 * 병원 이름(aliases)은 가입 때 받은 이름으로 채워져 화면에서 비는 일이 드물어 서버 검사에 맡긴다.
 */
export const CLIENT_CHECKED_REQUIRED = [
  { answerKey: "region", label: "병원 지역", alternatives: ["region", "address", "coverage_area"] },
  { answerKey: "specialty", label: "진료과목", alternatives: ["specialty", "category"] },
  { answerKey: "url", label: "홈페이지 또는 블로그 주소", alternatives: ["url", "blog"] },
] as const;

/** 지금 입력 기준으로 비어 있는 필수 항목의 answerKey. texts 는 key → 입력 문자열. */
export function unfilledRequiredKeys(texts: Readonly<Record<string, string | undefined>>): string[] {
  return CLIENT_CHECKED_REQUIRED.filter(
    (field) => !field.alternatives.some((key) => (texts[key] ?? "").trim().length > 0),
  ).map((field) => field.answerKey);
}

export function isRequiredAnswerKey(key: string): boolean {
  return CLIENT_CHECKED_REQUIRED.some((field) => field.answerKey === key);
}

/** 고객 폼 머리말의 분량 안내 — 실제로 답할 칸 수를 센다. 시간은 약속하지 않는다. */
export function formEffortNotice(counts: { questions: number; missing: number; required: number }): string {
  const total = counts.questions + counts.missing + counts.required + 2; // +2: 찾는 이유·경쟁 병원
  return `직접 적어 주실 칸은 모두 ${total}개입니다. 필수 표시가 없는 칸은 모르면 건너뛰셔도 됩니다.`;
}
