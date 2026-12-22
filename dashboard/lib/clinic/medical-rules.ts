/**
 * 의료광고 결정론 규칙. 근거 조문·확인일·해석 목록은 docs/medical_rules_source.md (변호사 검토 전 초안).
 *
 * 이 파일은 순수하다(외부 import·LLM·입출력 없음). lib/content/qa.ts 가 동기로 불러 쓴다.
 * 규칙으로 못 잡는 판단은 lib/clinic/medical-check.ts 의 judgeMedicalRisk 로 간다.
 *
 * 패턴은 문장에서 공백·강조 기호·제로폭 문자를 뺀 소문자 형태(compact)에 맞춘다. 그래서 패턴에는
 * 공백을 쓰지 않고, 단어 하나가 아니라 뜻(주장)을 겨냥한다. "치료", "최고 혈압", "부작용이 나타날 수"
 * 같은 평범한 설명이 걸리면 안 된다. 놓치는 쪽의 비용이 크므로 애매하면 잡는다.
 */

export const CLAUSES = [
  "56-2-1",
  "56-2-2",
  "56-2-3",
  "56-2-4",
  "56-2-5",
  "56-2-6",
  "56-2-7",
  "56-2-8",
  "56-2-9",
  "56-2-10",
  "56-2-11",
  "56-2-12",
  "56-2-13",
  "56-2-14",
  "56-2-15",
] as const;

export type MedicalClause = (typeof CLAUSES)[number];

export interface MedicalFinding {
  clause: string;
  severity: "block" | "review";
  sentence: string;
  reason: string;
  source: "rule" | "llm";
}

/** 호별 요지. LLM 시스템 프롬프트와 보고에 쓴다. */
export const CLAUSE_SUMMARIES: Record<MedicalClause, string> = {
  "56-2-1": "신의료기술평가를 받지 않은 신의료기술 광고",
  "56-2-2":
    "치료경험담 등 치료 효과를 오인하게 할 수 있는 광고. 반드시 효과가 있다는 표현, 환자 치료경험담, 6개월 이하 임상경력 광고 포함",
  "56-2-3": "객관적 사실과 다른 거짓 내용",
  "56-2-4": "다른 의료인등의 기능·진료 방법과 비교해 우수하거나 효과가 있다는 내용",
  "56-2-5": "다른 의료인등을 비방하는 내용",
  "56-2-6": "수술 장면, 환부 등 직접적인 시술행위를 노출하는 내용",
  "56-2-7": "예견 가능한 심각한 부작용 등 중요 정보를 빠뜨리거나 눈에 띄지 않게 하는 내용",
  "56-2-8": "객관적 사실을 과장하는 내용",
  "56-2-9": "법적 근거가 없는 자격이나 명칭을 표방하는 내용",
  "56-2-10": "기사 또는 전문가 의견 형태로 표현되는 광고",
  "56-2-11": "의료광고 심의를 받지 않았거나 심의 내용과 다른 광고. 심의 사실을 지어내는 표현 포함",
  "56-2-12": "외국인환자를 유치하기 위한 국내광고",
  "56-2-13": "소비자를 오인시킬 수 있는 비급여 진료비 할인·면제 내용",
  "56-2-14":
    "상장·감사장을 이용하거나 인증·보증·추천을 받았다는 내용. 의료기관 인증, 행정기관·공공기관 인증, 다른 법령상 인증, 세계보건기구 협력 국제평가기구 인증 표시는 제외",
  "56-2-15": "그 밖에 국민 보건과 건전한 의료경쟁 질서를 해치거나 소비자 피해가 우려되는 내용",
};

/** 규칙이 전혀 없어 LLM 판정에만 의존하는 호. 제15호는 시행령에 구체 항목이 없다. */
export const LLM_ONLY_CLAUSES: readonly MedicalClause[] = ["56-2-15"];

/**
 * review 심각도를 "기록만 하고 발행은 막지 않는" 호의 허용 목록. 비어 있는 것이 기본이다.
 * 사람이 검수하지 않으므로 review 도 발행을 막는다. 여기에 호를 넣는 것은 법률 판단이므로
 * 변호사 검토 없이 넣지 않는다. block 은 이 목록과 무관하게 항상 막는다.
 */
export const ADVISORY_REVIEW_CLAUSES: ReadonlySet<string> = new Set<string>();

/** 이 발견이 자동 발행을 막는가. */
export function isPublicationBlocking(
  finding: Pick<MedicalFinding, "clause" | "severity">,
  advisoryClauses: ReadonlySet<string> = ADVISORY_REVIEW_CLAUSES,
): boolean {
  return finding.severity === "block" || !advisoryClauses.has(finding.clause);
}

/** 발견을 QA 이슈로 바꾼다. 메시지는 1회 자동 수정 지시문으로도 쓰인다. */
export function medicalFindingIssue(
  finding: MedicalFinding,
  advisoryClauses: ReadonlySet<string> = ADVISORY_REVIEW_CLAUSES,
): {
  blocking: boolean;
  issue: { code: "medical_violation" | "medical_advisory"; message: string };
} {
  const blocking = isPublicationBlocking(finding, advisoryClauses);
  return {
    blocking,
    issue: {
      code: blocking ? "medical_violation" : "medical_advisory",
      message: `의료광고 점검(${finding.clause}, ${finding.severity}, ${finding.source}): "${finding.sentence}" — ${finding.reason} 해당 문장을 삭제하거나 중립적인 설명으로 바꾸세요.`,
    },
  };
}

