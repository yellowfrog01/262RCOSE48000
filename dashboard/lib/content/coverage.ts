/**
 * 본문 커버리지 자동 분석 — 타겟 질문의 핵심 토큰이 본문/소제목에 등장하는지로
 * "목표한 질문을 실제로 다루는가"를 판정한다. LLM 없이 결정론적으로 계산해
 * 클라이언트에서 실시간 재계산되므로 순수 함수만 둔다.
 */

/** 질문·본문 매칭용 토큰 — 2자 이상 한글/영문/숫자, 의문·요청 상투어 제거. */
const QUESTION_STOPWORDS = new Set([
  "추천", "추천해줘", "알려줘", "알려주세요", "해줘", "해주세요", "뭐가", "뭐야",
  "어떤", "어떻게", "어디서", "괜찮은", "좋은", "좋아", "있나요", "인가요",
  "하나요", "할까", "될까", "나아", "제일", "가장", "관련", "대해", "요즘",
]);

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(/[가-힣a-z0-9]{2,}/g) ?? [];
  const seen = new Set<string>();
  for (const token of raw) {
    if (QUESTION_STOPWORDS.has(token)) continue;
    seen.add(token);
  }
  return [...seen];
}

function overlapCount(tokens: string[], haystack: string): number {
  return tokens.filter((token) => haystack.includes(token)).length;
}

export interface QuestionCoverage {
  question: string;
  covered: boolean;
}

export interface HeadingCoverage {
  heading: string;
  /** 이 소제목이 다루는 질문의 1-기반 번호, 없으면 null(=보강 내용) */
  questionIndex: number | null;
}

export interface BodyCoverage {
  questions: QuestionCoverage[];
  headings: HeadingCoverage[];
}

/**
 * 각 질문은 핵심 토큰의 절반 이상(최소 2개)이 본문에 등장하면 "다룸",
 * H2/H3 소제목은 토큰이 가장 많이 겹치는 질문에 귀속시킨다(겹침 0이면 보강).
 */
export function analyzeBodyCoverage(
  bodyMarkdown: string,
  questions: string[],
): BodyCoverage {
  const body = bodyMarkdown.toLowerCase();
  const tokensByQuestion = questions.map(tokenize);

  const questionCoverage: QuestionCoverage[] = questions.map(
    (question, index) => {
      const tokens = tokensByQuestion[index];
      if (tokens.length === 0) return { question, covered: false };
      const matched = overlapCount(tokens, body);
      return {
        question,
        covered: matched >= Math.max(2, Math.ceil(tokens.length / 2)),
      };
    },
  );

  const headings: HeadingCoverage[] = [];
  for (const match of bodyMarkdown.matchAll(/^#{2,3}\s+(.+)$/gm)) {
    const heading = match[1].trim();
    const headingLower = heading.toLowerCase();
    let bestIndex = -1;
    let bestScore = 0;
    for (let index = 0; index < tokensByQuestion.length; index += 1) {
      const tokens = tokensByQuestion[index];
      if (tokens.length === 0) continue;
      const score = overlapCount(tokens, headingLower);
      if (score >= 1 && score > bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }
    headings.push({
      heading,
      questionIndex: bestIndex >= 0 ? bestIndex + 1 : null,
    });
  }
  return { questions: questionCoverage, headings };
}
