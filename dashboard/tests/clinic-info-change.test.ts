import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { loadClinicBoard } from "../lib/clinic/admin";
import { handleClinicInfoChangeResolve } from "../lib/clinic/admin-handlers";
import {
  INFO_CHANGE_MAX_OPEN,
  INFO_CHANGE_NOTE_MAX,
  handleInfoChangeRequest,
  loadOpenInfoChangeRequests,
} from "../lib/clinic/info-change";
import { clinicInfoRows, inquiryUploadNotice, inquiryUploadOpen, onboardingPageMode } from "../lib/clinic/info-summary";
import { handleInquiryUpload } from "../lib/clinic/inquiry-upload";
import { INQUIRY_CONSENT_VERSION } from "../lib/clinic/inquiry-mask";
import type { OnboardingView } from "../lib/onboarding/contracts";
import { createFakeSupabase } from "./fixtures/fake-supabase";
import { createMigratedDb } from "./fixtures/pglite-db";

const BRAND = "c_11111111";
const post = (body: unknown) =>
  new Request("http://localhost/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const OWNER = "00000000-0000-4000-8000-000000000001";

function view(over: Partial<OnboardingView> = {}): OnboardingView {
  return {
    brand_slug: BRAND,
    display_name: "튼튼내과의원",
    status: "generating",
    business_type: "hyperlocal",
    research: {
      business_type: "hyperlocal",
      business_type_reason: "",
      items: [
        { key: "region", label: "지역", status: "confirmed", value: ["서울 강남구"], sources: [], note: "" },
        { key: "specialty", label: "진료과목", status: "confirmed", value: ["내과"], sources: [], note: "" },
        { key: "hours", label: "진료시간", status: "not_found", value: [], sources: [], note: "" },
      ],
      differentiator_candidates: [],
      notes: "내부 메모",
      competitors: [{ name: "경쟁내과", url: "" }],
    },
    research_started_at: null,
    research_error: "내부 오류 문구",
    customer_answers: {
      items: [
        { key: "url", resolution: "answered", value: ["https://clinic.example/"], note: "" },
        { key: "region", resolution: "corrected", value: ["서울 서초구"], note: "" },
        { key: "aliases", resolution: "answered", value: ["튼튼내과"], note: "" },
      ],
      strengths_text: "주말 진료",
      competition_text: "경쟁내과",
      differentiators_confirmed: ["여의사 진료"],
    },
    submitted_at: "2026-11-05T00:00:00.000Z",
    measurement_design: null,
    confirmed_at: null,
    prompts_review_started_at: null,
    prompts_approval_mode: null,
    prompts_approved_at: null,
    prompts_locked_at: null,
    version: 3,
    updated_at: null,
    ...over,
  };
}

test("page mode: the customer past submission gets the summary, never a redirect", () => {
  for (const status of ["operator_confirming", "generating", "prompts_review", "audit_ready", "auditing", "gate", "held", "live"] as const) {
    assert.equal(onboardingPageMode(status, false), "summary", status);
    assert.equal(onboardingPageMode(status, true), "progress", status);
  }
  for (const status of ["awaiting_customer", "submitted"] as const) {
    assert.equal(onboardingPageMode(status, false), "form", status);
    assert.equal(onboardingPageMode(status, true), "form", status);
  }
  for (const status of ["created", "researching", "research_failed"] as const) {
    assert.equal(onboardingPageMode(status, false), "progress", status);
  }
});

test("summary shows confirmed values with customer corrections, and no internal fields", () => {
  const rows = clinicInfoRows(view());
  const byLabel = new Map(rows.map((row) => [row.label, row.values]));
  assert.deepEqual(byLabel.get("병원 이름"), ["튼튼내과의원"]);
  assert.deepEqual(byLabel.get("병원 지역 (시·구·동)"), ["서울 서초구"], "고객 정정이 조사값을 이긴다");
  assert.deepEqual(byLabel.get("진료과목"), ["내과"]);
  assert.deepEqual(byLabel.get("홈페이지 또는 블로그 주소"), ["https://clinic.example/"]);
  assert.deepEqual(byLabel.get("고객이 찾는 이유"), ["주말 진료"]);
  assert.deepEqual(byLabel.get("의식하는 경쟁 병원"), ["경쟁내과"]);
  assert.deepEqual(byLabel.get("강점"), ["여의사 진료"]);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes("내부"), "조사 메모·오류는 고객에게 보이지 않는다");
  assert.ok(!text.includes("진료시간"), "못 찾은 항목은 빈 값으로 내보이지 않는다");
});