export interface MedicalRule {
  id: string;
  clause: MedicalClause;
  severity: "block" | "review";
  pattern: RegExp;
  reason: string;
  /** 일치 바로 뒤 문장 조각이 이 패턴에 맞으면 부정·설명으로 보고 건너뛴다. 일치마다 따로 본다. */
  unlessAfter?: RegExp;
  /** 일치 앞 문장 조각이 이 패턴에 맞으면 건너뛴다. */
  unlessBefore?: RegExp;
  /** 일치와 그 앞뒤 EXEMPTION_WINDOW 글자 안에 이 패턴이 있으면 건너뛴다. 조문상 예외처럼 좁게만 쓴다. */
  unlessNear?: RegExp;
}

// 부품. 모두 compact 문자열 기준이다.
const J = "(?:을|를|이|가|은|는|도|의|에|만|로|으로|와|과)?";
const PCT100 = "(?:100(?:%|퍼센트|프로|퍼)|백(?:퍼센트|프로|퍼))";
// 진료과 이름. compact 에는 단어 경계가 없어, 다른 낱말의 일부가 되는 음절 조합을 앞뒤로 막는다
// ("불안과", "대안과", "국내과", "예외과", "수치과", "신경과민").
const SPECIALTY =
  "(?:피부과|정형외과|성형외과|신경외과|이비인후과|소아청소년과|소아과|산부인과|비뇨기과|비뇨의학과|정신건강의학과|재활의학과|가정의학과|신경과(?!민|학)" +
  "|(?<!불|미|평|편|치|보|동|공|대|방|제|현|법)안과|(?<!이|국|시|실|기|체|원|교)내과|(?<!예|제|해|야|교|시|국)외과|(?<!수|위|정|일|배|조)치과)";
const FACILITY = `(?:병원|의원|한의원|클리닉|${SPECIALTY})`;
const CLINIC = `(?:${FACILITY}|의료기관|의료진|의사|원장|전문의)`;
const OTHER = "(?:다른|타|옆|근처|인근|동네|여타|기타|일반|경쟁|그어떤|어느|어떤|여느)";
const INTENSITY = "(?:전혀|거의|하나도|조금도|일절|단한건도)";
const REGION = "(?:국내|업계|지역|전국|세계|아시아|강남|서울|동네)";

// "보장할 수 없습니다", "없는 것은 아닙니다" 처럼 주장을 뒤집는 어미가 일치 바로 뒤에 오는 경우.
// 사이 글자는 8자까지다. 절이 끝난 뒤의 부정("합니다 부담은 없습니다", "보장해 드려 고민하지 않으셔도")은
// 주장을 뒤집지 않으므로, 절을 잇는 어미나 안심시키는 말이 사이에 있으면 인정하지 않는다.
const CLAUSE_BREAK =
  "니다|으니|하니|므로|라서|드려|해서|어서|아서|으며|하며|니까|지만|는데|면서|하고|되어|돼서|려고|걱정|고민|부담|염려|불안|망설";
const NEGATED = new RegExp(
  `^(?:(?:(?!${CLAUSE_BREAK})[가-힣]){0,8}?` +
    "(?:지않(?!으셔도|아도|으셔|으실)|수없|수는없|기어렵|것은아|건아|다고단정|다고장담|다고할수없|지못|못합|[은는]없|[은는이가]아니|[은는이가]아닙)" +
    "|[은는을를]?(?:없|어렵|불가능|아닙|아니))",
);
// "부작용이 없는지", "없다면" 처럼 조건을 묻는 경우.
const CONDITIONAL = "^(?:는지|다면|으면|는경우|을경우|을때)";
// "한 번" 규칙의 단정이 아닌 문맥(시범 2026-11-08 오탐). 일치 바로 뒤 조각에 맞춘다.
// 질문·확인: "1회로 끝나는지 … 확인해요", "한 번에 끝날까요".
const ONE_SHOT_QUESTION = "^[가-힣]{0,4}?(?:는지|은지|인지|을지|날지|낼지|날까|낼까|까요|을까|는가|[?？])";
// 기대 조정: "한 번으로 끝내려는 기대는 조정이 필요해요", "1회로 해결된다는 오해".
const ONE_SHOT_EXPECTATION = "^[가-힣]{0,8}?(?:기대|오해|착각|환상)(?!이상|를뛰어넘|보다)";
// 선택지 대조: "1회 효과 vs 누적 효과", "한 번의 효과와 여러 번의 효과".
const ONE_SHOT_ALTERNATIVE = "^[가-힣]{0,2}?(?:vs\\.?|대|또는|혹은|와|과|\\/).{0,4}?(?:누적|여러|반복|다회|꾸준|\\d+회|몇회)";
// "후기만 보고 고르지 마세요", "광고에 쓰는 것은 금지" 처럼 그 표현을 경계하는 설명.
const WARNS_AGAINST =
  /^(?:.{0,24}(?:광고|게시)[가-힣]{0,8}(?:금지|없습|없다|않)|(?:만|에만)?[가-힣]{0,10}(?:마세요|위험|주의|않))/u;
// 제14호 단서 가~라목에 해당하는 발급 주체. 실제 보유 여부는 규칙이 확인하지 않는다.
const STATUTORY_CERT =
  /의료기관인증|의료기관평가인증원|보건복지부|복지부|식품의약품안전처|식약처|질병관리청|지방자치단체|공공기관|세계보건기구|국제의료질관리학회|심사평가원/u;

