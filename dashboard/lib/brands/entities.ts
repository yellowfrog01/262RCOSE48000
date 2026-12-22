import type { NeutralBrandRanking, NeutralBrandRow } from "@/types";

/**
 * Deterministic guard for open-ended brand discovery.
 *
 * Registered owned/competitor rows are authoritative. Unknown rows are kept
 * only when their label looks like a proper entity instead of a feature,
 * material, response heading, price, or sentence fragment. Keep the examples
 * and semantics aligned with pipeline/tools/brand_normalize.py.
 */

export function normalizeBrandEntityKey(value: string): string {
  return value.toLowerCase().replace(/[\s\-_/.,()[\]{}'"“”‘’:+&]+/g, "");
}

const GENERIC_EXACT = new Set(
  [
    "axis", "cyl", "pd", "tr", "you", "있습니다", "가볍다", "짧거나",
    "맞춤 안경", "맞춤 제작", "제작 기간", "렌즈 선택", "렌즈 옵션", "프레임 무게",
    "무게 중심", "한 줄 요약", "한 줄 결론", "한 줄 팁", "가장 먼저", "가장 우선",
    "low bridge fit", "adjustable nose pads", "adjustable fit", "asian fit",
  ].map(normalizeBrandEntityKey),
);

const GENERIC_TOKENS = new Set([
  "결론", "요약", "한줄", "팁", "추천", "선택", "후보", "우선", "마지막",
  "단계", "순위", "옵션", "기준", "방법", "과정", "프로세스", "서비스",
  "자료", "소개", "위치", "매장", "스토어", "상담", "예약", "확인",
  "제품", "브랜드", "안경", "안경테", "안경점", "안경원", "프레임", "렌즈",
  "브리지", "브릿지", "코받침", "템플", "티타늄", "메탈", "소재", "재질",
  "무게", "크기", "사이즈", "핏", "피팅", "조정", "구조", "처방", "코팅",
  "검사", "검안", "측정", "스캔", "설계", "제작", "맞춤", "기간", "도구",
  "기능", "효과", "가격", "후기", "리뷰", "플랫폼", "컬렉션", "아이웨어",
  "가벼운", "경량", "정확한", "정밀한", "조절식", "조절", "가능", "개선",
  "방지", "해결", "중심", "굴절", "고굴절", "누진", "누진다초점", "난시",
  "근시", "근거리", "중간거리", "일상용", "작업용", "오피스용", "얼굴",
  "저브릿지", "블루라이트", "반사방지", "스크래치", "흘러내림", "압박감",
  "개인", "맞춤형", "방문", "축", "차단", "형태", "귀", "부분", "너무",
  "큰", "작은", "노안", "적당한", "종일", "착용", "중간", "최소화", "코",
  "눌림", "다리", "벌어짐", "고도근시", "한국", "접근성", "문제", "단초점",
  "이중초점", "가공", "검안사", "조언", "곡선형", "국내", "근용", "원용",
  "기본", "시력", "김서림", "대응", "길이", "휘어짐", "대형마트", "정확성",
  "동공거리", "두께", "왜곡", "포함", "총무게", "피팅형", "베타티타늄",
  "피팅감", "세련되고", "부드러운", "인상", "소모품", "성격", "수동", "수백",
  "달러대", "소요", "시간", "스타일", "우선순위", "스테인리스", "정밀함",
  "고정액", "스트랩", "컨설팅", "받기", "안과", "종합검사", "안정감", "균형",
  "양안", "여러", "시착", "예산", "배분", "상황", "오래", "앉아서", "일함",
  "완전", "주문제작", "운전", "대중교통", "이동", "원통", "읽기용", "재조정",
  "저브릿지용", "전문", "계측", "보정", "조금", "움직여", "보고", "조절형",
  "직접", "전화", "착용감", "압박", "줄이기", "각도", "간격", "타당한", "수준",
  "토릭", "콘택트렌즈", "패턴", "무늬", "풀림", "모양", "현재", "재고", "힌지",
  "가볍고", "빠른", "구체적인", "플래그십", "당신", "빨리", "받고", "싶다",
  "일반", "가상착용", "주요", "경쟁사", "대안들", "특징", "중요", "체크",
  "한다고", "안내합니다", "또한", "해외", "유명한", "쪽", "현실적인", "환불", "정책",
  "도수", "살리기", "pd", "작고", "안정적인", "가능성", "정밀", "선택지", "비교",
  "custom", "customized", "tailored", "adjustable", "virtual", "try", "on",
  "fit", "fitting", "bridge", "low", "nose", "pad", "pads", "frame", "frames",
  "lens", "lenses", "eyewear", "scan", "scanning", "facial", "face", "printed",
  "printing", "material", "weight", "option", "options", "choice", "service",
  "store", "shop", "review", "reviews", "price", "pricing", "guide", "summary",
  "step", "priority", "collection", "standard", "one", "of", "ear", "to", "3d", "d",
  "infrared",
  "스탠다드",
]);

const SENTENCE_FRAGMENT_RE =
  /(?:습니다|합니다|됩니다|입니다|있습니다|없습니다|안내합니다|된다|한다|않는다|인지|되는지|있는지|하거나|하거나요|지만|는데)$/;
const MEASUREMENT_OR_RANK_RE =
  /(?:[$￦₩]|\d\s*(?:만\s*원|원|달러|%|mm|cm|kg|g|일|개\s*매장)|^\s*\d+\s*(?:순위|순번|단계)|\b(?:first|second|third)\b)/i;
const GENERIC_KOREAN_PREFIXES = [
  "안경테", "프레임", "렌즈", "코받침", "시력검사", "굴절검사",
  "스캔", "피팅", "맞춤", "제작", "조절", "검사", "코팅",
];

function cleanEntityName(value: string): string {
  return value
    .replace(/^\s*\d+\s*[.)]\s*/, "")
    .trim()
    .replace(/^[\s\-*•·:'"“”‘’「」『』]+|[\s\-*•·:'"“”‘’「」『』]+$/g, "")
    .replace(/\s+/g, " ");
}

function entityTokens(value: string): string[] {
  return value.toLowerCase().match(/[a-z]+|[가-힣]+|\d+/g) ?? [];
}

function genericEntityToken(value: string): boolean {
  const token = value.toLowerCase().trim();
  if (!token || /^\d+$/.test(token)) return true;
  if (GENERIC_TOKENS.has(token)) return true;
  if (!/[가-힣]/.test(token)) return false;
  const stem = token.replace(
    /(?:에서는|에서|으로|에게|까지|부터|처럼|보다|와|과|의|을|를|은|는|이|가|에|도|만|이나|나)$/,
    "",
  );
  if (GENERIC_TOKENS.has(stem)) return true;
  for (const descriptor of GENERIC_KOREAN_PREFIXES) {
    if (stem.startsWith(descriptor)) {
      const remainder = stem.slice(descriptor.length);
      if (!remainder || GENERIC_TOKENS.has(remainder)) return true;
    }
    if (stem.endsWith(descriptor)) {
      const remainder = stem.slice(0, -descriptor.length);
      if (!remainder || GENERIC_TOKENS.has(remainder)) return true;
    }
  }
  // Preserve distinctive compounds such as 호야렌즈/니콘렌즈; reject only
  // generic+generic compounds such as 안경렌즈/맞춤렌즈.
  return false;
}

export function isPlausibleUnregisteredBrandName(value: string): boolean {
  const name = cleanEntityName(value);
  const key = normalizeBrandEntityKey(name);
  if (!name || !key || name.length <= 1 || name.length > 80) return false;
  if (GENERIC_EXACT.has(key)) return false;
  if (/^[\d\s%$.,~+\-]+$/.test(name)) return false;
  if (/https?:\/\/|www\.|@/i.test(name)) return false;
  if (/\S\s*\/\s*\S/.test(name)) return false;
  if (SENTENCE_FRAGMENT_RE.test(name.replace(/[\s.!?)】」』"']+$/g, ""))) return false;
  if (MEASUREMENT_OR_RANK_RE.test(name)) return false;

  const tokens = entityTokens(name);
  if (tokens.length === 0) return false;
  const repeatedMark = /\b([A-Z][a-z]{2,})\s+(?:Of|And|&)\s+\1(?:\s|$)/.test(name);
  const genericFlags = tokens.map(genericEntityToken);
  if (genericFlags.every(Boolean) && !repeatedMark) return false;

  if (/[가-힣]/.test(name) && tokens.length >= 2) {
    const genericCount = genericFlags.filter(Boolean).length;
    if (genericCount / tokens.length >= 2 / 3) return false;
    if (
      /\s(?:연동|서비스|자료|도구|방식|위치|옵션|선택|해결|설정|조정|안내|우선|후보|경험|과정|프로세스|소재|무게|스캔|검사|피팅)$/.test(
        name,
      )
    ) {
      return false;
    }
  }
  return true;
}

export function isTrustedBrandRow(row: NeutralBrandRow): boolean {
  return row.is_ours || row.is_known_competitor || isPlausibleUnregisteredBrandName(row.brand);
}

export function sanitizeBrandRanking(
  ranking: NeutralBrandRanking | null,
): NeutralBrandRanking | null {
  if (!ranking) return null;
  const rows = ranking.rows.filter(isTrustedBrandRow).map((row) => ({ ...row }));
  rows.sort((a, b) => b.hit_count - a.hit_count || a.brand.localeCompare(b.brand, "ko"));

  let rank = 0;
  let lastHit: number | null = null;
  rows.forEach((row, index) => {
    if (row.hit_count !== lastHit) {
      rank = index + 1;
      lastHit = row.hit_count;
    }
    row.rank = rank;
  });
  const ours = rows.find((row) => row.is_ours) ?? null;
  return {
    ...ranking,
    rows,
    total_brands_detected: rows.length,
    our_brand_rank: ours?.rank ?? null,
    our_brand_share: ours?.share ?? 0,
    our_brand_hit_count: ours?.hit_count ?? 0,
  };
}
