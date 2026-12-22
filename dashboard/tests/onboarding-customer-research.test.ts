import assert from "node:assert/strict";
import test from "node:test";
import { ResearchPayloadSchema } from "../lib/onboarding/contracts";
import {
  customerNote,
  customerValueLines,
  hiddenFromCustomer,
  sanitizeResearchForCustomer,
} from "../lib/onboarding/customer-research";

const LEAKS = ["운영자 제공 URL", "browser_targets", "value에서 뺐습니다", "운영자가 확인해 주세요", "고객 확인 질문:"];

test("customerNote drops operator sentences and strips the question label", () => {
  const note =
    "고객 확인 질문: 대표 전화번호가 02-111과 02-222로 다릅니다. 어느 쪽이 맞나요? 브라우저 후속 조사 대상(browser_targets 참조). 운영자가 확인해 주세요.";
  const out = customerNote(note);
  assert.equal(out, "대표 전화번호가 02-111과 02-222로 다릅니다. 어느 쪽이 맞나요?");
  for (const leak of LEAKS) assert.ok(!out.includes(leak), leak);
});

test("customerNote hides operator-only notes and internal-only notes completely", () => {
  assert.equal(customerNote("운영자용: 측정 설계 메모"), "");
  assert.equal(customerNote("value에서 뺐습니다. 운영자가 확인해 주세요."), "");
  assert.equal(customerNote("[독립 출처 2곳 미만으로 미확인 처리]"), "");
  assert.equal(customerNote("질문 2개: 주차가 가능한가요?\n예약은 어떻게 받나요?"), "주차가 가능한가요?\n예약은 어떻게 받나요?");
  assert.equal(customerNote(""), "");
});

test("customerValueLines removes internal value lines only", () => {
  assert.deepEqual(
    customerValueLines(["강남역 3번 출구 도보 3분", "운영자 제공 URL: https://x.example", "예약 페이지: https://y.example"]),
    ["강남역 3번 출구 도보 3분", "예약 페이지: https://y.example"],
  );
});

test("sanitizeResearchForCustomer filters per item and keeps hidden items hidden", () => {
  const research = ResearchPayloadSchema.parse({
    business_type: "hyperlocal",
    items: [
      { key: "address", label: "주소", status: "not_found", value: ["운영자 제공 URL: https://x.example"], sources: [], note: "고객 확인 질문: 주소가 맞나요? 운영자가 확인해 주세요." },
      { key: "custom_x", label: "실측", status: "confirmed", value: ["a"], sources: [], note: "운영자용 — 측정 설계" },
      { key: "keywords", label: "검색어", status: "confirmed", value: ["k"], sources: [], note: "browser_targets 참조" },
      { key: "url", label: "홈페이지", status: "confirmed", value: ["https://a.example"], sources: [], note: "" },
    ],
  });
  const out = sanitizeResearchForCustomer(research)!;
  assert.equal(out.items[0].note, "주소가 맞나요?");
  assert.deepEqual(out.items[0].value, []);
  assert.ok(hiddenFromCustomer(out.items[1]));
  assert.ok(hiddenFromCustomer(out.items[2]));
  assert.ok(!hiddenFromCustomer(out.items[3]));
  assert.ok(!JSON.stringify(out).match(/browser_targets|운영자 제공|운영자가 확인/));
  assert.equal(sanitizeResearchForCustomer(null), null);
});

import { formEffortNotice, isRequiredAnswerKey, unfilledRequiredKeys } from "../lib/onboarding/customer-research";

test("unfilledRequiredKeys follows the server's alternative sources", () => {
  assert.deepEqual(unfilledRequiredKeys({}), ["region", "specialty", "url"]);
  assert.deepEqual(unfilledRequiredKeys({ address: "서울 강남구 1", specialty: " ", blog: "https://b.example" }), ["specialty"]);
  assert.deepEqual(unfilledRequiredKeys({ region: "서울 강남구", category: "피부과", url: "https://a.example" }), []);
  assert.ok(isRequiredAnswerKey("specialty"));
  assert.ok(!isRequiredAnswerKey("press"));
});

test("formEffortNotice states the real number of boxes and promises no time", () => {
  const text = formEffortNotice({ questions: 3, missing: 4, required: 1 });
  assert.match(text, /10개/);
  assert.doesNotMatch(text, /분/);
});