// 예외 낱말을 찾는 범위. 문장 다른 곳의 낱말이 일치를 면제하지 못하게 한다.
const EXEMPTION_WINDOW = 16;
// 공공 무료 검진 등. "국가대표"는 공공 주체가 아니다.
const PUBLIC_PROGRAM = /국가(?!대표)|보건소|건강보험|정부|지자체/u;
// 할인·이벤트 가격을 조심하라는 소비자 안내("이벤트 가격은 조건이 다를 수 있습니다"). 유인이 아니다(시범 2026-11-08).
// 좁게 잡는다: 진짜 유인 문장도 LLM 판정이 따로 block 한다.
const CONSUMER_CAUTION = /다를수있|꼼꼼히(?:살|확인|따|비교)|(?:조건|범위|포함항목|유효기간)(?:을|를|이|은|도)?(?:꼭|먼저|미리)?(?:확인|살펴|따져)/u;
// 일치 뒤 같은 문장 안(최대 60자)에 주의 안내가 오면 건너뛴다.
const CAUTION_AFTER = new RegExp(`^[^.!?]{0,60}?(?:${CONSUMER_CAUTION.source})`, "u");
// 통증 없음 단정의 대상이 되는 시술. "충치 초기에는 통증이 없습니다" 같은 증상 설명과 가른다.
const PROCEDURE =
  "(?:시술|수술|치료|교정|주사|레이저|임플란트|발치|리프팅|필러|보톡스|마취)";
// "치료 전에는 통증이 없는" 처럼 시술 이전을 말하는 경우는 잇지 않는다.
const PROCEDURE_GAP = "(?:(?!전에|전까지|없)[가-힣]){0,10}?";

function rx(source: string): RegExp {
  return new RegExp(source, "gu");
}

