import { z } from "zod";

/**
 * 브랜드 팩트북 — "콘텐츠에 쓸 수 있는 사실"의 정본.
 *
 * 사실확인 비용을 콘텐츠 건별 검수에서 온보딩 1회 확인으로 옮기는 장치다.
 * 고객이 확인(confirm)한 버전 안의 사실만 콘텐츠에 쓰는 것을 원칙으로 하면,
 * 건별 검수는 "팩트북 밖 주장"이 감지된 예외에만 필요해진다.
 */

const entry = z.string().trim().min(1).max(500);
const entryList = z.array(entry).max(50).default([]);

export const FactbookPayloadSchema = z
  .object({
    naming: entryList, // 정식 명칭·표기 원칙 (하나의 이름으로 통일)
    products: entryList, // 제품·스펙 확정 사실
    certifications: entryList, // 인증·확정 수치
    claims: entryList, // 콘텐츠에 쓸 수 있는 주장
    restrictions: entryList, // 쓰지 않을 표현 (법적 가드 포함)
    notes: entryList, // 기타 참고
  })
  .strict();

export type FactbookPayload = z.infer<typeof FactbookPayloadSchema>;

export const EMPTY_FACTBOOK_PAYLOAD: FactbookPayload = {
  naming: [],
  products: [],
  certifications: [],
  claims: [],
  restrictions: [],
  notes: [],
};

export interface FactbookSectionMeta {
  key: keyof FactbookPayload;
  label: string;
  hint: string;
  placeholder: string;
}

export const FACTBOOK_SECTIONS: readonly FactbookSectionMeta[] = [
  {
    key: "naming",
    label: "정식 명칭 · 표기 원칙",
    hint: "브랜드·제품을 부르는 공식 이름. 콘텐츠는 항상 이 표기만 사용합니다.",
    placeholder: "예) 제품 정식 명칭은 '예시병원' 하나로 통일 (요실금치료기 등 별칭 사용 금지)",
  },
  {
    key: "products",
    label: "제품 · 스펙 확정 사실",
    hint: "제품 구성, 사용 방식, 스펙 등 확정된 사실만 적습니다.",
    placeholder: "예) 저주파(EMS) 방식 케겔 운동 보조기기, 강도 10단계 조절",
  },
  {
    key: "certifications",
    label: "인증 · 확정 수치",
    hint: "인증 번호, 시험 성적, 공식 수치. 콘텐츠 속 숫자는 여기 있는 것만 씁니다.",
    placeholder: "예) KC 인증 번호 XU-XXXXX-XXXXX",
  },
  {
    key: "claims",
    label: "쓸 수 있는 주장",
    hint: "콘텐츠에서 말해도 되는 효용·차별점 표현.",
    placeholder: "예) '올바른 수축 부위 인지를 돕는다'는 표현 사용 가능",
  },
  {
    key: "restrictions",
    label: "쓰지 않을 표현",
    hint: "법적 리스크가 있거나 브랜드가 원치 않는 표현. 발행 전 자동 검사 대상입니다.",
    placeholder: "예) '치료', '완치' 등 의료 효능 단정 표현 금지 (비의료기기)",
  },
  {
    key: "notes",
    label: "기타 참고",
    hint: "위 분류에 안 들어가는 참고 사항.",
    placeholder: "예) 브랜드 톤은 존댓말, 과장 없는 설명형",
  },
];

export interface FactbookView {
  payload: FactbookPayload;
  version: number;
  updated_at: string | null;
  confirmed_version: number | null;
  confirmed_at: string | null;
}

/** 확인이 필요한 상태인가 — 미확인이거나 확인 이후 내용이 바뀐 경우. */
export function factbookNeedsConfirmation(view: FactbookView): boolean {
  return view.confirmed_version === null || view.confirmed_version < view.version;
}

export function factbookEntryCount(payload: FactbookPayload): number {
  return FACTBOOK_SECTIONS.reduce(
    (sum, section) => sum + payload[section.key].length,
    0,
  );
}
