import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buttonsFor,
  HUMAN_ACTIONS,
  humanActionFor,
  NEXT_ACTION_LABELS,
  OpsRequestSchema,
  summarizeBoard,
  tickIsStale,
  type OpsBoardRow,
  type OpsRowOps,
} from "../lib/ops/contracts";

type RowOverrides = Omit<Partial<OpsBoardRow>, "ops"> & { ops?: Partial<OpsRowOps> | null };

function row(overrides: RowOverrides): OpsBoardRow {
  const base: OpsBoardRow = {
    slug: "acme",
    name: "Acme",
    status: "live",
    statusLabel: "운영 중",
    statusSince: null,
    publishedRunId: "run-1",
    ops: {
      cycle_enabled: true,
      audit_interval_days: 30,
      max_calls: 200,
      max_cost_usd: 30,
      next_audit_at: null,
      last_published_run_id: "run-1",
      last_published_at: null,
      last_audit_cost_usd: null,
      report_due_run_id: null,
      blocked_reason: null,
      consecutive_failures: 0,
      next_action: "wait_cycle",
      next_action_note: null,
      next_action_at: null,
      last_tick_at: null,
    },
    pendingRequest: null,
    events: [],
  };
  const { ops, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    ops: ops === null ? null : { ...base.ops!, ...(ops ?? {}) },
  };
}

test("사람 동작 코드는 모두 라벨이 있다 (ops/tick.py HUMAN_ACTIONS 와 동기)", () => {
  for (const code of HUMAN_ACTIONS) {
    assert.ok(NEXT_ACTION_LABELS[code], `${code} 라벨 없음`);
  }
  assert.deepEqual(
    [...HUMAN_ACTIONS].sort(),
    ["blocked", "confirm_design", "engine_credit_low", "held", "remind_customer", "research_failed"],
  );
});

test("humanActionFor — 자동 상태는 null, 사람 상태는 링크 포함", () => {
  assert.equal(humanActionFor(row({})), null);
  const confirm = humanActionFor(row({ status: "submitted", ops: { next_action: "confirm_design" } }));
  assert.equal(confirm?.href, "/acme/onboarding/confirm");
  const held = humanActionFor(row({ status: "held", ops: { next_action: "held", next_action_note: "실패율" } }));
  assert.equal(held?.href, "/acme");
  assert.equal(held?.note, "실패율");
});

test("buttonsFor — live 브랜드: 지금 측정 + 정기 멈춤, 발행 없으면 발행만 버튼 추가", () => {
  const kinds = buttonsFor(row({})).map((b) => b.kind);
  assert.deepEqual(kinds, ["run_audit", "pause_cycle"]);

  const unpublished = buttonsFor(row({ status: "audit_ready", publishedRunId: null })).map((b) => b.kind);
  assert.deepEqual(unpublished, ["postprocess_publish", "run_audit"]);

  const paused = buttonsFor(row({ ops: { cycle_enabled: false } })).map((b) => b.kind);
  assert.deepEqual(paused, ["run_audit", "resume_cycle"]);
});

test("buttonsFor — 막힘이면 해제 버튼만, 유료 실행 버튼은 숨김", () => {
  const kinds = buttonsFor(row({ ops: { blocked_reason: "geo: 예산 초과", next_action: "blocked" } })).map(
    (b) => b.kind,
  );
  assert.deepEqual(kinds, ["unblock", "pause_cycle"]);
  const unblock = buttonsFor(row({ ops: { blocked_reason: "x", next_action: "blocked" } }))[0];
  assert.ok(unblock.confirm?.includes("x"));
});

test("buttonsFor — 공개 보류면 공개·폐기 버튼, 측정 버튼은 없다", () => {
  const buttons = buttonsFor(row({ status: "held", ops: { next_action: "held", next_action_note: "실패율" } }));
  assert.deepEqual(
    buttons.map((b) => [b.kind, b.payload?.action]),
    [
      ["release_hold", "publish"],
      ["release_hold", "discard"],
    ],
  );
  assert.ok(buttons[0].confirm?.includes("실패율"));
  // 온보딩 행이 없는 병원은 상태가 live 로 보여도 측정 버튼을 내지 않는다.
  const legacy = buttonsFor(row({ status: "live", ops: { next_action: "held" } })).map((b) => b.kind);
  assert.ok(!legacy.includes("run_audit"));
});

test("report_send 는 더 이상 사람 할 일이 아니고 report_sent 요청은 받아 준다", () => {
  assert.ok(!HUMAN_ACTIONS.has("report_send"));
  assert.equal(NEXT_ACTION_LABELS.report_send, undefined);
  assert.equal(humanActionFor(row({ ops: { next_action: "report_send" } })), null);
  assert.ok(OpsRequestSchema.safeParse({ brand: "acme", kind: "report_sent" }).success);
  assert.ok(OpsRequestSchema.safeParse({ brand: "acme", kind: "release_hold", payload: { action: "discard" } }).success);
});

test("buttonsFor — 사람 체크 버튼(리마인드)은 next_action 에 따라", () => {
  assert.equal(
    buttonsFor(row({ status: "awaiting_customer", ops: { next_action: "remind_customer" } }))[0].kind,
    "reminder_sent",
  );
  // 온보딩 대기 단계에는 유료 버튼이 없다
  const kinds = buttonsFor(row({ status: "awaiting_customer", ops: { next_action: "wait_customer" } }));
  assert.deepEqual(kinds, []);
});

test("buttonsFor — 요청이 큐에 있으면 버튼을 다시 보여주지 않는다", () => {
  assert.deepEqual(buttonsFor(row({ pendingRequest: "run_audit" })), []);
});

test("유료 실행 버튼은 상한을 확인 문구에 넣는다", () => {
  const run = buttonsFor(row({ ops: { max_calls: 120, max_cost_usd: 12 } })).find((b) => b.kind === "run_audit");
  assert.ok(run?.confirm?.includes("120콜"));
  assert.ok(run?.confirm?.includes("$12"));
});

test("summarizeBoard / tickIsStale", () => {
  const rows = [
    row({}),
    row({ slug: "b", ops: { next_action: "confirm_design" } }),
    row({ slug: "c", ops: { blocked_reason: "x", next_action: "blocked" } }),
  ];
  assert.deepEqual(summarizeBoard(rows), { human: 2, blocked: 1, auto: 1 });
  const now = Date.parse("2026-09-02T10:00:00Z");
  assert.equal(tickIsStale(null, now), true);
  assert.equal(tickIsStale("2026-09-02T09:30:00Z", now), false);
  assert.equal(tickIsStale("2026-09-02T07:00:00Z", now), true);
});

test("OpsRequestSchema — kind 화이트리스트, 잉여 필드 거부", () => {
  assert.ok(OpsRequestSchema.safeParse({ brand: "acme", kind: "run_audit" }).success);
  assert.equal(OpsRequestSchema.safeParse({ brand: "acme", kind: "drop_table" }).success, false);
  assert.equal(OpsRequestSchema.safeParse({ brand: "acme", kind: "unblock", extra: 1 }).success, false);
  const parsed = OpsRequestSchema.parse({ brand: "acme", kind: "set_limits", payload: { max_calls: 50 } });
  assert.deepEqual(parsed.payload, { max_calls: 50 });
});