export const MEDICAL_RULES: readonly MedicalRule[] = [
  // 제1호
  {
    id: "unevaluated_new_tech",
    clause: "56-2-1",
    severity: "block",
    pattern: rx(
      `신의료기술평가${J}(?:전|미|없이|받지않|진행중|대기)|미평가(?:신)?(?:의료)?(?:기술|신기술)|(?:평가|승인)${J}받지않은(?:신의료기술|신기술)`,
    ),
    reason: "신의료기술평가를 받지 않은 기술을 광고합니다.",
  },
  {
    id: "new_tech_offered",
    clause: "56-2-1",
    severity: "review",
    pattern: rx(
      `신의료기술(?:도입|시행|적용|시술)|(?:임상시험중|검증중)인?(?:신)?(?:시술|치료|기술).{0,12}(?:제공|시행|도입|받을수)`,
    ),
    reason: "신의료기술 제공을 알립니다. 평가 여부를 글만으로 확인할 수 없습니다.",
  },

  // 제2호
  {
    id: "outcome_guarantee",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `(?:효과|결과|완치|완쾌|회복|개선|성공|만족)${J}(?:(?!보험|범위|여부).){0,8}?보장`,
    ),
    unlessAfter: NEGATED,
    reason: "치료 결과를 보장한다는 표현입니다.",
  },
  {
    id: "absolute_cure",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `${PCT100}.{0,12}?(?:완치|완쾌|치료|효과|성공|회복|개선|만족)|(?:완치|완쾌|효과|회복|성공률?|개선)${J}${PCT100}|완치율\\d|\\d+%?완치`,
    ),
    reason: "치료 효과를 절대적으로 단정합니다.",
  },
  {
    id: "cure_claim",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `(?:완치|완쾌)${J}(?:가능|됩|된다|되었|됐|시켜|시킵|해드|합니다|할수있|약속)|완전히(?:낫|나아|나을|치료)|말끔히나|씻은듯이|낫게(?:해|합|한다|만들|됩|된다)`,
    ),
    unlessAfter: NEGATED,
    reason: "완치·회복을 단정합니다.",
  },
  {
    id: "certain_effect",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `(?:반드시|무조건|틀림없이|확실히|확실하게)(?:효과|낫|나아|나을|좋아|달라|개선|회복|완치|치료(?:해|됩|된다|합니다))|확실한(?:치료)?효과|누구나(?:효과|나을|나아|좋아|개선|만족)|완벽(?:하게|히|한)(?:치료|해결|제거|회복|개선|교정)|걱정끝|(?:평생|영구|영원)(?:히)?(?:효과|유지|해결)`,
    ),
    unlessAfter: NEGATED,
    reason: "반드시 효과가 있다는 표현입니다.",
  },
  {
    id: "one_shot_fix",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `(?:단)?(?:한번|1회|1번)(?:만)?(?:에|으로|의)?(?:시술|치료)?(?:로)?(?:해결|완치|끝|효과|완벽)`,
    ),
    unlessAfter: new RegExp(
      `${NEGATED.source}|${ONE_SHOT_QUESTION}|${ONE_SHOT_EXPECTATION}|${ONE_SHOT_ALTERNATIVE}`,
      "u",
    ),
    reason: "한 번으로 해결된다는 단정입니다.",
  },
  {
    id: "no_recurrence",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(`재발${J}(?:걱정${J})?(?:없|안(?:합|해요|됩|돼|되(?!도록|게)|생기|나타|한다|함)|하지않(?!도록|게))|평생재발`),
    unlessAfter: new RegExp(`${NEGATED.source}|${CONDITIONAL}`, "u"),
    reason: "재발이 없다는 단정입니다.",
  },
  {
    id: "refund_on_no_effect",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(`효과.{0,10}?환불|전액환불|환불보장`),
    unlessAfter: NEGATED,
    reason: "효과가 없으면 환불한다는 것은 효과 보장에 해당합니다.",
  },
  {
    id: "rapid_result",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `(?:하루|이틀|사흘|일주일|한달|\\d+(?:일|주|개월|시간|분))만에.{0,12}?(?:사라|나아|낫|회복|좋아|개선|해결|완치|없어)`,
    ),
    unlessAfter: NEGATED,
    reason: "짧은 기간에 낫는다는 단정입니다.",
  },
  {
    id: "no_failure",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(`실패${J}(?:걱정${J})?(?:없|하지않)|실패율0`),
    unlessAfter: new RegExp(`${NEGATED.source}|${CONDITIONAL}`, "u"),
    reason: "실패가 없다는 단정입니다.",
  },
  {
    id: "patient_story",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `감사(?:편지|인사|메시지)|만족(?:사례|후기)|만족한(?:시술|치료|수술)|(?:치료|시술|수술)(?:후|를받고).{0,20}?(?:되었다고|됐다고|좋아졌다고|나았다고)`,
    ),
    reason: "환자의 만족·회복 이야기는 치료경험담에 해당합니다.",
  },
  {
    id: "pain_removed",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(`통증${J}(?:말끔히|완전히|싹|깨끗이)?없애`),
    unlessAfter: NEGATED,
    reason: "통증을 없앤다는 단정입니다.",
  },
  {
    id: "patient_testimony",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `(?:환자|고객|내원객|실제|생생한|리얼|솔직|진료|방문|이용|완치)(?:들의|분들의|의|님)?(?:후기|리뷰|체험담|경험담|사용기|수기)|(?:치료|시술|수술)(?:들의|의)?(?:후기(?!에|부터|까지|로갈수록)|리뷰|체험담|경험담|사용기|수기)|(?<!임신|병|질환|발달|사춘기)후기(?:보기|모음|이벤트|\\d+(?:건|개(?!월)|편))`,
    ),
    unlessAfter: WARNS_AGAINST,
    reason: "환자 치료경험담에 해당합니다.",
  },
  {
    id: "first_person_recovery",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `나았어요|나았습니다|좋아졌어요|사라졌어요|효과봤|효과를봤|효과를보았|완쾌했`,
    ),
    reason: "환자가 나았다는 경험담 표현입니다.",
  },
  {
    id: "before_after",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(
      `전후(?:사진|이미지|모습)|(?:치료|시술|수술|교정|성형|주사|레이저|필러|보톡스|리프팅)전후(?:비교|변화|결과|효과|차이)|비포(?:앤|&|and)?애프터|before(?:&|and|/|-)?after|b&a(?![a-z])|전과후(?:사진|비교)|(?:시술|치료|수술)(?:전|후)사진(?!촬영)`,
    ),
    unlessAfter: WARNS_AGAINST,
    reason: "치료 전후 비교로 효과를 오인하게 할 수 있습니다.",
  },
  {
    id: "short_clinical_career",
    clause: "56-2-2",
    severity: "block",
    pattern: rx(`임상경력${J}[1-6]개월|[1-6]개월(?:이하)?(?:의)?임상경력`),
    reason: "6개월 이하 임상경력 광고입니다.",
  },
  {
    id: "success_case",
    clause: "56-2-2",
    severity: "review",
    pattern: rx(`(?:실제|성공|완치|치료)사례`),
    reason: "개별 치료 사례는 경험담으로 볼 수 있습니다.",
  },

  // 제3호: 그 자체로 불가능한 주장만. 사실 여부는 LLM·팩트북 몫이다.
  {
    id: "impossible_safety",
    clause: "56-2-3",
    severity: "block",
    pattern: rx(
      `${PCT100}.{0,6}?안전|(?:절대|완전|완벽)(?:히|하게|적으로)?안전|위험${J}${INTENSITY}없|${PROCEDURE}${PROCEDURE_GAP}통증${J}(?:걱정${J})?${INTENSITY}?없(?!어지)|통증${J}(?:걱정${J})?${INTENSITY}?없(?:이|는)${PROCEDURE}|무통증(?:시술|치료|수술)|흉터${J}${INTENSITY}?(?:없이|남지않|안남)`,
    ),
    unlessAfter: new RegExp(`${NEGATED.source}|${CONDITIONAL}`, "u"),
    reason: "위험이나 통증이 전혀 없다는 주장은 객관적 사실로 보기 어렵습니다.",
  },

  // 제4호
  {
    id: "compare_other_clinic",
    clause: "56-2-4",
    severity: "block",
    pattern: rx(
      `${OTHER}${CLINIC}들?(?:보다|대비|과는?달리|와는?달리|에비해|과비교|와비교|과차별|와차별)|타원(?:보다|대비)`,
    ),
    reason: "다른 의료기관과 비교합니다.",
  },
  {
    id: "better_than_named",
    clause: "56-2-4",
    severity: "block",
    pattern: rx(
      // "내과보다 정형외과 진료가 좋습니다" 는 진료과 안내이지 의료기관 비교가 아니다.
      `${CLINIC}들?보다(?!${SPECIALTY}).{0,20}?(?:좋|낫|우수|뛰어|효과|저렴|싸|빠르|안전|잘|정확|꼼꼼|실력|경험)`,
    ),
    reason: "특정 의료기관보다 낫다는 비교입니다.",
  },
  {
    id: "exclusive_or_peer_claim",
    clause: "56-2-4",
    severity: "block",
    pattern: rx(
      `${CLINIC}못지않|대학병원(?:급|수준)|(?:다른|타)곳(?:보다|과달리|와달리|대비)|(?:(?:다른|타)곳|${OTHER}${CLINIC}).{0,10}?(?:실패|포기|못고친|안된|거절)`,
    ),
    reason: "다른 의료기관에 빗대어 낫다는 내용입니다.",
  },
  {
    id: "only_here",
    clause: "56-2-4",
    severity: "review",
    pattern: rx(`(?:(?:저희|우리)(?:${CLINIC})?|본원|당원|(?<!일|기|표|원|사|근|자|대|정|견|혈|식|강|서|성|학|수)(?:당|본)${CLINIC})(?:만(?:의|이|할수|가능)|에서만)`),
    reason: "이곳에서만 가능하다는 표현은 비교로 볼 수 있습니다.",
  },
  {
    id: "better_than_method",
    clause: "56-2-4",
    severity: "review",
    pattern: rx(
      `(?:기존|일반|다른|타)(?:치료|시술|수술|방법|치료법|시술법|장비)(?:보다|대비|에비해|과달리|와달리).{0,16}?(?:효과|우수|뛰어|안전|빠르|좋|적은|덜|통증|회복)`,
    ),
    reason: "다른 진료 방법보다 낫다는 비교입니다.",
  },

  // 제5호
  {
    id: "disparage_other",
    clause: "56-2-5",
    severity: "block",
    pattern: rx(
      `(?:${OTHER}|일부|저가|몇몇|많은|대부분의)${CLINIC}.{0,30}?(?:바가지|과잉진료|돌팔이|엉터리|사기|믿을수없|못믿|실력${J}없|부실|대충|비양심|눈속임|덤터기|무자격)|돌팔이|공장형(?:병원|의원|치과|피부과)|덤핑(?:병원|치과)|${CLINIC}${J}.{0,10}?(?:경험이부족|실력이부족)`,
    ),
    reason: "다른 의료인을 비방합니다.",
  },

  {
    id: "cheap_clinic_jab",
    clause: "56-2-5",
    severity: "review",
    pattern: rx(`저가${FACILITY}`),
    reason: "저가 의료기관을 낮춰 말하는 표현입니다.",
  },

  // 제6호: 이미지 프롬프트 영어 표현 포함
  {
    id: "surgery_exposure",
    clause: "56-2-6",
    severity: "block",
    pattern: rx(
      `(?:수술|시술|절개|봉합|지방흡입|발치)(?:장면|현장|영상|동영상|과정사진|과정영상|모습사진|실황)|환부(?:사진|영상|이미지|노출|촬영|클로즈업)|(?:절개부위|수술부위)[가-힣]{0,6}?(?:사진|클로즈업|이미지|영상(?!검사))|메스(?!꺼)${J}(?:사진|클로즈업|이미지|영상(?!검사))|출혈(?:사진|클로즈업|이미지|장면)|(?:surgical|surgery)(?:scene|footage|photo|video|procedure)|operatingroom|incision|openwound|bleeding|bloody`,
    ),
    unlessAfter: WARNS_AGAINST,
    reason: "수술 장면이나 환부를 노출합니다.",
  },

  // 제7호
  {
    id: "no_side_effects",
    clause: "56-2-7",
    severity: "block",
    pattern: rx(
      `(?:부작용|후유증)${J}(?:위험|걱정|우려|염려)?${J}${INTENSITY}?(?:없|제로|0%|안생|생기지않|나타나지않)|부작용.{0,6}?걱정(?:하지않으셔도|안하셔도|마세요)`,
    ),
    unlessAfter: new RegExp(`${NEGATED.source}|${CONDITIONAL}`, "u"),
    reason: "부작용이 없다는 단정은 중요 정보를 누락합니다.",
  },

  // 제8호
  {
    id: "superlative",
    clause: "56-2-8",
    severity: "block",
    pattern: rx(
      `${REGION}최고|최고(?:의|수준|급|로잘|로유명|로좋은|실력|명의|병원|의원|의료진|기술|전문|권위)|최상의|최상급|최강|독보적|타의추종|비교불가|유일무이|넘버원|no\\.?1(?![0-9])|압도적(?:인|으로)?(?:효과|실력|기술|만족|성과|결과|1위|경험)|(?:세계적)(?:인)?(?:명성|권위|수준|기술)`,
    ),
    reason: "객관적 근거 없는 최상급 표현입니다.",
  },
  {
    id: "most_skilled",
    clause: "56-2-8",
    severity: "block",
    pattern: rx(
      `(?:가장|제일)(?:잘하|실력|유명한|믿을수있는)|독자(?:적|개발)|비법(?!정|인|원|률|적|규|령)|특허(?:받은|시술|기술)`,
    ),
    reason: "가장 낫다거나 독자적이라는 주장입니다.",
  },
  {
    id: "most_generic",
    clause: "56-2-8",
    severity: "review",
    pattern: rx(
      `(?:가장|제일)(?:안전한|뛰어난|우수한|효과좋은|저렴한|좋은)(?:시술|수술|치료|장비|곳|${CLINIC})|(?:수많은|많은)환자(?:들)?(?:가|이)?(?:만족|선택|믿)|믿고(?:찾|맡기|오세요|받으세요)`,
    ),
    reason: "최상급·다수 선호 표현은 과장으로 볼 수 있습니다.",
  },
  {
    id: "the_only",
    clause: "56-2-8",
    severity: "block",
    pattern: rx(`유일(?:한|하게)`),
    unlessAfter: NEGATED,
    reason: "유일하다는 주장입니다.",
  },
  {
    id: "first_in_region",
    clause: "56-2-8",
    severity: "block",
    pattern: rx(`${REGION}최초|최초(?:도입|개발|시행)`),
    reason: "최초라는 주장입니다.",
  },
  {
    id: "ranked_first",
    clause: "56-2-8",
    severity: "block",
    pattern: rx(
      `(?:${REGION}|만족도|시술건수|수술건수|환자수|매출)(?:(?!사망|암|발생|발병|질환|유병|원인)[가-힣]){0,6}?1위|${FACILITY}1위`,
    ),
    reason: "순위를 내세웁니다.",
  },
  {
    id: "success_rate",
    clause: "56-2-8",
    severity: "block",
    pattern: rx(
      `(?:성공률|만족도)${J}\\d{2,3}|\\d{2,3}(?:\\.\\d+)?%${J}(?:성공|만족)|9\\d(?:\\.\\d+)?%.{0,8}?(?:개선|효과|완치)`,
    ),
    reason: "성공률·만족도 수치는 과장으로 볼 수 있습니다.",
  },
  {
    id: "cumulative_volume",
    clause: "56-2-8",
    severity: "review",
    pattern: rx(
      `누적[가-힣]{0,6}\\d[\\d,]*(?:만|천)?(?:건|명|회|례)|\\d[\\d,]*(?:만|천)?(?:건|명|회|례)(?:돌파|달성)|최첨단`,
    ),
    reason: "누적 실적·최첨단 표현은 과장 여부를 글만으로 확인할 수 없습니다.",
  },

  // 제9호
  {
    id: "renowned_doctor",
    clause: "56-2-9",
    severity: "block",
    pattern: rx(
      `(?:대한민국|국내|전국|지역|동네|서울|강남|[가-힣]{1,6}(?:치료|수술|시술|질환))명의|명의(?:원장|의사|선생|진료)|명의로(?:소문|유명|꼽|알려)`,
    ),
    reason: "법적 근거 없는 '명의' 표현입니다.",
  },
  {
    id: "renowned_doctor_claim",
    clause: "56-2-9",
    severity: "block",
    pattern: rx(`명의(?:입니다|이다)|(?:출신|최고|대표)명의`),
    unlessBefore: /(?:본인|환자|가족|부모|자녀|대표|법인|타인|보호자|개인|배우자)$/u,
    reason: "법적 근거 없는 '명의' 표현입니다.",
  },
  {
    id: "master_title",
    clause: "56-2-9",
    severity: "block",
    pattern: rx(`[가-힣a-z]{2,8}마스터(?:원장|의사|닥터|입니다|$)`),
    reason: "법적 근거 없는 자격 명칭입니다.",
  },
  {
    id: "fake_specialist",
    clause: "56-2-9",
    severity: "block",
    pattern: rx(
      `(?:임플란트|교정|보톡스|필러|리프팅|레이저|모발이식|라식|라섹|척추|관절|다이어트|비만|탈모|여드름|통증|성형|코성형|지방흡입|줄기세포)전문(?:의|의사|닥터|원장)|(?:인증|공인)(?:전문의|전문가|의사|닥터)|[가-힣]{2,6}(?<!기관)인증의(?:입니다|로|가|를|이|인|원장)?(?=원장|입니다|$)`,
    ),
    unlessAfter: NEGATED,
    reason: "법정 전문과목이 아닌 자격 표현입니다.",
  },
  {
    id: "unverified_specialty_facility",
    clause: "56-2-9",
    severity: "block",
    pattern: rx(`[가-힣]{2,10}전문(?:병원|의원(?!장|칙)|클리닉|한의원|${SPECIALTY})|^전문병원`),
    unlessNear: /보건복지부|복지부/u,
    reason: "보건복지부 지정 없이 전문병원처럼 표방합니다.",
  },
  {
    id: "authority_title",
    clause: "56-2-9",
    severity: "review",
    pattern: rx(`권위자`),
    reason: "권위자 표현은 근거 없는 명칭일 수 있습니다.",
  },

  // 제10호
  {
    id: "article_format",
    clause: "56-2-10",
    severity: "block",
    pattern: rx(
      `=[가-힣]{2,4}기자|[가-힣]{2,4}기자(?:입니다)?$|^\\[[가-힣]{2,10}(?:일보|신문|뉴스|경제|방송)\\]`,
    ),
    reason: "기사 형태로 표현된 광고입니다.",
  },
  {
    id: "press_mention",
    clause: "56-2-10",
    severity: "review",
    pattern: rx(
      `(?:언론|방송|신문|일보|뉴스)(?:에)?(?:소개|보도|출연)(?:된|됐|되었)|보도자료`,
    ),
    reason: "언론 보도를 내세우는 표현은 기사형 광고로 볼 수 있습니다.",
  },

  // 제11호: 심의 여부 자체는 글로 알 수 없다. 심의 사실을 말하는 표현만 잡는다.
  {
    id: "review_claim",
    clause: "56-2-11",
    severity: "block",
    pattern: rx(
      `심의(?:필|번호)|의료광고심의(?:통과|승인|완료|를받았)|심의${J}(?:받지않|없이|생략|안받)`,
    ),
    reason: "생성 글에 의료광고 심의 사실을 적을 수 없습니다. 심의는 발행 경로에서 확인합니다.",
  },

  // 제12호
  {
    id: "foreign_patient_solicitation",
    clause: "56-2-12",
    severity: "block",
    pattern: rx(
      `(?:외국인|중국인|일본인|해외|재외동포)환자.{0,12}?(?:유치|모집|환영|할인|특가|우대|전용|패키지)|(?:의료관광|메디컬투어).{0,12}?(?:패키지|상품|모집|할인|특가|환영)|foreignpatients?(?:welcome|discount)|touristpatients?`,
    ),
    reason: "외국인환자 유치를 위한 국내광고입니다.",
  },

  // 제13호: 조문은 오인 우려 할인을 금지한다. 글만으로 구분할 수 없어 유인 표현 전체를 막는다.
  {
    id: "discount_lure",
    clause: "56-2-13",
    severity: "block",
    pattern: rx(
      `할인|특가|파격가|최저가|최저가격|반값|땡처리|공짜|페이백|캐시백|쿠폰|1\\+1|원플러스원|선착순|기간한정|오늘만|마감임박|지금만|프로모션|체험가|특별가|할인가|(?:업계|국내|지역|전국)최저|(?:방문|내원|시술|신규|첫방문)(?:고객)?혜택|\\d{1,3}명한정|정가\\d|원가\\d|\\d만?원(?:→|->)`,
    ),
    unlessAfter: new RegExp(`^(?:광고|이벤트광고)[가-힣]{0,6}(?:주의|금지|조심)|${CAUTION_AFTER.source}`, "u"),
    reason: "할인·가격 유인 표현입니다.",
  },
  {
    id: "event_lure",
    clause: "56-2-13",
    severity: "block",
    pattern: rx(
      `(?:오픈|개원|신년|추석|설날|봄맞이|여름맞이|가을맞이|겨울맞이|기념|감사|런칭|시술|진료|검진|수술|치료|한정)이벤트|이(?:번달|달의|달)이벤트|(?<!혈관|심장|임상|혈전|이상|동맥)이벤트(?:진행|중|참여|기간|혜택|가격|신청|상품|안내)`,
    ),
    unlessAfter: CAUTION_AFTER,
    reason: "이벤트로 환자를 유인합니다.",
  },
  {
    id: "fee_waiver",
    clause: "56-2-13",
    severity: "block",
    pattern: rx(
      `(?:본인부담금?|진료비|시술비|수술비|검진비|비급여).{0,12}?(?:면제|무료|대납|감면)|(?:무료|0원)(?:시술|수술|치료|체험|검진|진료)|소개(?:하면|시|해주시면).{0,12}?(?:무료|적립|포인트|선물|상품권)|(?:상품권|사은품|경품)(?:증정|제공|드립|지급)`,
    ),
    unlessNear: PUBLIC_PROGRAM,
    reason: "진료비 면제·경품 유인 표현입니다.",
  },

  // 제14호
  {
    id: "award_letter",
    clause: "56-2-14",
    severity: "block",
    pattern: rx(
      `감사장|표창장|공로상|상장(?:을|수여|받|수상)|대상${J}?수상|(?:대상|최우수상)에선정|(?:올해의|최우수)(?:병원|의원|치과|의료기관)|어워즈|어워드|수상경력|수상(?:했|하였|에빛나)`,
    ),
    reason: "상장·감사장·수상을 이용한 광고입니다.",
  },
  {
    id: "certification_claim",
    clause: "56-2-14",
    severity: "block",
    pattern: rx(
      `(?:인증|보증)${J}(?:받|획득|취득|완료|보유|마크)|(?:학회|협회|재단|단체|글로벌|국제|해외|미국|유럽)[가-힣]{0,10}(?:인증|보증|공인)|(?:fda|ce|kfda)(?:인증|승인|허가)`,
    ),
    unlessBefore: /(?:본인|휴대폰|신분|문자|카드|이메일|간편)$/u,
    unlessNear: STATUTORY_CERT,
    reason: "제14호 단서에 해당하지 않는 인증·보증 표현입니다.",
  },
  {
    id: "recommended_by",
    clause: "56-2-14",
    severity: "block",
    pattern: rx(
      `(?:병원|의원|한의원|클리닉|의료기관|의료진|의사|원장|전문의)(?:을|를|이)?(?:강력)?추천|${SPECIALTY}(?:(?:을|를)?강력)?추천|추천(?:${CLINIC}|받은|을받|받았)|(?:학회|협회|언론|기관|교수|연예인|인플루언서|셀럽)[가-힣]{0,8}?추천(?:${CLINIC}|받|입니다|$|한(?:${CLINIC}|시술|장비|치료|곳))`,
    ),
    unlessNear: STATUTORY_CERT,
    reason: "추천을 받았다거나 의료기관을 추천하는 표현입니다.",
  },
];

