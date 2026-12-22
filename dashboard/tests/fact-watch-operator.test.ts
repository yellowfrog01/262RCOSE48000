/**
 * AI 오답 감시 1c — 운영자 화면(읽기·요약·숨김·기준 고치기)과 권한.
 * 고정 JSON 은 파이썬 fact_watch 의 실제 출력이다(tests/fixtures/fact-watch/generate.py 로 다시 만든다).
 * 라우트는 진짜 Next 핸들러 + 진짜 supabase-js + 진짜 SQL(PGlite, 마이그레이션 전부) 위에서 부른다.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PGlite } from "@electric-sql/pglite";
import { callRoute } from "./fixtures/route-call";
import { createMigratedDb } from "./fixtures/pglite-db";
import { PostgrestBridge } from "./fixtures/postgrest-bridge";
import {
  FACT_WATCH_PENDING_TEXT,
  FACT_WATCH_RECHECK_NOTICE,
  OPERATOR_FACT_KEYS,
} from "../lib/clinic/fact-watch-contracts";
import {
  factsFromDrafts,
  mergeOperatorFacts,
  parseCheckRow,
  referenceRows,
  summarizeFactWatch,
  type FactWatchState,
} from "../lib/clinic/fact-watch-view";
import { FactWatchView } from "../components/clinic/FactWatchView";
import { CUSTOMER_HIDDEN_SEGMENTS, customerNav, customerRedirect } from "../lib/clinic/menu";
import { OnboardingForm } from "../components/onboarding/OnboardingForm";
import { CUSTOMER_LABELS, customerItemLabel } from "../lib/onboarding/customer-research";
import { CustomerAnswersSchema, ResearchPayloadSchema, type OnboardingView } from "../lib/onboarding/contracts";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const FIXTURES = path.join(__dirname, "fixtures", "fact-watch");
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8")) as Record<string, unknown>;
const DONE = fixture("check-done.json");
const PARTIAL = fixture("check-partial.json");
const FAILED = fixture("check-failed.json");
const SKIPPED = fixture("check-skipped.json");
const UNPARSED_REF = fixture("reference-unparsed.json");

const KEY_PHONE_WRONG = "9d7c4e575763d69a";

function parsed(row: Record<string, unknown>) {
  const result = parseCheckRow(row);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

// ---------------------------------------------------------------- 파싱·요약

describe("parseCheckRow + summarizeFactWatch (파이썬 실제 출력)", () => {
  test("done 행: 단계별 묶음과 숨기지 않은 1·2단계 수", () => {
    const summary = summarizeFactWatch(parsed(DONE), []);
    assert.equal(summary.state, "wrong");
    assert.deepEqual(summary.severityCounts, { 1: 2, 2: 1, 3: 2 });
    assert.equal(summary.wrongCount, 3);
    assert.equal(summary.headline, "틀린 정보 3건");
    assert.deepEqual(
      summary.groups.map((g) => [g.severity, g.label, g.findings.map((f) => f.kind)]),
      [
        [1, "바로 고칠 것", ["phone_wrong", "open_on_closed_day"]],
        [2, "고칠 것", ["closes_earlier"]],
        [3, "확인해 볼 것", ["opens_earlier", "unknown_staff"]],
      ],
    );
    assert.deepEqual(summary.noReferenceByField, [{ field: "price", label: "가격", count: 1 }]);
    assert.equal(summary.matches.length, 3);
    assert.deepEqual(
      summary.discarded.map((d) => [d.reason, d.claims.length]).sort(),
      [["echo_of_question", 1], ["not_about_us", 1], ["not_assertive", 1], ["quote_not_found", 1]],
    );
    assert.equal(summary.meta?.run_id, "20261101-101500");
    assert.deepEqual([summary.meta?.answersChecked, summary.meta?.answersTotal], [13, 13]);
  });

  test("숨긴 건은 1·2단계 수에서 빠지고 접힌 목록으로 간다. 해제하면 돌아온다", () => {
    const row = parsed(DONE);
    const hidden = summarizeFactWatch(row, [{ finding_key: KEY_PHONE_WRONG, note: "고객 확인: 새 번호" }]);
    assert.equal(hidden.wrongCount, 2);
    assert.equal(hidden.headline, "틀린 정보 2건");
    assert.deepEqual(hidden.dismissed.map((d) => [d.finding.finding_key, d.note]), [[KEY_PHONE_WRONG, "고객 확인: 새 번호"]]);
    assert.ok(!hidden.groups.flatMap((g) => g.findings).some((f) => f.finding_key === KEY_PHONE_WRONG));
    const restored = summarizeFactWatch(row, []);
    assert.equal(restored.wrongCount, 3);
    assert.equal(restored.dismissed.length, 0);
  });

  test("1·2단계를 모두 숨기면 '틀린 정보 0건'이지만 숨긴 수를 함께 말한다", () => {
    const row = parsed(DONE);
    const keys = summarizeFactWatch(row, []).groups.filter((g) => g.severity < 3).flatMap((g) => g.findings.map((f) => ({ finding_key: f.finding_key })));
    const summary = summarizeFactWatch(row, keys);
    assert.equal(summary.state, "clean");
    assert.equal(summary.headline, "틀린 정보 0건");
    assert.match(summary.detail, /숨긴 3건/);
  });

  test("모르는 필드는 무시하고 읽는다", () => {
    const row = structuredClone(DONE) as Record<string, unknown>;
    row.future_column = { x: 1 };
    (row.findings as Record<string, unknown>[])[0].new_field = "새 값";
    (row.claims as Record<string, unknown>[])[0].extra = [1, 2];
    const summary = summarizeFactWatch(parseCheckRow(row), []);
    assert.equal(summary.wrongCount, 3);
  });

  test("깨진 행은 '읽지 못함'이고 0건으로 보이지 않는다", () => {
    for (const broken of [
      { ...DONE, findings: "not-an-array" },
      { ...DONE, status: "running" },
      { ...DONE, findings: [{ finding_key: "zz", verdict: "wrong" }] },
      null,
      "garbage",
    ]) {
      const result = parseCheckRow(broken);
      assert.equal(result.ok, false);
      const summary = summarizeFactWatch(result, []);
      assert.equal(summary.state, "unreadable");
      assert.doesNotMatch(summary.headline, /0건/);
    }
  });

  test("claims·기준만 깨지면 결과는 읽고 그 칸만 '읽지 못함'", () => {
    const result = parseCheckRow({ ...DONE, claims: [{ nope: true }], reference_snapshot: { fields: "x" } });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.check.claims, null);
    assert.equal(result.check.reference, null);
    const summary = summarizeFactWatch(result, []);
    assert.equal(summary.wrongCount, 3);
    assert.equal(summary.discardedReadable, false);
  });
});

// ---------------------------------------------------------------- 상태 문구

describe("상태 문구는 서로 다르고 '0건'은 확인을 마친 경우에만", () => {
  const cases: Array<[string, ReturnType<typeof parseCheckRow> | null, FactWatchState]> = [
    ["미실행", null, "none"],
    ["실패", parseCheckRow(FAILED), "failed"],
    ["기준 없음", parseCheckRow(SKIPPED), "no_reference"],
    ["일부만 확인", parseCheckRow(PARTIAL), "partial"],
    ["진행 중", parseCheckRow({ ...DONE, status: "pending", checked_at: null, findings: [], claims: [] }), "pending"],
    ["언급 없음", parseCheckRow({ ...DONE, answers_total: 0, answers_checked: 0, findings: [], claims: [] }), "no_mentions"],
    ["0건", parseCheckRow({ ...DONE, findings: (DONE.findings as { verdict: string }[]).filter((f) => f.verdict === "match") }), "clean"],
  ];

  test("상태 판정", () => {
    for (const [name, row, state] of cases) assert.equal(summarizeFactWatch(row, []).state, state, name);
  });

  test("문구가 모두 다르다", () => {
    const headlines = cases.map(([, row]) => summarizeFactWatch(row, []).headline);
    assert.equal(new Set(headlines).size, headlines.length, headlines.join(" | "));
  });

  test("'틀린 정보 0건'은 clean 에서만 나온다", () => {
    for (const [name, row, state] of cases) {
      const s = summarizeFactWatch(row, []);
      const text = `${s.headline} ${s.detail}`;
      if (state === "clean") assert.equal(s.headline, "틀린 정보 0건");
      else assert.doesNotMatch(text, /틀린 정보 0건/, name);
    }
  });

  test("일부만 확인은 status=done 이어도 일부임을 말하고 확인 수를 보인다", () => {
    assert.equal(PARTIAL.status, "done");
    const s = summarizeFactWatch(parseCheckRow(PARTIAL), []);
    assert.match(s.headline, /일부만 확인/);
    assert.match(s.detail, /3\/13/);
    assert.match(s.detail, /호출 수 한도/);
    // 한도 표시가 없어도 확인 수가 모자라면 일부만 확인
    const quiet = summarizeFactWatch(parseCheckRow({ ...DONE, error: null, answers_checked: 5 }), []);
    assert.equal(quiet.state, "partial");
  });

  test("실패는 사유와 '전체 결과가 아님'을 말하고, 남은 결과는 보여 준다", () => {
    const s = summarizeFactWatch(parseCheckRow(FAILED), []);
    assert.match(s.detail, /주장 추출 실패/);
    assert.match(s.detail, /12\/13/);
    assert.ok(s.groups.length > 0);
  });

  test("기준 없음은 기준을 채우라고 말한다", () => {
    const s = summarizeFactWatch(parseCheckRow(SKIPPED), []);
    assert.match(s.headline, /기준/);
    assert.match(s.detail, /기준 정보/);
  });
});

// ---------------------------------------------------------------- 작업 F(F7·F1)

describe("작업 F: '틀린 정보 0건'은 실제로 대조한 주장이 있을 때만", () => {
  const findings = DONE.findings as { verdict: string; claims: string[] }[];
  const noRefOnly = findings.filter((f) => f.verdict === "no_reference");
  const compared = findings.filter((f) => f.verdict !== "no_reference");
  const claimsIn = (list: { claims: string[] }[]) => list.reduce((n, f) => n + f.claims.length, 0);

  test("주장이 전부 기준 없음이면 0건이라 하지 않고 '대조하지 못함'을 말한다", () => {
    assert.ok(noRefOnly.length > 0);
    const s = summarizeFactWatch(parseCheckRow({ ...DONE, findings: noRefOnly }), []);
    assert.equal(s.state, "not_compared");
    assert.equal(s.headline, "대조한 주장이 없습니다");
    assert.match(s.detail, /기준이 있는 항목에 대한 주장이 없었습니다/);
    assert.doesNotMatch(`${s.headline} ${s.detail}`, /0건/);
  });

  test("주장 자체가 없으면 0건이되 '병원 사실에 대한 주장이 없었습니다'를 덧붙인다", () => {
    const s = summarizeFactWatch(parseCheckRow({ ...DONE, findings: [] }), []);
    assert.equal(s.state, "clean");
    assert.equal(s.headline, "틀린 정보 0건");
    assert.match(s.detail, /병원 사실에 대한 주장이 없었습니다/);
  });

  test("그 밖에는 상태 줄에 '대조한 주장 N건'을 함께 적는다", () => {
    const matchOnly = findings.filter((f) => f.verdict === "match");
    const clean = summarizeFactWatch(parseCheckRow({ ...DONE, findings: [...matchOnly, ...noRefOnly] }), []);
    assert.equal(clean.state, "clean");
    assert.match(clean.detail, new RegExp(`대조한 주장 ${claimsIn(matchOnly)}건`));
    const wrong = summarizeFactWatch(parseCheckRow(DONE), []);
    assert.match(wrong.detail, new RegExp(`대조한 주장 ${claimsIn(compared)}건`));
    const partial = summarizeFactWatch(parseCheckRow(PARTIAL), []);
    assert.match(partial.detail, /대조한 주장 \d+건/);
  });

  test("새 탈락 사유(value_not_in_quote)에 라벨이 있고, 모르는 사유도 화면이 죽지 않는다", () => {
    const claims = structuredClone(DONE.claims) as Record<string, unknown>[];
    claims[0].discard_reason = "value_not_in_quote";
    claims[1].discard_reason = "future_reason_x";
    const s = summarizeFactWatch(parseCheckRow({ ...DONE, claims }), []);
    const labels = Object.fromEntries(s.discarded.map((d) => [d.reason, d.label]));
    assert.equal(labels.value_not_in_quote, "값이 인용문에 없음(옮겨 적기 실수)");
    assert.equal(labels.future_reason_x, "future_reason_x");
    const html = view({
      data: {
        availability: "ready",
        onboarding: { version: 3, display_name: "튼튼피부과의원", status: "live", operator_facts: {} },
        check: parseCheckRow({ ...DONE, claims }),
        dismissals: [],
      },
    });
    assert.match(html, /값이 인용문에 없음/);
    assert.match(html, /future_reason_x/);
  });
});

// ---------------------------------------------------------------- 기준 정보 줄

describe("referenceRows / operator_facts 초안", () => {
  test("해석하지 못한 기준은 고치는 법을 알려 준다", () => {
    const rows = referenceRows(UNPARSED_REF as never, {});
    const hours = rows.find((r) => r.key === "hours")!;
    assert.equal(hours.state, "unparsed");
    assert.match(hours.hint ?? "", /입력은 있지만 해석하지 못했습니다\. 예: 평일 10:00~19:00/);
    assert.deepEqual(hours.raw, ["격주 토요일 진료, 평일은 전화 문의"]);
    assert.equal(hours.source, "operator");
    const phone = rows.find((r) => r.key === "phone")!;
    assert.equal(phone.state, "ok");
    assert.equal(phone.hint, null);
    const staff = rows.find((r) => r.key === "staff")!;
    assert.equal(staff.state, "missing");
    assert.deepEqual(rows.find((r) => r.key === "branch")!.raw, ["강남점"]);
    assert.deepEqual(rows.map((r) => r.key), [...OPERATOR_FACT_KEYS]);
  });

  test("저장한 값이 마지막 점검 기준과 다르면 반영 대기로 표시", () => {
    const rows = referenceRows(UNPARSED_REF as never, { hours: ["평일 10:00~19:00"], phone: ["02-123-4567"] });
    assert.equal(rows.find((r) => r.key === "hours")!.pending, true);
    assert.equal(rows.find((r) => r.key === "phone")!.pending, false);
  });

  test("초안 → 저장 값: 빈 줄·앞뒤 공백 제거, 모든 key 포함", () => {
    const facts = factsFromDrafts({ hours: " 평일 10:00~19:00 \n\n토요일 10:00~14:00", phone: "  " });
    assert.deepEqual(facts.hours, ["평일 10:00~19:00", "토요일 10:00~14:00"]);
    assert.deepEqual(facts.phone, []);
    assert.deepEqual(Object.keys(facts).sort(), [...OPERATOR_FACT_KEYS].sort());
  });

  test("병합: 빈 목록은 지우고, 이 화면이 다루지 않는 key 는 그대로 둔다", () => {
    const merged = mergeOperatorFacts({ phone: ["02-1"], products: ["보톡스"], hours: ["x"] }, { phone: [], hours: ["평일 10:00~19:00"] });
    assert.deepEqual(merged, { products: ["보톡스"], hours: ["평일 10:00~19:00"] });
  });
});

// ---------------------------------------------------------------- 화면

function view(props: Partial<React.ComponentProps<typeof FactWatchView>> = {}) {
  return renderToStaticMarkup(
    React.createElement(FactWatchView, {
      brand: "c_tt12ab34",
      data: {
        availability: "ready",
        onboarding: { version: 3, display_name: "튼튼피부과의원", status: "live", operator_facts: {} },
        check: parseCheckRow(DONE),
        dismissals: [],
      },
      ...props,
    }),
  );
}

describe("FactWatchView", () => {
  test("상태 줄·결과 묶음·출처·기준 정보", () => {
    const html = view();
    for (const text of ["틀린 정보 3건", "20261101-101500", "13/13", "바로 고칠 것", "고칠 것", "확인해 볼 것",
      "02-123-9999", "02-123-4567", "강남 피부과 추천해 줘", "튼튼피부과의원 대표번호는 02-123-9999입니다.",
      "기준이 없어 확인하지 못한 주장", "진료시간·휴진일", "지점명", FACT_WATCH_RECHECK_NOTICE]) {
      assert.ok(html.includes(text), text);
    }
    assert.match(html, /숨기기/);
  });

  test("재대조 안내는 스위치 조건을 밝힌다", () => {
    assert.match(FACT_WATCH_RECHECK_NOTICE, /켜져 있으면/);
    assert.match(FACT_WATCH_RECHECK_NOTICE, /꺼져 있으면 반영되지 않습니다/);
  });

  test("저장 값이 마지막 점검 기준과 다르면 사실 그대로의 문장을 보인다(대기 표시 아님)", () => {
    const data = {
      availability: "ready" as const,
      onboarding: { version: 3, display_name: "튼튼피부과의원", status: "live", operator_facts: { phone: ["02-555-0000"] } },
      check: parseCheckRow(DONE),
      dismissals: [],
    };
    const html = view({ data });
    assert.ok(html.includes(FACT_WATCH_PENDING_TEXT));
    assert.ok(!html.includes("반영 대기"));
    // 저장 값이 마지막 점검 기준 원문과 같으면 문장이 없다(fixture 기준은 운영자 값으로 만들었다)
    const same = {
      ...data,
      onboarding: { ...data.onboarding, operator_facts: {
        phone: ["02-123-4567"], address: ["서울 강남구 테헤란로 123 5층"],
        hours: ["평일 10:00~19:00", "토요일 10:00~15:00", "일요일·공휴일 휴진"], staff: ["홍길동 대표원장"] } },
    };
    assert.ok(!view({ data: same }).includes(FACT_WATCH_PENDING_TEXT), "같으면 문장도 없다");
  });

  test("0027 미적용이면 안내 문구만", () => {
    const html = view({ data: { availability: "not_ready" } });
    assert.match(html, /마이그레이션 0027 적용 필요/);
    assert.doesNotMatch(html, /틀린 정보/);
  });

  test("AI 가 만든 텍스트는 텍스트로만 그린다(HTML·마크다운·링크 해석 없음)", () => {
    const evil = structuredClone(DONE) as { findings: Array<{ claimed: string; sources: Array<{ quote: string; question: string }> }> };
    evil.findings[0].claimed = "<img src=x onerror=alert(1)>";
    evil.findings[0].sources[0].quote = "**굵게** [링크](https://evil.example) <script>alert(1)</script>";
    evil.findings[0].sources[0].question = "https://evil.example/q";
    const html = view({ data: { availability: "ready", onboarding: null, check: parseCheckRow(evil), dismissals: [] } });
    assert.ok(!html.includes("<img src=x"), "img 태그가 그대로 나오면 안 된다");
    assert.ok(!html.includes("<script>"), "script 태그가 그대로 나오면 안 된다");
    assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(html.includes("**굵게**"), "마크다운을 해석하지 않는다");
    assert.ok(!html.includes('href="https://evil.example'), "링크로 만들지 않는다");
    assert.ok(!html.includes("<strong>굵게"));
  });

  test("화면 소스에 dangerouslySetInnerHTML·마크다운 렌더러가 없다", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "components", "clinic", "FactWatchView.tsx"), "utf8");
    assert.doesNotMatch(src, /dangerouslySetInnerHTML|SafeMarkdown|react-markdown|marked/);
  });
});

// ---------------------------------------------------------------- 고객 화면 무변경·운영자 내비게이션

describe("고객 화면에는 아무것도 추가되지 않는다", () => {
  test("fact-watch 는 고객 숨김 경로이고 고객 메뉴에 없다", () => {
    assert.ok(CUSTOMER_HIDDEN_SEGMENTS.includes("fact-watch"));
    const customer = { admin: false, brand: "c_tt12ab34", brands: [] };
    assert.equal(customerRedirect("/c_tt12ab34/fact-watch", customer), "/c_tt12ab34");
    assert.equal(customerRedirect("/c_tt12ab34/fact-watch", { admin: true, brand: null, brands: [] }), null);
    assert.ok(!customerNav("/c_tt12ab34").flatMap((g) => g.items).some((i) => i.href.includes("fact-watch")));
  });

  test("사이드바 링크는 운영자 메뉴 안에만 있다", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "components", "shell", "Sidebar.tsx"), "utf8");
    const adminStart = src.indexOf("showAdminNav\n    ? [");
    const customerStart = src.indexOf("...customerNav(base)");
    assert.ok(adminStart > 0 && customerStart > adminStart);
    const hits = [...src.matchAll(/fact-watch/g)].map((m) => m.index!);
    assert.ok(hits.length > 0);
    for (const at of hits) assert.ok(at > adminStart && at < customerStart, "운영자 묶음 밖에 링크가 있다");
  });

  test("고객 홈·할 일·메뉴 소스는 오답 감시를 모른다", () => {
    for (const file of ["components/clinic/ClinicHome.tsx", "lib/clinic/home-data.ts", "lib/clinic/todo-counts.ts", "lib/clinic/menu.ts", "app/[brand]/page.tsx"]) {
      const src = fs.readFileSync(path.join(__dirname, "..", file), "utf8").replace(/"fact-watch",.*\n/, "");
      assert.doesNotMatch(src, /fact[-_]?watch|ai_fact|FactWatch/i, file);
    }
  });

  test("페이지는 운영자가 아니면 돌려보낸다(서버 쪽 방어)", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "app", "[brand]", "fact-watch", "page.tsx"), "utf8");
    assert.match(src, /if \(!session\?\.admin\) redirect\(/);
  });
});

// ---------------------------------------------------------------- 온보딩 고객 확인 화면의 새 항목

describe("온보딩 새 항목(phone·hours·staff) 라벨과 빈칸 예시", () => {
  const itemOf = (key: string, label: string, status: "confirmed" | "not_found", ...value: string[]) => ({ key, label, status, value, sources: [], note: "" });
  function state(items: ReturnType<typeof itemOf>[]): OnboardingView {
    return {
      brand_slug: "c_ab12cd34", display_name: "예시피부과", status: "awaiting_customer", business_type: "hyperlocal",
      research: ResearchPayloadSchema.parse({ business_type: "hyperlocal", items }),
      research_started_at: null, research_error: null, customer_answers: CustomerAnswersSchema.parse({}),
      submitted_at: null, measurement_design: null, confirmed_at: null, prompts_review_started_at: null,
      prompts_approval_mode: null, prompts_approved_at: null, prompts_locked_at: null, version: 1, updated_at: null,
    };
  }

  test("세 항목의 고객 라벨이 조사원이 쓴 라벨보다 앞선다. 기존 항목은 그대로", () => {
    assert.equal(CUSTOMER_LABELS.phone, "대표 전화번호");
    assert.equal(CUSTOMER_LABELS.hours, "진료시간·휴진일");
    assert.equal(CUSTOMER_LABELS.staff, "의료진 (이름·직함)");
    assert.equal(customerItemLabel({ key: "phone", label: "phone 번호(운영자 확인)" }), "대표 전화번호");
    assert.equal(customerItemLabel({ key: "hours", label: "" }), "진료시간·휴진일");
    // 기존 동작: 조사원 라벨이 있으면 그것, 없으면 고정 라벨
    assert.equal(customerItemLabel({ key: "address", label: "정확한 주소" }), "정확한 주소");
    assert.equal(customerItemLabel({ key: "address", label: "address" }), "주소·연락처");
    assert.equal(customerItemLabel({ key: "custom_x", label: "직접 붙인 라벨" }), "직접 붙인 라벨");
  });

  test("빈칸 예시는 파서가 읽는 형식이다", () => {
    const html = renderToStaticMarkup(React.createElement(OnboardingForm, {
      brand: "c_ab12cd34",
      state: state([
        itemOf("url", "URL", "confirmed", "https://clinic.example/"),
        itemOf("phone", "전화", "not_found"),
        itemOf("hours", "진료시간", "not_found"),
        itemOf("staff", "의료진", "not_found"),
      ]),
    }));
    assert.ok(html.includes("평일 10:00~19:00 / 토요일 10:00~14:00 / 일요일·공휴일 휴진 / 점심 13:00~14:00"), "진료시간 예시");
    assert.ok(html.includes("예) 02-123-4567"), "전화 예시");
    assert.ok(html.includes("예) 홍길동 대표원장 / 김철수 원장(피부과 전문의)"), "의료진 예시");
    assert.ok(html.includes("대표 전화번호") && html.includes("의료진 (이름·직함)"));
  });
});

// ---------------------------------------------------------------- 진짜 라우트·진짜 SQL

const SLUG = "c_tt12ab34";
const OTHER = "c_ot12ab34";
let db: PGlite;
let bridge: PostgrestBridge;
const SAVED_ENV = { ...process.env };
let adminCookie = "";
let customerCookie = "";
let otherCustomerCookie = "";
let adminId = "";

const sql = async (text: string, params: unknown[] = []) => (await db.query<Record<string, unknown>>(text, params)).rows;

async function insertCheck(row: Record<string, unknown>) {
  const cols = ["brand_slug", "run_id", "status", "attempts", "last_attempt_at", "checked_at", "error", "answers_total",
    "answers_checked", "cost_usd", "model", "extractor_version", "reference_hash", "reference_snapshot", "claims", "findings"];
  const json = new Set(["reference_snapshot", "claims", "findings"]);
  await sql(
    `insert into public.ai_fact_checks (${cols.join(",")}) values (${cols.map((c, i) => (json.has(c) ? `$${i + 1}::text::jsonb` : `$${i + 1}`)).join(",")})`,
    cols.map((c) => (json.has(c) ? (row[c] == null ? null : JSON.stringify(row[c])) : row[c])),
  );
}

describe("라우트·저장소 (PGlite)", () => {
  before(async () => {
    db = await createMigratedDb();
    bridge = new PostgrestBridge(db);
    const url = await bridge.listen();
    Object.assign(process.env, {
      SUPABASE_URL: url,
      SUPABASE_SERVICE_ROLE_KEY: "fact-watch-service-role",
      SESSION_SECRET: "fact-watch-secret-fact-watch-secret-1",
      DATA_BACKEND: "db",
    });
    const { signSession, SESSION_COOKIE } = await import("../lib/auth");
    const [admin] = await sql(`insert into public.accounts (email, password_hash, is_admin) values ('ops@clinic.test', 'x', true) returning id`);
    const [customer] = await sql(`insert into public.accounts (email, password_hash, brand_slug) values ('owner@clinic.test', 'x', $1) returning id`, [SLUG]);
    adminId = String(admin.id);
    adminCookie = `${SESSION_COOKIE}=${await signSession({ sub: adminId, email: "ops@clinic.test", brand: null, admin: true, brands: [] })}`;
    customerCookie = `${SESSION_COOKIE}=${await signSession({ sub: String(customer.id), email: "owner@clinic.test", brand: SLUG, admin: false, brands: [] })}`;
    otherCustomerCookie = `${SESSION_COOKIE}=${await signSession({ sub: "x", email: "o@clinic.test", brand: OTHER, admin: false, brands: [] })}`;
    await sql(`insert into public.brand_onboarding (brand_slug, display_name, status, version) values ($1, '튼튼피부과의원', 'live', 3)`, [SLUG]);
    await insertCheck({ ...DONE, run_id: "20261001-101500", findings: [], claims: [] }); // 더 오래된 회차
    await insertCheck(DONE);
  });

  after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in SAVED_ENV)) delete process.env[key];
    Object.assign(process.env, SAVED_ENV);
    await bridge.close();
    await db.close();
  });

  const factsRoute = "brands/[brand]/fact-watch/operator-facts";
  const dismissRoute = "brands/[brand]/fact-watch/dismissals";
  const put = (cookie: string, body: unknown, brand = SLUG) =>
    callRoute({ route: factsRoute, method: "PUT", params: { brand }, cookie, body });
  const dismiss = (cookie: string, body: unknown, brand = SLUG) =>
    callRoute({ route: dismissRoute, method: "POST", params: { brand }, cookie, body });
  const restore = (cookie: string, key: string, brand = SLUG) =>
    callRoute({ route: dismissRoute, method: "DELETE", params: { brand }, cookie, query: `?finding_key=${key}` });

  test("로더: 최신 회차 1건 + 숨김 목록 + 온보딩 기준", async () => {
    const { loadFactWatch } = await import("../lib/clinic/fact-watch");
    const data = await loadFactWatch(SLUG);
    assert.equal(data.availability, "ready");
    if (data.availability !== "ready") return;
    assert.ok(data.check && data.check.ok);
    if (!data.check?.ok) return;
    assert.equal(data.check.check.core.run_id, "20261101-101500");
    assert.equal(summarizeFactWatch(data.check, data.dismissals).wrongCount, 3);
    assert.deepEqual(data.onboarding, { version: 3, display_name: "튼튼피부과의원", status: "live", operator_facts: {} });
    const none = await loadFactWatch("c_none0000");
    assert.equal(none.availability === "ready" && none.check, null);
  });

  test("권한: 익명 401, 고객(본인 병원 포함) 403, 다른 병원 고객 403", async () => {
    const body = { expected_facts: {}, facts: { phone: ["02-123-4567"] } };
    assert.equal((await put("", body)).status, 401);
    assert.equal((await put(customerCookie, body)).status, 403);
    assert.equal((await put(otherCustomerCookie, body)).status, 403);
    assert.equal((await dismiss("", { finding_key: KEY_PHONE_WRONG })).status, 401);
    assert.equal((await dismiss(customerCookie, { finding_key: KEY_PHONE_WRONG })).status, 403);
    assert.equal((await restore(customerCookie, KEY_PHONE_WRONG)).status, 403);
    const rows = await sql(`select operator_facts, version from public.brand_onboarding where brand_slug = $1`, [SLUG]);
    assert.deepEqual(rows[0], { operator_facts: {}, version: 3 }, "고객 요청은 아무것도 바꾸지 않는다");
    assert.equal((await sql(`select count(*)::int as n from public.ai_fact_dismissals`))[0].n, 0);
  });

  test("operator_facts 입력 검증: 허용 key·줄 수·줄 길이·형식", async () => {
    const bad = [
      { expected_facts: {}, facts: { products: ["보톡스"] } },
      { expected_facts: {}, facts: { phone: "02-123-4567" } },
      { expected_facts: {}, facts: { phone: Array.from({ length: 31 }, (_, i) => `02-000-${i}`) } },
      { expected_facts: {}, facts: { hours: ["가".repeat(501)] } },
      { expected_facts: "x", facts: {} },
      { facts: {} },
      { expected_facts: {}, facts: {}, extra: 1 },
      // 작업 F(F9): 예전 요청 꼴(version)은 받지 않는다 — 운영자 저장은 version 을 쓰지 않는다
      { version: 3, facts: {} },
    ];
    for (const body of bad) assert.equal((await put(adminCookie, body)).status, 400, JSON.stringify(body).slice(0, 80));
    const ok = await put(adminCookie, { expected_facts: {}, facts: { phone: Array.from({ length: 30 }, () => "02-123-4567"), hours: ["가".repeat(500)] } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // 되돌려 둔다
    const back = await put(adminCookie, { expected_facts: (ok.body as { operator_facts: unknown }).operator_facts, facts: { phone: [], hours: [] } });
    assert.equal(back.status, 200);
  });

  test("operator_facts 저장과 동시 저장 충돌(이전에 읽은 operator_facts 와 비교)", async () => {
    // 작업 F(F9): 운영자 저장은 brand_onboarding.version 을 올리지 않는다(고객 온보딩 제출을 막지 않게).
    // 예전에는 version+1 과 version 충돌을 고정했으나, 이제 충돌 검사는 이전에 읽은 operator_facts 값으로 한다.
    const current = Number((await sql(`select version from public.brand_onboarding where brand_slug = $1`, [SLUG]))[0].version);
    await sql(`update public.brand_onboarding set operator_facts = '{"products":["여드름"]}'::jsonb where brand_slug = $1`, [SLUG]);
    const saved = await put(adminCookie, { expected_facts: { products: ["여드름"] }, facts: { hours: [" 평일 10:00~19:00 ", "", "일요일·공휴일 휴진"], branch: ["강남점"] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const body = saved.body as { ok: boolean; version: number; operator_facts: Record<string, string[]>; notice: string };
    assert.equal(body.version, current, "version 은 그대로");
    assert.deepEqual(body.operator_facts, { products: ["여드름"], hours: ["평일 10:00~19:00", "일요일·공휴일 휴진"], branch: ["강남점"] });
    assert.equal(body.notice, FACT_WATCH_RECHECK_NOTICE);
    const row = (await sql(`select operator_facts, version, status from public.brand_onboarding where brand_slug = $1`, [SLUG]))[0];
    assert.deepEqual(row, { operator_facts: body.operator_facts, version: current, status: "live" }, "상태·version 은 그대로");
    // 키 순서만 다른 같은 값은 충돌이 아니다
    const reordered = await put(adminCookie, { expected_facts: { branch: ["강남점"], hours: body.operator_facts.hours, products: ["여드름"] }, facts: { branch: ["강남점"] } });
    assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
    // 그 사이 다른 운영자가 바꿨으면(읽은 값과 다르면) 409 이고 아무것도 바꾸지 않는다
    const stale = await put(adminCookie, { expected_facts: { products: ["여드름"] }, facts: { phone: ["02-999-9999"] } });
    assert.equal(stale.status, 409);
    assert.deepEqual((stale.body as { error: string }).error, "fact_watch_version_conflict");
    assert.deepEqual((await sql(`select operator_facts from public.brand_onboarding where brand_slug = $1`, [SLUG]))[0].operator_facts, body.operator_facts);
    const missing = await put(adminCookie, { expected_facts: {}, facts: {} }, "c_none0000");
    assert.equal(missing.status, 404);
  });

  test("운영자 기준 저장이 열어 둔 고객 온보딩 제출(낙관 잠금)을 막지 않는다", async () => {
    const OPEN = "c_open1234";
    await sql(`insert into public.brand_onboarding (brand_slug, display_name, status, version) values ($1, '열린병원', 'awaiting_customer', 7)`, [OPEN]);
    // 고객이 폼을 연 시점의 version
    const seen = Number((await sql(`select version from public.brand_onboarding where brand_slug = $1`, [OPEN]))[0].version);
    const saved = await put(adminCookie, { expected_facts: {}, facts: { phone: ["02-123-4567"] } }, OPEN);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const { transitionOnboarding } = await import("../lib/onboarding");
    const next = await transitionOnboarding(OPEN, ["awaiting_customer"], "submitted", seen, { customer_answers: { items: [] } });
    assert.equal(next.version, seen + 1);
    const row = (await sql(`select operator_facts, status from public.brand_onboarding where brand_slug = $1`, [OPEN]))[0];
    assert.deepEqual(row, { operator_facts: { phone: ["02-123-4567"] }, status: "submitted" });
  });

  test("숨김·해제와 메모, 잘못된 key", async () => {
    assert.equal((await dismiss(adminCookie, { finding_key: "not-a-key" })).status, 400);
    assert.equal((await dismiss(adminCookie, { finding_key: KEY_PHONE_WRONG, note: "가".repeat(501) })).status, 400);
    const first = await dismiss(adminCookie, { finding_key: KEY_PHONE_WRONG, note: "고객이 번호를 바꿈" });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const again = await dismiss(adminCookie, { finding_key: KEY_PHONE_WRONG, note: "메모 고침" });
    assert.equal(again.status, 200);
    const rows = await sql(`select finding_key, note, dismissed_by from public.ai_fact_dismissals where brand_slug = $1`, [SLUG]);
    assert.deepEqual(rows, [{ finding_key: KEY_PHONE_WRONG, note: "메모 고침", dismissed_by: adminId }]);
    const { loadFactWatch } = await import("../lib/clinic/fact-watch");
    const data = await loadFactWatch(SLUG);
    assert.ok(data.availability === "ready" && data.check);
    if (data.availability !== "ready" || !data.check) return;
    assert.equal(summarizeFactWatch(data.check, data.dismissals).wrongCount, 2);
    assert.equal((await restore(adminCookie, "bad")).status, 400);
    const restored = await restore(adminCookie, KEY_PHONE_WRONG);
    assert.equal(restored.status, 200);
    const after = await loadFactWatch(SLUG);
    assert.ok(after.availability === "ready" && after.check);
    if (after.availability !== "ready" || !after.check) return;
    assert.equal(summarizeFactWatch(after.check, after.dismissals).wrongCount, 3);
  });

  test("숨김은 다른 병원에 번지지 않는다", async () => {
    await dismiss(adminCookie, { finding_key: KEY_PHONE_WRONG }, OTHER);
    const { loadFactWatch } = await import("../lib/clinic/fact-watch");
    const data = await loadFactWatch(SLUG);
    assert.ok(data.availability === "ready");
    if (data.availability !== "ready") return;
    assert.equal(data.dismissals.length, 0);
  });
});