test("summary survives empty research", () => {
  const rows = clinicInfoRows(view({ research: null, customer_answers: null }));
  assert.deepEqual(rows, [{ label: "병원 이름", values: ["튼튼내과의원"] }]);
});

test("inquiry upload stays open until the questions are locked and says what it will do", () => {
  assert.equal(inquiryUploadOpen(view({ status: "generating" })), true);
  assert.equal(inquiryUploadOpen(view({ status: "prompts_review" })), true);
  assert.equal(inquiryUploadOpen(view({ status: "prompts_review", prompts_locked_at: "2026-11-05T00:00:00Z" })), false);
  assert.equal(inquiryUploadOpen(view({ status: "live" })), false);
  assert.equal(inquiryUploadNotice(view({ status: "generating" })), null);
  assert.match(inquiryUploadNotice(view({ status: "prompts_review" }))!, /반영되지 않습니다/);
});

test("change request: stores the note and the customer as requester", async () => {
  const fake = createFakeSupabase({ ops_requests: [] });
  const res = await handleInfoChangeRequest(post({ note: "  전화번호가 바뀌었습니다  " }), BRAND, { db: fake.client, session: { sub: OWNER } });
  assert.equal(res.status, 200);
  const [row] = fake.tables.ops_requests;
  assert.equal(row.kind, "info_change_request");
  assert.equal(row.status, "pending");
  assert.equal(row.note, "전화번호가 바뀌었습니다");
  assert.equal(row.requested_by, OWNER);
  assert.equal(row.brand_slug, BRAND);
});

test("change request: refuses empty, oversized and malformed notes in Korean", async () => {
  const fake = createFakeSupabase({ ops_requests: [] });
  const deps = { db: fake.client, session: { sub: OWNER } };
  for (const body of [{ note: "   " }, { note: "가".repeat(INFO_CHANGE_NOTE_MAX + 1) }, { note: 1 }, {}, "not json", []]) {
    const res = await handleInfoChangeRequest(post(body), BRAND, deps);
    assert.equal(res.status, 400);
    assert.match(String(((await res.json()) as { error: string }).error), /[가-힣]/);
  }
  assert.equal(fake.tables.ops_requests.length, 0);
});

test("change request: open requests are capped", async () => {
  const open = Array.from({ length: INFO_CHANGE_MAX_OPEN }, (_, i) => ({
    id: `r${i}`, brand_slug: BRAND, kind: "info_change_request", status: "pending", note: "x", created_at: "2026-11-05T00:00:00.000Z",
  }));
  const fake = createFakeSupabase({ ops_requests: open });
  const res = await handleInfoChangeRequest(post({ note: "또 있어요" }), BRAND, { db: fake.client, session: { sub: OWNER } });
  assert.equal(res.status, 429);
  assert.equal(fake.tables.ops_requests.length, INFO_CHANGE_MAX_OPEN);
});

test("customer sees only their own open requests", async () => {
  const fake = createFakeSupabase({
    ops_requests: [
      { id: "a", brand_slug: BRAND, kind: "info_change_request", status: "pending", note: "내 요청", created_at: "2026-11-05T00:00:00.000Z" },
      { id: "b", brand_slug: "c_22222222", kind: "info_change_request", status: "pending", note: "남의 요청", created_at: "2026-11-05T00:00:00.000Z" },
      { id: "c", brand_slug: BRAND, kind: "info_change_request", status: "done", note: "끝난 요청", created_at: "2026-11-05T00:00:00.000Z" },
      { id: "d", brand_slug: BRAND, kind: "run_audit", status: "pending", note: "다른 종류", created_at: "2026-11-05T00:00:00.000Z" },
    ],
  });
  const rows = await loadOpenInfoChangeRequests(BRAND, fake.client);
  assert.deepEqual(rows.map((row) => row.note), ["내 요청"]);
});