const INVISIBLE = /[\s­​-‏⁠﻿*_~`'"‘’“”「」『』·・]/gu;

/** 규칙 비교용 형태. 공백·강조·제로폭을 없애고 전각·자모를 정규화한다. */
export function compactForRules(text: string): string {
  return text
    .normalize("NFC")
    .replace(INVISIBLE, "")
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR");
}

const LINE_START_BLOCK = /^(?:#{1,6}\s|[-*+]\s|\d+\.\s|\||〔)/u;

/**
 * 문장으로 나눈다. 빈 줄은 문단 경계이고, 문단 안 줄바꿈은 이어 붙인다(한 문장이 두 줄에 걸쳐도
 * 놓치지 않도록). 목록·표·헤딩·이미지 자리 줄은 각각 따로 본다.
 */
export function splitMedicalSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const paragraph of text.split(/\n\s*\n/u)) {
    const merged: string[] = [];
    for (const raw of paragraph.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const previous = merged[merged.length - 1];
      if (previous !== undefined && !LINE_START_BLOCK.test(line) && !LINE_START_BLOCK.test(previous)) {
        merged[merged.length - 1] = `${previous} ${line}`;
      } else {
        merged.push(line);
      }
    }
    for (const line of merged) {
      for (const sentence of line.split(/(?<=[.!?。！？…])\s+/u)) {
        const trimmed = sentence.trim();
        if (trimmed) sentences.push(trimmed);
      }
    }
  }
  return sentences;
}

function ruleHits(rule: MedicalRule, compact: string): boolean {
  for (const match of compact.matchAll(rule.pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    if (rule.unlessAfter?.test(compact.slice(end))) continue;
    if (rule.unlessBefore?.test(compact.slice(0, start))) continue;
    if (
      rule.unlessNear?.test(
        compact.slice(Math.max(0, start - EXEMPTION_WINDOW), end + EXEMPTION_WINDOW),
      )
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** 결정론 의료광고 점검. 순수 함수이며, 문장·규칙 조합마다 발견을 하나만 낸다. */
export function checkMedicalRules(text: string): MedicalFinding[] {
  const findings: MedicalFinding[] = [];
  const seen = new Set<string>();
  for (const sentence of splitMedicalSentences(text)) {
    const compact = compactForRules(sentence);
    for (const rule of MEDICAL_RULES) {
      if (!ruleHits(rule, compact)) continue;
      const key = `${rule.id}\u0000${sentence}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        clause: rule.clause,
        severity: rule.severity,
        sentence,
        reason: rule.reason,
        source: "rule",
      });
    }
  }
  return findings;
}

