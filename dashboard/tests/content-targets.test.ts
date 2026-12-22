import { test } from "node:test";
import assert from "node:assert/strict";
import { urlMatchKeys, urlsMatch, hostMatchesDomains } from "../lib/url-match";
import { ContentTargetPromptListSchema, ContentCreateRequestSchema } from "../lib/content/contracts";

test("발행 URL과 인용 URL의 표기 변형(스킴·www·slash·추적파라미터)을 같은 문서로 본다", () => {
  assert.equal(
    urlsMatch(
      "https://www.example.com/guide/",
      "http://example.com/guide?utm_source=chatgpt&fbclid=abc",
    ),
    true,
  );
  assert.equal(urlsMatch("https://example.com/guide", "https://example.com/other"), false);
});

test("네이버 블로그의 PostView·모바일 표기를 정식 주소와 동일 문서로 접는다", () => {
  assert.equal(
    urlsMatch(
      "https://blog.naver.com/example_clinic/223456789012",
      "https://blog.naver.com/PostView.naver?blogId=example_clinic&logNo=223456789012",
    ),
    true,
  );
  assert.equal(
    urlsMatch(
      "https://m.blog.naver.com/example_clinic/223456789012",
      "https://blog.naver.com/example_clinic/223456789012",
    ),
    true,
  );
  // 쿼리가 문서 식별자인 URL은 쿼리가 다르면 다른 문서다.
  assert.equal(
    urlsMatch(
      "https://blog.naver.com/PostView.naver?blogId=a&logNo=1",
      "https://blog.naver.com/PostView.naver?blogId=a&logNo=2",
    ),
    false,
  );
});

test("의미 있는 쿼리스트링은 보존되어 다른 문서끼리 오탐하지 않는다", () => {
  assert.equal(
    urlsMatch("https://shop.example.com/p?id=1", "https://shop.example.com/p?id=2"),
    false,
  );
  assert.equal(
    urlsMatch(
      "https://shop.example.com/p?id=1&utm_campaign=z",
      "https://shop.example.com/p?id=1",
    ),
    true,
  );
});

test("cited_domains 도메인 매칭은 서브도메인 방향 양쪽을 허용하고 다른 채널은 배제한다", () => {
  assert.equal(hostMatchesDomains("https://www.example.com/guide", ["example.com"]), true);
  assert.equal(hostMatchesDomains("https://blog.naver.com/x", ["cafe.naver.com"]), false);
});

test("타겟 프롬프트 목록은 중복 prompt_id와 상한 초과를 거부한다", () => {
  assert.equal(
    ContentTargetPromptListSchema.safeParse([
      { prompt_id: "NEUTRAL-001", intent_id: "" },
      { prompt_id: "NEUTRAL-001", intent_id: "i-1" },
    ]).success,
    false,
  );
  assert.equal(
    ContentTargetPromptListSchema.safeParse(
      Array.from({ length: 11 }, (_, index) => ({
        prompt_id: `P-${index}`,
        intent_id: "",
      })),
    ).success,
    false,
  );
  const parsed = ContentTargetPromptListSchema.parse([{ prompt_id: "COMP-014" }]);
  assert.deepEqual(parsed, [{ prompt_id: "COMP-014", intent_id: "" }]);
});

test("콘텐츠 생성 요청은 target_prompts를 선택 필드로 받는다", () => {
  const base = {
    title: "요실금 운동기구 비교",
    topic: "요실금 운동기구는 어떤 기준으로 골라야 하나요",
    content_type: "comparison" as const,
    length: "medium" as const,
    goal: "COMP 프롬프트 회수",
  };
  assert.equal(ContentCreateRequestSchema.safeParse(base).success, true);
  const withTargets = ContentCreateRequestSchema.parse({
    ...base,
    target_prompts: [{ prompt_id: "COMP-014", intent_id: "intent-9" }],
  });
  assert.equal(withTargets.target_prompts?.[0].prompt_id, "COMP-014");
});

test("urlMatchKeys는 파싱 불가 문자열에도 안전하게 동작한다", () => {
  assert.deepEqual(urlMatchKeys(""), []);
  assert.equal(urlMatchKeys("not a url ::: definitely").length > 0, true);
});
