import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHeroImagePrompt,
  buildImagePrompt,
  buildSectionImagePrompt,
  parseImageSlots,
  replaceImageSlot,
} from "../lib/content/image-prompts";

test("히어로 프롬프트는 3D 소프트렌더 스타일과 '텍스트 없음'을 명시한다", () => {
  const prompt = buildHeroImagePrompt("케겔 운동기구가 손 위에 떠 있는 장면", "#3182F6");
  assert.match(prompt, /3D soft-render/);
  assert.match(prompt, /no text/);
  assert.match(prompt, /케겔 운동기구가 손 위에 떠 있는 장면/);
  assert.match(prompt, /#3182F6/);
});

test("accentColor 를 안 주면 대체 문구가 들어간다", () => {
  const prompt = buildHeroImagePrompt("케겔 운동기구가 손 위에 떠 있는 장면");
  assert.match(prompt, /브랜드 포인트 컬러/);
});

test("섹션 프롬프트는 실사 사진 스타일이고 텍스트를 요구하지 않는다", () => {
  const prompt = buildSectionImagePrompt(
    "운동 매트 위에서 스트레칭하는 40대 여성의 모습",
  );
  assert.match(prompt, /candid photograph/);
  assert.match(prompt, /no text/);
  assert.doesNotMatch(prompt, /flat minimal infographic/);
});

test("buildImagePrompt 는 kind 에 따라 올바른 빌더로 위임한다", () => {
  const hero = buildImagePrompt({ kind: "hero", caption: "표지 장면" });
  const section = buildImagePrompt({ kind: "section", caption: "실사 장면" });
  assert.match(hero, /3D soft-render/);
  assert.match(section, /candid photograph/);
});

const SAMPLE_BODY = [
  "〔이미지: 케겔 운동기구가 손 위에 떠 있는 장면〕",
  "",
  "훅 문단입니다.",
  "",
  "## 📌 3줄 요약",
  "",
  "1. 하나",
  "",
  "## 🔍 종류부터 파악하자",
  "",
  "본문 문단.",
  "",
  "〔이미지: 삽입형·비삽입형 세 가지를 비교한 인포그래픽〕",
  "",
  "## 💬 자주 묻는 질문도 살펴보아요",
  "",
  "1️⃣ 질문",
  "✅ 답변",
].join("\n");

test("parseImageSlots: 첫 번째 자리는 hero, 나머지는 section, 상태는 empty", () => {
  const slots = parseImageSlots(SAMPLE_BODY);
  assert.equal(slots.length, 2);
  assert.equal(slots[0].kind, "hero");
  assert.equal(slots[0].status, "empty");
  assert.equal(slots[0].caption, "케겔 운동기구가 손 위에 떠 있는 장면");
  assert.equal(slots[0].url, undefined);
  assert.equal(slots[1].kind, "section");
  assert.equal(slots[1].caption, "삽입형·비삽입형 세 가지를 비교한 인포그래픽");
});

test("parseImageSlots: 이미 채워진 자리(![캡션](URL))는 status=filled, url 포함", () => {
  const filledBody = SAMPLE_BODY.replace(
    "〔이미지: 케겔 운동기구가 손 위에 떠 있는 장면〕",
    "![케겔 운동기구가 손 위에 떠 있는 장면](https://cdn.example.com/hero.png)",
  );
  const slots = parseImageSlots(filledBody);
  assert.equal(slots.length, 2);
  assert.equal(slots[0].status, "filled");
  assert.equal(slots[0].caption, "케겔 운동기구가 손 위에 떠 있는 장면");
  assert.equal(slots[0].url, "https://cdn.example.com/hero.png");
  assert.equal(slots[1].status, "empty");
});

test("replaceImageSlot: 이미 채워진 자리를 다시 업로드하면 새 URL로 교체된다", () => {
  const filledBody = SAMPLE_BODY.replace(
    "〔이미지: 케겔 운동기구가 손 위에 떠 있는 장면〕",
    "![케겔 운동기구가 손 위에 떠 있는 장면](https://cdn.example.com/old.png)",
  );
  const replaced = replaceImageSlot(filledBody, 0, "https://cdn.example.com/new.png");
  assert.match(
    replaced,
    /!\[케겔 운동기구가 손 위에 떠 있는 장면]\(https:\/\/cdn\.example\.com\/new\.png\)/,
  );
  assert.doesNotMatch(replaced, /old\.png/);
});

test("parseImageSlots: 이미지 자리가 없으면 빈 배열", () => {
  assert.deepEqual(parseImageSlots("## 제목\n\n본문"), []);
});

test("replaceImageSlot: 지정한 인덱스만 실제 이미지 마크다운으로 치환한다", () => {
  const replaced = replaceImageSlot(SAMPLE_BODY, 1, "https://cdn.example.com/a.png");
  assert.match(replaced, /!\[삽입형·비삽입형 세 가지를 비교한 인포그래픽\]\(https:\/\/cdn\.example\.com\/a\.png\)/);
  // index 0 자리는 그대로 남아 있어야 한다
  assert.match(replaced, /〔이미지: 케겔 운동기구가 손 위에 떠 있는 장면〕/);
  // 치환 후에도 나머지 본문은 그대로다
  assert.match(replaced, /## 💬 자주 묻는 질문도 살펴보아요/);
});

test("replaceImageSlot: 범위 밖 인덱스는 아무것도 바꾸지 않는다", () => {
  const replaced = replaceImageSlot(SAMPLE_BODY, 5, "https://cdn.example.com/a.png");
  assert.equal(replaced, SAMPLE_BODY);
});