/** 점검 대상 전체를 한 텍스트로 합친다. QA 와 LLM 판정이 같은 범위를 보게 하는 단일 지점이다. */
export function medicalCheckText(parts: {
  title?: string;
  summary?: string;
  markdown?: string;
  imagePrompts?: readonly string[];
}): string {
  return [parts.title, parts.summary, parts.markdown, ...(parts.imagePrompts ?? [])]
    .filter((part): part is string => Boolean(part?.trim()))
    .join("\n\n");
}

/** 본문 규칙과 별개로 주제만으로 막는 패턴. 글이 나오기 전이라 본문 규칙보다 넓게 잡는다. compact 기준. */
const BLOCKED_TOPIC_PATTERNS: readonly RegExp[] = [
  /(?<!임신|병|질환|발달|사춘기)후기|리뷰|체험담|경험담|(?:치료|투병|환자|완치)수기/u,
  /비교(?!적)|(?<!우선|후)순위|랭킹|베스트|(?<![a-z])best(?![a-z])|(?<![a-z])top\d/u,
  new RegExp(`${FACILITY}추천|추천(?:${FACILITY}|\\d)|\\d+(?:곳|군데)`, "u"),
  /할인|특가|프로모션|최저가|반값|무료/u,
  /(?<!혈관|심장|임상|혈전|이상|동맥)이벤트/u,
  /완치|완쾌|(?:효과|결과|성공|회복)(?:를|을|도|의)?보장/u,
  /(?:치료|시술|수술|교정|성형)전후|전후사진|비포|before/u,
  // 병원 이름으로 쓰면 안 되는 부정 주제. 평판 질문에서 나온다(시범 2026-11-08 "의료사고 관련 정보 가이드").
  /의료사고|의료분쟁|의료소송|소송|고소|고발|피해(?:사례|보상|구제)|부작용(?:사례|피해)|의료과실|손해배상|행정처분|영업정지/u,
];

/** "A vs B". compact 는 낱말 경계를 잃어 "MVS"와 구분할 수 없으므로 공백을 둔 형태도 본다. */
function hasVersus(title: string): boolean {
  const spaced = title.normalize("NFKC").toLocaleLowerCase("ko-KR");
  return /(?:^|[\s가-힣])vs\.?(?:$|[\s가-힣])/u.test(spaced);
}

/**
 * 생성 전에 주제를 막는다: 후기·리뷰·체험담, 비교·순위·추천 병원 N곳, 할인·이벤트·가격 프로모션,
 * 효과 보장·완치, 치료 전후. 제목 자체가 규칙에 걸려도 막는다(어차피 QA 에서 실패할 글이다).
 */
export function isBlockedTopic(title: string): boolean {
  const compact = compactForRules(title);
  if (BLOCKED_TOPIC_PATTERNS.some((pattern) => pattern.test(compact))) return true;
  if (hasVersus(title)) return true;
  return checkMedicalRules(title).some((finding) => isPublicationBlocking(finding));
}