test("board lists change requests without hiding the other pending kind", async () => {
  const fake = createFakeSupabase({
    brand_onboarding: [{ brand_slug: BRAND, display_name: "튼튼내과의원", status: "live" }],
    brands: [{ slug: BRAND, name: "튼튼내과의원", status: "active" }],
    brand_ops: [{ brand_slug: BRAND }],
    ops_requests: [
      { id: "a", brand_slug: BRAND, kind: "info_change_request", status: "pending", note: "전화번호 변경", created_at: "2026-11-05T00:00:00.000Z" },
      { id: "b", brand_slug: BRAND, kind: "release_hold", status: "pending", note: null, created_at: "2026-11-05T01:00:00.000Z" },
    ],
  });
  const board = await loadClinicBoard({ db: fake.client, now: () => new Date("2026-11-05T03:00:00.000Z") });
  const row = board.rows[0];
  assert.equal(row.pendingRequest, "release_hold");
  assert.deepEqual(row.infoChangeRequests, [{ id: "a", note: "전화번호 변경", createdAt: "2026-11-05T00:00:00.000Z" }]);
});

test("operator closes a change request; other clinics' and other kinds stay shut", async () => {
  const rows = [
    { id: "00000000-0000-4000-8000-00000000000a", brand_slug: BRAND, kind: "info_change_request", status: "pending", note: "x" },
    { id: "00000000-0000-4000-8000-00000000000b", brand_slug: "c_22222222", kind: "info_change_request", status: "pending", note: "y" },
    { id: "00000000-0000-4000-8000-00000000000c", brand_slug: BRAND, kind: "run_audit", status: "pending", note: "z" },
  ];
  const fake = createFakeSupabase({ ops_requests: rows, brand_onboarding: [{ brand_slug: BRAND, status: "live" }] });
  const admin = { sub: OWNER, email: "a@b.c", brand: null, admin: true, brands: [] } as never;
  const deps = { db: fake.client, getSession: async () => admin };
  assert.equal((await handleClinicInfoChangeResolve(post({ id: rows[1].id }), BRAND, deps)).status, 404);
  assert.equal((await handleClinicInfoChangeResolve(post({ id: rows[2].id }), BRAND, deps)).status, 404);
  assert.equal((await handleClinicInfoChangeResolve(post({ id: "nope" }), BRAND, deps)).status, 400);
  const ok = await handleClinicInfoChangeResolve(post({ id: rows[0].id }), BRAND, deps);
  assert.equal(ok.status, 200);
  assert.deepEqual(fake.tables.ops_requests.map((row) => row.status), ["done", "pending", "pending"]);
  const customer = { sub: OWNER, email: "a@b.c", brand: BRAND, admin: false, brands: [] } as never;
  const denied = await handleClinicInfoChangeResolve(post({ id: rows[1].id }), BRAND, { db: fake.client, getSession: async () => customer });
  assert.equal(denied.status, 403);
});

test("inquiry upload route refuses once the questions are locked", async () => {
  const good = { masked: ["주차 되나요"], consent: true, consentVersion: INQUIRY_CONSENT_VERSION };
  const seed = (locked: string | null) =>
    createFakeSupabase({
      brand_ops: [{ brand_slug: BRAND, inquiry_enabled: true }],
      brand_onboarding: [{ brand_slug: BRAND, status: "prompts_review", prompts_locked_at: locked }],
    });
  const open = seed(null);
  assert.equal((await handleInquiryUpload(post(good), BRAND, { db: open.client, session: { sub: OWNER } })).status, 202);
  const shut = seed("2026-11-05T00:00:00.000Z");
  const res = await handleInquiryUpload(post(good), BRAND, { db: shut.client, session: { sub: OWNER } });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, "questions_locked");
  assert.equal((shut.tables.inquiry_uploads ?? []).length, 0);
});

let db: PGlite;
before(async () => {
  db = await createMigratedDb();
});
after(async () => {
  await db.close();
});

test("real SQL accepts the new request kind", async () => {
  await db.query(`insert into public.ops_requests (brand_slug, kind, note) values ($1, 'info_change_request', '메모')`, [BRAND]);
  await assert.rejects(db.query(`insert into public.ops_requests (brand_slug, kind) values ($1, 'nonsense')`, [BRAND]));
});
