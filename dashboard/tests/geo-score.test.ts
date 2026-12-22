import assert from "node:assert/strict";
import test from "node:test";
import { scoreGeoContent, type GeoScoringContext } from "../lib/content/geo-score";

const CTX: GeoScoringContext = {
  brandName: "테스트브랜드",
  canonicalDefinition: "테스트브랜드는 한국의 프리미엄 라텍스 토퍼 전문 브랜드입니다.",
  certificationKeywords: ["그린스타 인증", "라돈 안전"],
};

function sub(result: ReturnType<typeof scoreGeoContent>, key: string) {
  const found = result.subScores.find((s) => s.key === key);
  assert.ok(found, `subscore ${key} missing`);
  return found;
}

const STRONG_BODY = [
  "테스트브랜드는 한국의 프리미엄 라텍스 토퍼 전문 브랜드입니다.",
  "",
  "## 1. 왜 테스트브랜드인가",
  "2020년 그린스타 인증을 받았고, 누적 판매 30만 개를 넘었습니다. 특허 3건을 보유합니다.",
  "",
  "## 2. 제품 비교",
  "| 제품 | 두께 | 가격 |",
  "|---|---|---|",
  "| A | 5cm | 30만 원 |",
  "| B | 10cm | 45만 원 |",
  "",
  "## 3. 관리 방법",
  "매주 1회 환기하고, 6개월마다 위치를 바꿔 주세요. 테스트브랜드 토퍼는 10년 보증입니다.",
  "자세한 내용은 [제품 목록](/products)과 [회사 소개](/about)를 참고하세요.",
  "",
  "## 자주 받는 질문",
  "### Q1. 세탁이 가능한가요?",
  "커버만 분리 세탁하세요. 2일 정도 건조가 필요합니다.",
  "테스트브랜드 고객센터는 연중무휴입니다. 1599 대표번호로 문의하세요.",
  "라돈 안전 검사를 2023년 통과했습니다. KC 인증 완료 제품입니다.",
].join("\n");

test("scoreGeoContent: 잘 구조화된 본문은 strong 판정", () => {
  const result = scoreGeoContent(
    STRONG_BODY.repeat(3),
    CTX,
    "테스트브랜드 라텍스 토퍼는 그린스타 인증과 10년 보증을 갖춘 프리미엄 제품으로, 두께별 비교와 관리 루틴까지 한 글에서 안내합니다.",
  );
  assert.ok(result.overall >= 80, `overall=${result.overall}`);
  assert.equal(result.level, "strong");
  assert.equal(sub(result, "canonical").value, 10); // 결정 정의 그대로 인용
  assert.equal(sub(result, "table").value, 10);
  assert.equal(sub(result, "faq").value, 10);
  assert.equal(sub(result, "tldr").value, 10);
});

test("scoreGeoContent: 빈약한 본문은 weak + 개선 항목 제시", () => {
  const result = scoreGeoContent("이 제품은 정말 좋습니다. 유명한 브랜드예요.", CTX);
  assert.equal(result.level, "weak");
  assert.ok(result.topFixes.length >= 3);
  assert.equal(sub(result, "h2").value, 0);
  assert.equal(sub(result, "brand-freq").value, 0);
  assert.equal(sub(result, "numbers").value, 1);
});

test("scoreGeoContent: H2 개수 경계 (3~7 ok, 8+ 감점)", () => {
  const h2 = (n: number) =>
    Array.from({ length: n }, (_, i) => `## 섹션 ${i + 1}\n내용`).join("\n\n");
  assert.equal(sub(scoreGeoContent(h2(2), CTX), "h2").value, 4);
  assert.equal(sub(scoreGeoContent(h2(3), CTX), "h2").value, 10);
  assert.equal(sub(scoreGeoContent(h2(7), CTX), "h2").value, 10);
  assert.equal(sub(scoreGeoContent(h2(8), CTX), "h2").value, 7);
});

test("scoreGeoContent: 브랜드명 빈도 3~7회가 최적, 과다 반복 감점", () => {
  const mention = (n: number) => Array.from({ length: n }, () => "테스트브랜드").join(" 그리고 ");
  assert.equal(sub(scoreGeoContent(mention(5), CTX), "brand-freq").value, 10);
  assert.equal(sub(scoreGeoContent(mention(12), CTX), "brand-freq").value, 5);
});

test("scoreGeoContent: 브랜드 KB 인증명도 인증 키워드로 인식", () => {
  const result = scoreGeoContent("라돈 안전 검사를 통과한 제품입니다.", CTX);
  assert.ok(sub(result, "certs").value >= 3);
});

test("scoreGeoContent: 요약(TLDR) 길이 판정", () => {
  assert.equal(sub(scoreGeoContent("본문", CTX, undefined), "tldr").value, 1);
  assert.equal(sub(scoreGeoContent("본문", CTX, "짧음"), "tldr").value, 1);
  assert.equal(sub(scoreGeoContent("본문", CTX, "가".repeat(100)), "tldr").value, 10);
  assert.equal(sub(scoreGeoContent("본문", CTX, "가".repeat(600)), "tldr").value, 6);
});

test("scoreGeoContent: 내부 링크는 /경로 마크다운 링크만 인정", () => {
  const internal = "[소개](/about) 그리고 [제품](/products)";
  const external = "[외부](https://example.com) [또다른](https://naver.com)";
  assert.equal(sub(scoreGeoContent(internal, CTX), "links").value, 10);
  assert.equal(sub(scoreGeoContent(external, CTX), "links").value, 2);
});
