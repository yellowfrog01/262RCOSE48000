# 병원 AI 노출 자동화 상품 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 병원이 가입해 정보를 넣고 질문을 확인하면 진단, 콘텐츠 8개, 홈페이지 수정 목록이 자동으로 제공되는 월 20만 원 상품을 기존 첫답 코드의 사본으로 만든다.

**Architecture:** Vercel 대시보드와 맥미니 일꾼이 새 Supabase 의 상태와 대기열만 읽고 쓴다. 측정 파이프라인은 사본을 설정으로 조정하고, 병원 상품 전용 코드는 `ops/`의 새 모듈과 `dashboard/lib/clinic/`에 모은다. 측정 결과와 콘텐츠는 자동 점검을 통과해야 고객에게 보인다.

**Tech Stack:** Python 3 (`unittest`, `anthropic`), Next.js 14, TypeScript (`tsx --test`), Supabase, launchd, SMTP.

**Spec:** `docs/superpowers/specs/2026-11-05-clinic-auto-product-design.md`

## Global Constraints

- 착수 전 코드 귀속(H-118) 확인과 동료 합의가 끝나야 한다. Task 1 이전에 코드를 복사하지 않는다.
- 작업 위치는 새 레포 `~/apps/clinic-auto`. 이 문서의 경로는 Task 1 이후 전부 새 레포 기준이다.
- 기존 Supabase 프로젝트 `old-project-ref`, 기존 Vercel 프로젝트, 기존 launchd 라벨 `com.cheotdap.*` 를 사용하지 않는다.
- Claude 는 API 키와 SDK 로 직접 호출한다. `claude` CLI 와 구독 로그인을 쓰지 않는다.
- 측정: OpenAI, Gemini, AI Overview(`searchapi`), 질문 30개, 회당 2회, 15일 간격. 측정 1회 $8, 병원당 월 $20 상한.
- 콘텐츠: 월 8개, 부족 5 + 강점 3, 병원명 포함, 다른 병원과 비교 금지, 이미지는 프롬프트만.
- 공개 정지 조건: 엔진별 실패율 20% 이상, 오차 범위를 넘는 수치 급변, 병원 인식 오류, 콘텐츠 8개 미달, 비용 초과, 같은 단계 연속 3회 실패.
- 원본 문의 파일은 서버와 맥미니로 보내지 않는다. 최근 약 2,000건만 전송하고 요약 후 받은 글을 지운다.
- 질문은 원장 확인 뒤 고정한다. 초대 코드, 이메일 확인, 암묵 승인, 분기 교체를 만들지 않는다.
- 마이그레이션은 사용자가 SQL Editor 로 적용한다. 임의 `down` 금지.
- `git add -A` 금지. 경로를 명시해 add. `.env*`, `inputs/`, 고객 문의 원문을 커밋하지 않는다.
- 유료 실호출은 Task 19 에서 사용자 승인 후 `--budget-usd`, `--max-calls` 를 지정해서만 한다. 그 전 시험은 전부 목(mock)과 합성 자료로 한다.

## Review Focus

1. 원장이 확인 버튼을 여러 번 누르거나 두 탭에서 동시에 누름: 측정은 한 번만 시작되어야 한다. (Task 7)
2. 맥미니가 측정 중 재시작됨: 요청이 영구 대기하지 않고 재개되며, 성공한 호출을 다시 과금하지 않아야 한다. (Task 4)
3. 깨진 문의 파일(암호화 xlsx, 병합 헤더, 빈 파일, EUC-KR CSV): 이유를 안내하고 파일 없이 진행할 수 있어야 한다. (Task 13)
4. 홈페이지 접속 불가, 자바스크립트 전용 사이트: 0점이 아니라 "확인 못 함"으로 표시되어야 한다. (Task 8)
5. 확인 체크 뒤 글이 재생성되거나 수정됨: 이전 체크는 무효가 되어야 한다. (Task 16)

---

## 마일스톤

| 묶음 | Task | 끝나면 되는 것 |
|---|---|---|
| A 기반 | 1~4 | 분리된 새 환경, 가입·로그인, 상시 일꾼 |
| B 입력~질문 | 5~7 | 가입부터 질문 확인까지 사람 없이 진행 |
| C 측정~공개 | 8~9 | 사이트 진단, 측정, 게이트, 공개까지 자동 |
| D 콘텐츠 | 10~12 | 진단 기반 글 8개 자동 생성과 의료 점검 |
| E 문의 데이터 | 13 | 동의 병원의 문의 요약을 질문 생성에 반영 |
| F 화면 | 14~18 | 고객 메뉴 5개, 전문가 화면, 관리자 화면 |
| G 검증 | 19 | 합성 전체 시험, 시범 병원 1곳 실호출 |

---

### Task 1: 새 레포 부트스트랩

**Files:**
- Create: `~/apps/clinic-auto/` (아래 대상 복사), `CLAUDE.md`, `ops/launchd/com.clinicauto.*.plist`, `tests/test_repo_isolation.py`
- Modify: `ops/launchd/install.sh`, `pipeline/config.sample.py`

**Interfaces:**
- Produces: 환경변수 `CLINIC_DATA_DIR`(병원 작업 폴더 루트, 기본 `<repo>/brands`), `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `SEARCHAPI_API_KEY`

- [ ] **Step 1: 착수 조건 확인**

사용자에게 H-118 결과와 동료 합의 여부를 묻는다. 둘 중 하나라도 끝나지 않았으면 여기서 멈춘다.

- [ ] **Step 2: 코드 복사**

`pipeline/`, `audit_pipeline/`, `ops/`, `tech_audit/`, `blog_audit/`, `common/`, `intake/__init__.py`, `intake/research.py`, `dashboard/`, `scripts/verify_repo.py`, 관련 `tests/` 를 복사한다. `brands/`, `outreach/`, `agents/`, `apps/`, `research/`, `src/research/`, `node_modules`, `.next`, `.env*`, `pipeline/config.py`, `ops/logs/`, `.claude/worktrees/` 는 제외한다. 새 레포를 `git init` 한다.

- [ ] **Step 3: 분리 시험 작성**

```python
def test_no_old_project_identifiers(self):
    hits = grep_repo(["old-project-ref", "com.cheotdap", "dashboard.cheotdap.com"])
    self.assertEqual(hits, [])

def test_excluded_dirs_absent(self):
    for name in ["brands/example_tax", "outreach", "agents", "apps"]:
        self.assertFalse((ROOT / name).exists())
```

- [ ] **Step 4: 시험 실패 확인**

Run: `.venv/bin/python -m unittest tests.test_repo_isolation -v`
Expected: 기존 식별자 때문에 FAIL

- [ ] **Step 5: 식별자 교체**

launchd 라벨을 `com.clinicauto.*`로, 경로를 `CLINIC_DATA_DIR`로 바꾼다. 맥미니 전용 경로를 넣지 않는다. 새 `CLAUDE.md` 에 이 스펙, 비용 규칙, "고객 시스템 알림은 자동 발송, 그 밖의 발송은 금지" 범위를 적는다.

- [ ] **Step 6: 기존 시험 통과 확인**

Run: `.venv/bin/python -m unittest discover -s tests`
Run: `cd dashboard && npm ci && npm run typecheck && npm test`
Expected: 복사하지 않은 폴더에 의존하는 시험을 제거한 뒤 모두 PASS. 제거한 시험 목록을 커밋 메시지에 적는다.

- [ ] **Step 7: Commit**

```bash
git add .
git commit -m "chore: bootstrap clinic-auto from cheotdap copy"
```

(첫 커밋만 전체 add 를 허용한다. 실행 전에 `git status` 로 키와 고객 자료가 없는지 확인한다.)

---

### Task 2: 새 Supabase 스키마

**Files:**
- Create: `dashboard/supabase/migrations/0024_clinic_auto.sql`, `tests/test_clinic_schema.py`

**Interfaces:**
- Produces:
  - `brand_onboarding.status`: `gate`, `held` 추가. 신규 열 `prompts_locked_at timestamptz`
  - `brand_ops`: `audit_interval_days` 기본 15, `max_calls` 기본 180, `max_cost_usd` 기본 8, `engines` 기본 `openai,gemini,searchapi`, 신규 `held_reason text`, `last_site_audit_at timestamptz`, `last_content_batch_at timestamptz`, `last_prompt_reminder_at timestamptz`, `inquiry_enabled boolean default false`
  - `ops_requests.kind`: `start_research`, `send_password_reset`, `process_inquiries`, `release_hold`, `generate_content` 추가
  - 신규 테이블: `password_reset_tokens(id, account_id, token_hash, expires_at, used_at)`, `inquiry_uploads(id, brand_slug, consented_by, consented_at, row_count, masked_rows jsonb, status, error, processed_at)`, `inquiry_summaries(brand_slug primary key, summary jsonb, source_rows, updated_at)`, `content_confirmations(id, content_item_id, account_id, content_hash, confirmed_at)`, `site_fix_status(brand_slug, issue_key, status, updated_at, primary key(brand_slug, issue_key))`, `support_log(id, brand_slug, kind, minutes, note, created_at)`, `worker_heartbeat(worker_id primary key, last_seen_at)`, `spend_ledger(id, brand_slug, stage, cost_usd, created_at)`
  - `content_items`: `content_kind text check (content_kind in ('gap','strength'))`, `rationale text`, `image_prompts jsonb`, `published_url text`, `batch_month text`

- [ ] **Step 1: 시험 작성**

`test_migration_has_required_objects`: 위 테이블·열·상태 문자열이 SQL 파일에 모두 있는지 확인한다.

- [ ] **Step 2: 시험 실패 확인**

Run: `.venv/bin/python -m unittest tests.test_clinic_schema -v`
Expected: 파일 없음으로 FAIL

- [ ] **Step 3: 마이그레이션 작성**

기존 0021, 0022 의 check 제약을 drop 후 확장 값으로 재생성한다. 새 테이블은 기존 테이블과 같은 RLS 방침으로 만든다.

- [ ] **Step 4: 시험 통과 확인**

Run: `.venv/bin/python -m unittest tests.test_clinic_schema -v`
Expected: PASS

- [ ] **Step 5: 새 프로젝트 생성과 적용 요청**

사용자에게 새 Supabase 프로젝트 생성과 0001~0024 순차 적용을 요청한다. 적용 후 `npx tsx scripts/preflight-db.ts` 로 확인한다. 새 Vercel 프로젝트 생성과 환경변수 입력도 요청한다.

- [ ] **Step 6: Commit**

```bash
git add dashboard/supabase/migrations/0024_clinic_auto.sql tests/test_clinic_schema.py
git commit -m "feat(db): add clinic auto schema"
```

---

### Task 3: 회원가입과 비밀번호 재설정

**Files:**
- Create: `dashboard/lib/clinic/signup.ts`, `dashboard/lib/clinic/password-reset.ts`, `dashboard/app/api/auth/signup/route.ts`, `dashboard/app/api/auth/password-reset/route.ts`, `dashboard/app/signup/page.tsx`, `dashboard/app/reset-password/page.tsx`, `dashboard/tests/clinic-signup.test.ts`
- Modify: `dashboard/lib/access.ts` (`isPublicPath`), `dashboard/app/login/page.tsx`

**Interfaces:**
- Produces:
  - `clinicSlug(): string` → `c_` + 소문자 hex 8자리
  - `createClinicAccount(input: {email: string; password: string; clinicName: string; websiteUrl: string}): Promise<{accountId: string; brandSlug: string}>`
  - `requestPasswordReset(email: string): Promise<void>`
  - `resetPassword(token: string, newPassword: string): Promise<boolean>`
  - 가입 시 `ops_requests` 에 `start_research`, 재설정 시 `send_password_reset` 요청 추가

- [ ] **Step 1: 시험 작성**

```ts
test("slug matches worker rule", () => assert.match(clinicSlug(), /^c_[0-9a-f]{8}$/));
test("rejects password under 8 chars", ...);       // 400
test("rejects non-http website url", ...);         // 400
test("duplicate email returns 409 without leaking other fields", ...);
test("creates account, brand, onboarding(created), brand_ops, start_research", ...);
test("reset for unknown email looks identical to known email", ...);
test("expired or used token cannot reset", ...);
test("token stored only as hash", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-signup.test.ts`
Expected: 모듈 없음으로 FAIL

- [ ] **Step 3: 구현**

기존 로그인의 bcrypt, `signSession` 을 재사용한다. 가입 성공 시 바로 세션을 발급한다. 초대 코드와 이메일 확인은 만들지 않는다. 같은 IP 시간당 가입 10건을 넘으면 429 를 반환한다. 재설정 토큰은 1시간 유효, 평문은 메일로만 보낸다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-signup.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/lib/clinic/signup.ts dashboard/lib/clinic/password-reset.ts dashboard/app/api/auth dashboard/app/signup dashboard/app/reset-password dashboard/app/login/page.tsx dashboard/lib/access.ts dashboard/tests/clinic-signup.test.ts
git commit -m "feat(auth): add clinic signup and password reset"
```

---

### Task 4: 상시 일꾼, 알림, 예산 상한

**Files:**
- Create: `ops/worker.py`, `ops/notify.py`, `ops/budget_guard.py`, `ops/launchd/com.clinicauto.worker.plist`, `dashboard/app/api/cron/worker-health/route.ts`, `dashboard/vercel.json`, `tests/test_clinic_worker.py`
- Modify: `ops/tick.py`

**Interfaces:**
- Produces:
  - `worker.claim_requests(db, worker_id: str, limit: int = 5) -> list[dict]`: 원자적 선점, 15분 넘게 처리 중이면 재선점
  - `worker.run_loop(db, *, poll_seconds: float = 5.0, stop: Callable[[], bool]) -> None`
  - `worker.beat(db, worker_id: str) -> None`
  - `notify.send_customer_mail(to: str, template: str, ctx: dict) -> bool`, 템플릿: `password_reset`, `info_needed`, `prompts_ready`, `results_ready`, `content_ready`
  - `notify.alert_operator(subject: str, body: str) -> bool`
  - `budget_guard.can_start(db, slug: str, estimate_usd: float, now: datetime) -> tuple[bool, str]`, 상수 `MEASURE_CAP_USD = 8`, `BRAND_MONTH_CAP_USD = 20`, `DAILY_TOTAL_CAP_USD`(환경변수, 기본 100)
  - `budget_guard.record_spend(db, slug: str, stage: str, cost_usd: float) -> None`

- [ ] **Step 1: 시험 작성**

```python
def test_two_workers_cannot_claim_same_request(self): ...
def test_stale_claim_after_restart_is_reclaimed(self): ...
def test_loop_survives_handler_exception(self): ...
def test_brand_dir_created_for_new_signup(self): ...       # World.load 가 건너뛰지 않음
def test_blocks_when_measure_cap_exceeded(self): ...
def test_blocks_when_brand_month_cap_exceeded(self): ...
def test_blocks_when_daily_total_cap_exceeded(self): ...
def test_resume_does_not_recharge_success_call_keys(self): ...
def test_missing_smtp_config_returns_false_and_logs(self): ...
```

- [ ] **Step 2: 시험 실패 확인**

Run: `.venv/bin/python -m unittest tests.test_clinic_worker -v`
Expected: FAIL

- [ ] **Step 3: 구현**

launchd `KeepAlive` 로 `ops/worker.py` 를 상시 실행한다. 5초마다 대기열을 보고 60초마다 heartbeat 와 `tick_brand` 를 돈다. SMTP 설정은 `CLINIC_SMTP_*` 환경변수로 받고 `outreach/` 의존을 제거한다. `World.load` 는 `BRANDS_DIR/<slug>` 를 만든다. 유료 단계 시작 전 `can_start` 를 호출한다.

Vercel cron 은 10분마다 `worker_heartbeat` 를 읽어 2시간 넘게 신호가 없으면 운영자에게 메일을 보낸다. 고객 알림 수단은 첫 버전에서 메일만 쓴다.

- [ ] **Step 4: 시험 통과 확인**

Run: `.venv/bin/python -m unittest tests.test_clinic_worker -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add ops/worker.py ops/notify.py ops/budget_guard.py ops/tick.py ops/launchd/com.clinicauto.worker.plist dashboard/app/api/cron/worker-health/route.ts dashboard/vercel.json tests/test_clinic_worker.py
git commit -m "feat(ops): add always-on worker, notifications, and budget guard"
```

---

### Task 5: 리서치를 API 로 교체

**Files:**
- Modify: `intake/research.py`, `ops/worker.py`
- Test: `tests/test_research_api.py`

**Interfaces:**
- Consumes: `start_research` 요청, `budget_guard.record_spend`
- Produces: `research.call_research_api(client, name: str, url: str, hints: list[str]) -> tuple[dict, float]` (검증된 payload, 비용 USD). 기존 `_validate_payload` 재사용.

- [ ] **Step 1: 시험 작성**

```python
def test_valid_response_moves_to_awaiting_customer(self): ...
def test_retries_twice_then_moves_to_awaiting_customer_with_empty_research(self):
    # research_failed 로 멈추지 않는다. research_note 에 "자동 조사 실패" 기록
def test_unconfirmed_fact_cannot_be_confirmed(self): ...
def test_web_search_error_block_is_not_treated_as_success(self): ...
def test_no_subprocess_or_claude_cli_used(self): ...
```

- [ ] **Step 2: 시험 실패 확인**

Run: `.venv/bin/python -m unittest tests.test_research_api -v`
Expected: FAIL

- [ ] **Step 3: 구현**

`subprocess` 경로를 지우고 Anthropic SDK 의 `web_search_20260209`, `web_fetch_20260209` 를 쓴다. 모델은 `ONBOARD_RESEARCH_MODEL` 환경변수, 기본 `claude-sonnet-5-5`. 호출 전 공식 문서로 SDK 사용법을 확인한다. `pause_turn` 을 처리한다. 프롬프트의 조사 규칙은 그대로 둔다. 경쟁 병원 후보도 결과에 포함한다.

- [ ] **Step 4: 시험 통과 확인**

Run: `.venv/bin/python -m unittest tests.test_research_api -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add intake/research.py ops/worker.py tests/test_research_api.py
git commit -m "feat(research): call Anthropic API directly for clinic research"
```

---

### Task 6: 자동 측정 설계와 질문 30개

**Files:**
- Create: `dashboard/lib/clinic/auto-design.ts`, `pipeline/tools/select_clinic_prompts.py`, `dashboard/tests/clinic-auto-design.test.ts`, `tests/test_select_clinic_prompts.py`
- Modify: `dashboard/lib/onboarding/generate.ts`, `dashboard/scripts/onboard-generate.ts`, `dashboard/app/api/brands/[brand]/onboarding/submit/route.ts`, `ops/tick.py`, `pipeline/promptgen/` 병원 프로필

**Interfaces:**
- Produces:
  - `buildAutoDesign(state: OnboardingView): {ok: true; design: MeasurementDesign} | {ok: false; missing: string[]}`
  - `select_prompts(rows: list[dict], *, mix: dict[str, int] = CLINIC_MIX) -> list[dict]`, `CLINIC_MIX = {"NEUTRAL": 20, "BRAND_ONLY": 4, "COMP_ONLY": 4, "H2H": 2}`
  - `buildBrandConfig` 결과에 `category_repeat_count: {"*": 2}`, `secondary_sample_size: 0`

- [ ] **Step 1: 시험 작성**

```ts
test("missing region is reported, not defaulted", ...);        // ok:false, missing includes "region"
test("missing specialty is reported", ...);
test("competitor list capped to config limit", ...);
test("standalone generic alias removed from brand keywords", ...);
test("submit transitions to generating when valid", ...);
test("submit stays awaiting_customer with missing list when invalid", ...);
```
```python
def test_selects_exact_mix_and_30_rows(self): ...
def test_diversifies_value_axes_and_keeps_order_stable(self): ...
def test_shortage_in_category_backfills_from_neutral_and_reports(self): ...
def test_duplicate_texts_removed(self): ...
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-auto-design.test.ts`
Run: `.venv/bin/python -m unittest tests.test_select_clinic_prompts -v`
Expected: FAIL

- [ ] **Step 3: 구현**

`submit` 이 `buildAutoDesign` 을 호출해 운영자 확정 단계를 건너뛴다. 빠진 항목이 있으면 `info_needed` 메일을 요청한다. `onboard-generate.ts` 는 02 실행 뒤 `select_prompts` 로 30개를 고르고 DB 에 시드한다. 기존 v9 프롬프트 생성기를 쓰고, 내과·가정의학과 등 프로필은 공통 병원 프로필로 시작한다. 진료과목 없는 입력을 임의로 채우지 않는다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-auto-design.test.ts && npm run typecheck`
Run: `.venv/bin/python -m unittest tests.test_select_clinic_prompts -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/lib/clinic/auto-design.ts dashboard/lib/onboarding/generate.ts dashboard/scripts/onboard-generate.ts "dashboard/app/api/brands/[brand]/onboarding/submit/route.ts" ops/tick.py pipeline/tools/select_clinic_prompts.py pipeline/promptgen dashboard/tests/clinic-auto-design.test.ts tests/test_select_clinic_prompts.py
git commit -m "feat(onboarding): auto-confirm design and select 30 prompts"
```

---

### Task 7: 질문 확인 버튼

**Files:**
- Modify: `dashboard/app/api/brands/[brand]/onboarding/prompts-approve/route.ts`, `dashboard/components/onboarding/PromptApprovalBanner.tsx`, `dashboard/lib/onboarding/index.ts`, `ops/tick.py`
- Test: `dashboard/tests/clinic-prompt-approval.test.ts`, `tests/test_clinic_tick.py`

**Interfaces:**
- Produces: `prompts_review` 는 명시 승인으로만 `audit_ready` 로 간다. 승인 시 `prompts_locked_at` 을 저장하고 이후 고객 질문 수정 API 는 409 를 반환한다.

- [ ] **Step 1: 시험 작성**

```python
def test_no_implicit_approval_after_48_hours(self):
    tick(status="prompts_review", started_hours_ago=200)
    self.assertEqual(status(), "prompts_review")

def test_reminder_day_2_and_5_once_each_and_operator_alert_day_7(self): ...
```
```ts
test("double approve starts one audit", ...);        // 두 번째는 200 + 상태 변화 없음
test("parallel approve transitions once", ...);
test("prompt edit after approval returns 409", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-prompt-approval.test.ts`
Run: `.venv/bin/python -m unittest tests.test_clinic_tick -v`
Expected: FAIL

- [ ] **Step 3: 구현**

`tick.py` 의 48시간 분기와 `promptReviewDeadline` 표시를 제거한다. 전이는 기존 `transitionOnboarding` 의 조건부 업데이트를 쓴다. 안내 문구에서 "48시간 뒤 자동 승인"을 지운다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-prompt-approval.test.ts && npm run typecheck`
Run: `.venv/bin/python -m unittest tests.test_clinic_tick -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add "dashboard/app/api/brands/[brand]/onboarding/prompts-approve/route.ts" dashboard/components/onboarding/PromptApprovalBanner.tsx dashboard/lib/onboarding/index.ts ops/tick.py dashboard/tests/clinic-prompt-approval.test.ts tests/test_clinic_tick.py
git commit -m "feat(onboarding): require explicit prompt approval"
```

---

### Task 8: 사이트 진단을 측정 주기에 연결

**Files:**
- Create: `ops/site_cycle.py`
- Modify: `ops/tick.py`
- Test: `tests/test_site_cycle.py`

**Interfaces:**
- Produces: `site_cycle.run_site_audit(view) -> SiteAuditOutcome(kind: "tech"|"blog"|"none", ok: bool, reason: str)`. `blog.naver.com` 주소는 `blog_audit`, 그 밖은 `tech_audit`. 결과는 `scripts/site-audit-sync.ts` 로 동기화.

- [ ] **Step 1: 시험 작성**

```python
def test_naver_blog_routes_to_blog_audit(self): ...
def test_homepage_routes_to_tech_audit(self): ...
def test_runs_before_first_measure_then_monthly_only(self): ...
def test_unreachable_site_is_unknown_not_zero_and_measure_continues(self): ...
def test_js_only_site_marked_needs_check(self): ...
```

- [ ] **Step 2: 시험 실패 확인**

Run: `.venv/bin/python -m unittest tests.test_site_cycle -v`
Expected: FAIL

- [ ] **Step 3: 구현**

`execute_cycle` 시작 전에 `last_site_audit_at` 이 없거나 다른 달이면 실행한다. LLM 판정이 필요 없는 `tech_audit.judge` 경로를 쓰고, `blog_audit` 판정도 `claude` CLI 를 쓰지 않는 경로로 고정한다. 실패해도 측정은 계속하고 고객 화면에는 "확인 못 함"을 표시한다.

- [ ] **Step 4: 시험 통과 확인**

Run: `.venv/bin/python -m unittest tests.test_site_cycle -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add ops/site_cycle.py ops/tick.py tests/test_site_cycle.py
git commit -m "feat(ops): run site audit in the measurement cycle"
```

---

### Task 9: 공개 게이트

**Files:**
- Create: `ops/gate.py`
- Modify: `ops/tick.py`, `dashboard/lib/onboarding/contracts.ts`
- Test: `tests/test_gate.py`

**Interfaces:**
- Consumes: `notify.alert_operator`, `notify.send_customer_mail`, `release_hold` 요청
- Produces:
  - `GateResult(ok: bool, reasons: list[str])`
  - `evaluate_measurement_gate(run_dir: str, previous: dict | None, brand_cfg: dict) -> GateResult`

- [ ] **Step 1: 시험 작성**

```python
def test_engine_failure_rate_20_percent_holds(self): ...
def test_failure_rate_19_percent_passes(self): ...
def test_ai_overview_absent_counts_separately_from_failure(self): ...
def test_change_outside_error_range_holds(self): ...
def test_change_inside_error_range_passes(self): ...
def test_first_run_has_no_change_check(self): ...
def test_brand_mentions_without_expected_region_hold(self):
    # 언급 응답 10건 이상에서 절반 이상이 설정 지역과 무관하면 병원 인식 오류로 판단
def test_run_cost_over_cap_holds(self): ...
def test_held_run_is_not_published_and_operator_alerted(self): ...
def test_passing_run_is_published_then_customer_notified(self): ...
def test_release_hold_publishes_exactly_once(self): ...
```

- [ ] **Step 2: 시험 실패 확인**

Run: `.venv/bin/python -m unittest tests.test_gate -v`
Expected: FAIL

- [ ] **Step 3: 구현**

`execute_cycle` 의 `_run_geo` 성공 뒤, `publish_run` 전에 게이트를 넣는다. 통과하면 발행 후 `live` 로 간다. 걸리면 상태를 `held`, `held_reason` 을 저장하고 발행하지 않는다. 오차 범위는 윌슨 구간의 겹침으로 판단한다. `report_send` 사람 단계를 제거하고 `results_ready` 메일로 바꾼다. 연속 3회 실패 시 기존 `blocked_reason` 흐름을 쓰되 운영자에게 즉시 알린다.

- [ ] **Step 4: 시험 통과 확인**

Run: `.venv/bin/python -m unittest tests.test_gate tests.test_clinic_tick -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add ops/gate.py ops/tick.py dashboard/lib/onboarding/contracts.ts tests/test_gate.py
git commit -m "feat(ops): gate measurement results before publishing"
```

---

### Task 10: 월간 주제 선정

**Files:**
- Create: `dashboard/lib/clinic/content-slate.ts`, `dashboard/tests/clinic-content-slate.test.ts`
- Modify: `dashboard/lib/content/topic-opportunities.ts`

**Interfaces:**
- Consumes: `TopicRecommendation`, `AxisScoreboard`, 기존 content_items
- Produces:
  - `SlateItem = {recommendation: TopicRecommendation; kind: "gap" | "strength"; rationale: string}`
  - `selectMonthlySlate(input: {recommendations: TopicRecommendation[]; scoreboard: AxisScoreboard; existing: ContentItem[]; factbookReady: boolean; gapCount?: number; strengthCount?: number}): SlateItem[]`, 기본 5 + 3
  - `buildTopicRecommendations` 옵션 `allowComparisonTitles: boolean`

- [ ] **Step 1: 시험 작성**

```ts
test("returns 5 gap and 3 strength by default", ...);
test("strength needs a non-weak axis and confirmed evidence", ...);
test("missing evidence replaces strength with gap", ...);
test("never returns title containing ' vs '", ...);
test("excludes topics already issued", ...);
test("every item has one-line rationale with a measured number", ...);
test("single-question win alone does not qualify as strength", ...);
test("returns fewer than 8 rather than duplicating", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-content-slate.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현**

부족 후보: 추천의 `gap` 점수가 높은 경쟁 회수·공식 근거 경로, 정보 부족 답변, 경쟁 사이트만 인용된 주제. 강점 후보: `weak=false` 이면서 관측 수가 `AXIS_MIN_OBSERVATIONS`(12) 이상인 축과 `evidenceReadiness` 가 있는 추천. 질문이 소진되면 같은 질문의 하위 주제(대상자, 시기, 준비 사항)로 넓혀 `maxResults` 를 채운다. `titleFromQuestion` 의 비교 접두사는 옵션으로 끈다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-content-slate.test.ts tests/content-opportunities.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/lib/clinic/content-slate.ts dashboard/lib/content/topic-opportunities.ts dashboard/tests/clinic-content-slate.test.ts
git commit -m "feat(content): select monthly gap and strength topics"
```

---

### Task 11: 의료 점검기

**Files:**
- Create: `dashboard/lib/clinic/medical-rules.ts`, `dashboard/lib/clinic/medical-check.ts`, `dashboard/tests/fixtures/medical/`, `dashboard/tests/clinic-medical-check.test.ts`, `docs/medical_rules_source.md`
- Modify: `dashboard/lib/content/qa.ts`

**Interfaces:**
- Produces:
  - `MedicalFinding = {clause: string; severity: "block" | "review"; sentence: string; reason: string; source: "rule" | "llm"}`
  - `checkMedicalRules(text: string): MedicalFinding[]`
  - `judgeMedicalRisk(text: string, client: Anthropic): Promise<MedicalFinding[]>`, 모델은 `MEDICAL_JUDGE_MODEL`, 기본 `claude-haiku-5-5`
  - `runFullContentQa` 결과의 `hard_failures` 에 의료 위반 포함
  - `isBlockedTopic(title: string): boolean`: 후기, 비교, 할인, 효과 보장, 치료 전후

- [ ] **Step 1: 법 조문 원문 확보**

공식 법령 정보에서 의료법 56조 2항 현행 조문을 확인해 `docs/medical_rules_source.md` 에 호 번호, 요지, 확인일을 적는다. 기억으로 적지 않는다. 변호사 검토 전 초안임을 표시한다.

- [ ] **Step 2: 호별 예문 작성**

`fixtures/medical/<호>.json` 에 호마다 위반 예문과 통과 예문을 넣는다.

- [ ] **Step 3: 시험 작성**

```ts
for (const clause of CLAUSES) test(`${clause} violation is caught`, ...);
test("reports misses and false positives by clause", ...);
test("clauses rules cannot judge are sent to llm", ...);
test("llm failure fails closed", ...);                // 판정 실패를 통과로 취급하지 않음
test("blocked topic detected before generation", ...);
test("checks title, summary, body, image prompts", ...);
```

- [ ] **Step 4: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-medical-check.test.ts`
Expected: FAIL

- [ ] **Step 5: 구현**

규칙은 `medical-rules.ts` 데이터로 분리한다. 기존 레포의 `agents/brand-entity-agent/src/rulesets/medical.yaml` 을 읽어 쓸 규칙만 옮긴다. 규칙과 LLM 중 하나라도 `block` 이면 실패다. LLM 판정은 구조화 출력으로 받는다.

- [ ] **Step 6: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-medical-check.test.ts tests/content-*.test.ts`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add dashboard/lib/clinic/medical-rules.ts dashboard/lib/clinic/medical-check.ts dashboard/lib/content/qa.ts dashboard/tests/fixtures/medical dashboard/tests/clinic-medical-check.test.ts docs/medical_rules_source.md
git commit -m "feat(content): add medical advertising checker"
```

---

### Task 12: 월간 콘텐츠 일괄 생성

**Files:**
- Create: `dashboard/scripts/clinic-content-batch.ts`, `dashboard/lib/clinic/content-batch.ts`, `dashboard/tests/clinic-content-batch.test.ts`
- Modify: `dashboard/lib/content/generation.ts`, `ops/tick.py`, `ops/worker.py`

**Interfaces:**
- Consumes: `selectMonthlySlate`, `runContentGeneration`, `runFullContentQa`, `isBlockedTopic`
- Produces:
  - `runMonthlyBatch(brand: string, month: string, deps?): Promise<{created: string[]; replaced: number; shortfall: number; costUsd: number}>`
  - CLI: `npx tsx scripts/clinic-content-batch.ts --brand <slug> --month YYYY-MM`
  - content_items 에 `content_kind`, `rationale`, `image_prompts`, `batch_month` 저장

- [ ] **Step 1: 시험 작성**

```ts
test("creates 8 items for the month", ...);
test("rerun for same month creates no duplicates", ...);
test("article mentions clinic name", ...);
test("failure gets 2 fixes then topic is replaced", ...);
test("shortfall below 8 sets held and hides whole batch", ...);
test("image prompts avoid real-patient and before-after requests", ...);
test("uses only confirmed facts", ...);
test("batch stops at monthly budget", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-content-batch.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현**

`content-autopost.ts` 의 기획·생성·QA 체인을 참고하되 고객 사이트 발행은 하지 않는다. 자사 제품 비중 정책을 병원용으로 설정해 병원명이 들어가게 한다. 기존 이미지 캡션 자리를 프롬프트로 출력한다. 모델을 `claude-sonnet-5-5` 로 바꾸면 `temperature: 0.35` 를 지워야 한다(해당 모델에서 기본값 외 값은 400). 일꾼은 달의 첫 발행 성공 뒤 `generate_content` 를 실행한다. 콘텐츠 공개 조건은 측정 공개와 별도다. 미달이면 그 달 콘텐츠만 숨기고 운영자에게 알린다. 통과하면 `content_ready` 메일을 보낸다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-content-batch.test.ts && npm run typecheck`
Run: `.venv/bin/python -m unittest tests.test_clinic_tick -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/scripts/clinic-content-batch.ts dashboard/lib/clinic/content-batch.ts dashboard/lib/content/generation.ts ops/tick.py ops/worker.py dashboard/tests/clinic-content-batch.test.ts
git commit -m "feat(content): generate monthly clinic content batch"
```

---

### Task 13: 문의 데이터

**Files:**
- Create: `dashboard/lib/clinic/inquiry-mask.ts`, `dashboard/components/onboarding/InquiryUpload.tsx`, `dashboard/app/api/brands/[brand]/inquiries/route.ts`, `ops/inquiry_summary.py`, `dashboard/tests/clinic-inquiry-mask.test.ts`, `tests/test_inquiry_summary.py`
- Modify: `dashboard/components/onboarding/OnboardingForm.tsx`, `dashboard/package.json`, `ops/worker.py`, `pipeline/promptgen/signals.py`

**Interfaces:**
- Produces:
  - `parseInquiryFile(file: File): Promise<{rows: string[][]; headers: string[]} | {error: "encrypted" | "empty" | "unreadable"}>`
  - `maskRows(rows, headers, {maxRows = 2000}): {masked: string[]; removedColumns: string[]; maskedCount: number}`
  - `summarize_inquiries(client, rows: list[str]) -> dict`: `{topics, phrases}`
  - `process_upload(db, upload_id: str) -> bool`

- [ ] **Step 1: 시험 작성**

```ts
test("removes name and phone columns by header", ...);
test("masks phone and resident numbers in free text", ...);
test("keeps newest 2000 rows", ...);
test("merged header, encrypted xlsx, empty file report reason", ...);
test("EUC-KR CSV is decoded", ...);
test("upload body contains no removed column values", ...);
test("api rejects clinics without inquiry_enabled", ...);
test("api rejects missing consent", ...);
```
```python
def test_second_pass_masks_name_candidates(self): ...
def test_masked_rows_deleted_after_success(self): ...
def test_masked_rows_deleted_after_failure_and_flow_continues(self): ...
def test_summary_contains_no_phone_pattern(self): ...
def test_prompt_generation_uses_summary_when_present(self): ...
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-inquiry-mask.test.ts`
Run: `.venv/bin/python -m unittest tests.test_inquiry_summary -v`
Expected: FAIL

- [ ] **Step 3: 구현**

`read-excel-file` 을 추가해 브라우저에서 xlsx 를 읽고, CSV 는 기존 `papaparse` 를 쓴다. 입력 화면 하단에 첨부 칸을 넣고 `inquiry_enabled` 인 병원에만 보여준다. 전송 전 샘플을 보여주고 동의를 받는다. 일꾼은 `claude-haiku-5-5` 로 요약해 `inquiry_summaries` 에 저장하고 `masked_rows` 를 null 로 만든다. 질문 생성은 요약을 고객 신호로 읽는다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-inquiry-mask.test.ts && npm run typecheck`
Run: `.venv/bin/python -m unittest tests.test_inquiry_summary -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/lib/clinic/inquiry-mask.ts dashboard/components/onboarding/InquiryUpload.tsx dashboard/components/onboarding/OnboardingForm.tsx "dashboard/app/api/brands/[brand]/inquiries/route.ts" dashboard/package.json dashboard/package-lock.json ops/inquiry_summary.py ops/worker.py pipeline/promptgen/signals.py dashboard/tests/clinic-inquiry-mask.test.ts tests/test_inquiry_summary.py
git commit -m "feat(onboarding): add masked inquiry upload and summary"
```

---

### Task 14: 고객 메뉴와 전문가 화면 진입

**Files:**
- Create: `dashboard/lib/clinic/menu.ts`, `dashboard/tests/clinic-menu.test.ts`
- Modify: `dashboard/components/shell/Sidebar.tsx`, `dashboard/middleware.ts`, `dashboard/lib/access.ts`

**Interfaces:**
- Produces:
  - `customerNav(base: string): NavGroup[]`: 홈, AI 진단, 콘텐츠, 홈페이지 수정, 병원 정보
  - `isCustomerHiddenPath(pathname: string): boolean`: `run`, `trace`, `history`, `method`, `plan`, `print`, `review`, `competitor-review`, `factbook`, `content-opportunities`, `brands`
  - 전문가 화면 경로: `/[brand]/prompts`, `/[brand]/prompts/[promptId]`, `/[brand]/sources`, `/[brand]/sources/[domain]`. 고객 메뉴에는 없고 링크로 접근

- [ ] **Step 1: 시험 작성**

```ts
test("customer nav has exactly five items", ...);
test("expert pages are not in nav but accessible", ...);
test("customer redirected from each hidden path", ...);
test("admin can open hidden paths", ...);
test("clinic A cannot open clinic B pages or apis", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-menu.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현**

`Sidebar.tsx` 의 고객 분기를 `customerNav` 로 교체한다. 미들웨어에서 고객의 숨김 경로 접근을 홈으로 보낸다. 숨김 페이지 코드는 첫 버전에서 지우지 않는다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-menu.test.ts tests/access.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/lib/clinic/menu.ts dashboard/components/shell/Sidebar.tsx dashboard/middleware.ts dashboard/lib/access.ts dashboard/tests/clinic-menu.test.ts
git commit -m "feat(dashboard): add clinic customer menu"
```

---

### Task 15: 홈과 AI 진단, 월 합산

**Files:**
- Create: `dashboard/lib/clinic/monthly-metrics.ts`, `dashboard/components/clinic/ClinicHome.tsx`, `dashboard/components/clinic/ClinicDiagnosis.tsx`, `dashboard/components/clinic/MetricHelp.tsx`, `dashboard/tests/clinic-monthly-metrics.test.ts`
- Modify: `dashboard/app/[brand]/page.tsx`, `dashboard/app/[brand]/diagnosis/page.tsx`, `dashboard/app/[brand]/prompts/[promptId]/page.tsx`

**Interfaces:**
- Produces:
  - `mergeMonthlyRuns(runs: ByPrompt[][]): MonthlySummary`: 비율이 아니라 분자·분모를 합산
  - `MonthlySummary = {month: string; n: number; failed: number; mentionRate: RateWithCi; recommendRate: RateWithCi; byEngine: Record<string, RateWithCi>}`
  - `compareMonths(current: MonthlySummary, previous: MonthlySummary | null): {status: "first" | "no_change" | "up" | "down"; delta: number}`

- [ ] **Step 1: 시험 작성**

```ts
test("merges by counts, not by averaging rates", ...);
test("failed responses excluded from denominator", ...);
test("single completed run labelled partial month", ...);
test("missed run shows not measured, not carried forward", ...);
test("overlap of intervals is no_change", ...);
test("first month has no comparison", ...);
test("expert and customer numbers match on fixture", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-monthly-metrics.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현**

신규 카피의 숫자는 표본 수와 함께 쓴다. 홈은 이번 달 요약, 변화, 할 일 3종(게시할 글, 수정 항목, 확인 요청)으로 구성한다. 진단 화면에 "직접 물어본 결과와 다를 수 있습니다" 안내와 자주 묻는 질문, "전문가 보기" 링크를 넣는다. 질문 상세에 회차별 AI 답변 원문이 없으면 `loadPromptRuns` 데이터로 추가한다. 고객 화면에 다른 병원 비교 순위를 공개용으로 쓰지 말라는 안내를 넣는다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-monthly-metrics.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 브라우저 확인**

`.claude/launch.json` 으로 합성 병원을 띄워 홈, 진단, 전문가 화면을 데스크톱과 모바일 너비에서 확인하고 스크린샷을 남긴다.

- [ ] **Step 6: Commit**

```bash
git add dashboard/lib/clinic/monthly-metrics.ts dashboard/components/clinic "dashboard/app/[brand]/page.tsx" "dashboard/app/[brand]/diagnosis/page.tsx" "dashboard/app/[brand]/prompts/[promptId]/page.tsx" dashboard/tests/clinic-monthly-metrics.test.ts
git commit -m "feat(dashboard): add clinic home and monthly diagnosis"
```

---

### Task 16: 콘텐츠 화면

**Files:**
- Create: `dashboard/components/clinic/ClinicContentList.tsx`, `dashboard/lib/clinic/content-confirm.ts`, `dashboard/app/api/brands/[brand]/content/[id]/confirm/route.ts`, `dashboard/app/api/brands/[brand]/content/[id]/published-url/route.ts`, `dashboard/tests/clinic-content-confirm.test.ts`
- Modify: `dashboard/app/[brand]/content/page.tsx`

**Interfaces:**
- Produces:
  - `contentHash(item: ContentItem): string`
  - `isConfirmed(item: ContentItem, latest: ContentConfirmation | null): boolean`
  - `validatePublishedUrl(url: string, clinicDomains: string[]): {ok: boolean; warning?: string}`

- [ ] **Step 1: 시험 작성**

```ts
test("copy is locked until confirmed", ...);
test("confirmation records account, time, hash", ...);
test("regenerated or edited content voids confirmation", ...);
test("held batch hidden from customer", ...);
test("non-http published url rejected", ...);
test("published url on other domain warns but saves", ...);
test("other clinic cannot confirm", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-content-confirm.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현**

글 8개를 부족과 강점으로 묶어 우선순위 순서로 보여준다. 각 글에 근거 한 줄, 내용 확인 체크, 복사 버튼(제목, 본문, 이미지 프롬프트), 게시 주소 입력 칸을 둔다. 확인 체크 문구는 변호사 회신 시 바꾸기 쉽게 상수로 둔다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-content-confirm.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 브라우저 확인**

합성 병원으로 확인 전 복사 잠김, 확인 후 복사, 게시 주소 저장을 눌러 보고 스크린샷을 남긴다.

- [ ] **Step 6: Commit**

```bash
git add dashboard/components/clinic/ClinicContentList.tsx dashboard/lib/clinic/content-confirm.ts "dashboard/app/api/brands/[brand]/content/[id]" "dashboard/app/[brand]/content/page.tsx" dashboard/tests/clinic-content-confirm.test.ts
git commit -m "feat(dashboard): add clinic content list and confirmation"
```

---

### Task 17: 홈페이지 수정 화면

**Files:**
- Create: `dashboard/lib/clinic/site-fixes.ts`, `dashboard/components/clinic/SiteFixList.tsx`, `dashboard/app/api/brands/[brand]/site-fixes/route.ts`, `dashboard/tests/clinic-site-fixes.test.ts`
- Modify: `dashboard/app/[brand]/site-audit/page.tsx`

**Interfaces:**
- Consumes: `loadTechAuditReport`, `loadBlogAuditReport`, `site_fix_status`
- Produces:
  - `SiteFix = {issueKey: string; priority: "P0" | "P1" | "P2"; title: string; why: string; how: string; forVendor: boolean; status: "open" | "done"}`
  - `buildSiteFixList(tech: TechAuditReport | null, blog: BlogAuditReport | null, statuses: Record<string, string>): SiteFix[]`
  - `renderVendorBrief(fixes: SiteFix[], clinicName: string): string`

- [ ] **Step 1: 시험 작성**

```ts
test("sorted by priority", ...);
test("audit no longer finding issue closes it automatically", ...);
test("manually done issue found again reopens", ...);
test("naver blog clinics get blog items, no server items", ...);
test("vendor brief lists only open vendor items", ...);
test("audit failure shows not checked instead of no problems", ...);
test("includes clinic facts page and structured data items", ...);
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-site-fixes.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현**

기존 진단 항목을 쉬운 말로 바꾼다. 병원 정보 페이지 사실 정비, 구조화 데이터, 글과 소개 페이지 연결 항목을 포함한다. 직접 고치는 기능은 만들지 않는다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-site-fixes.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/lib/clinic/site-fixes.ts dashboard/components/clinic/SiteFixList.tsx "dashboard/app/api/brands/[brand]/site-fixes/route.ts" "dashboard/app/[brand]/site-audit/page.tsx" dashboard/tests/clinic-site-fixes.test.ts
git commit -m "feat(dashboard): add clinic site fix list"
```

---

### Task 18: 관리자 화면

**Files:**
- Create: `dashboard/components/clinic/AdminClinicBoard.tsx`, `dashboard/lib/clinic/admin.ts`, `dashboard/app/api/admin/clinics/[brand]/hold/route.ts`, `dashboard/app/api/admin/support-log/route.ts`, `dashboard/tests/clinic-admin.test.ts`
- Modify: `dashboard/app/page.tsx`

**Interfaces:**
- Produces:
  - `listClinicBoard(): Promise<ClinicBoardRow[]>`, `ClinicBoardRow = {slug, name, status, nextAction, heldReason, monthCostUsd, monthSupportMinutes, signupCountToday}`
  - `releaseHold(brand: string, actorId: string): Promise<void>`: `release_hold` 요청 생성
  - `addSupportLog(input: {brand: string; kind: string; minutes: number; note?: string}): Promise<void>`

- [ ] **Step 1: 시험 작성**

```ts
test("non-admin gets 403 on all admin routes", ...);
test("release hold queues exactly one request", ...);
test("month cost sums spend ledger", ...);
test("minutes must be non-negative integer", ...);
test("abnormal daily signups flagged", ...);          // 기본 일 20건 초과
```

- [ ] **Step 2: 시험 실패 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-admin.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현**

기존 상태판을 병원 상태, 정지 사유, 다음 자동 동작, 월 원가, 처리 시간 중심으로 고친다. 사람 버튼은 재점검, 공개 해제, 일시정지만 남긴다.

- [ ] **Step 4: 시험 통과 확인**

Run: `cd dashboard && npx tsx --test tests/clinic-admin.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add dashboard/components/clinic/AdminClinicBoard.tsx dashboard/lib/clinic/admin.ts dashboard/app/api/admin dashboard/app/page.tsx dashboard/tests/clinic-admin.test.ts
git commit -m "feat(dashboard): add clinic admin board"
```

---

### Task 19: 전체 시험과 첫 실호출

**Files:**
- Create: `tests/test_clinic_e2e.py`, `dashboard/tests/clinic-flow.test.ts`, `docs/clinic_launch_checklist.md`
- Modify: `scripts/verify_repo.py`

**Interfaces:**
- Consumes: 앞선 모든 Task

- [ ] **Step 1: 합성 전체 시험 작성**

유료 호출을 목으로 대체하고 다음을 확인한다.

```python
def test_signup_to_public_with_zero_operator_actions(self): ...
def test_no_measure_before_approval(self): ...
def test_held_result_invisible_then_visible_after_release(self): ...
def test_second_cycle_month_merge_and_new_content(self): ...
def test_clinic_isolation_end_to_end(self): ...
def test_no_real_network_or_claude_cli_calls(self): ...
```

- [ ] **Step 2: 시험 실행과 수정**

Run: `.venv/bin/python -m unittest tests.test_clinic_e2e -v`
Run: `cd dashboard && npx tsx --test tests/clinic-flow.test.ts`
Expected: 처음에는 FAIL. 원인을 해당 Task 코드에서 고친 뒤 PASS.

- [ ] **Step 3: 전체 검증**

Run: `python3 scripts/verify_repo.py core`
Expected: PASS

- [ ] **Step 4: 출시 점검표 작성**

`docs/clinic_launch_checklist.md` 에 환경변수, launchd 설치, Vercel cron, SMTP, API 키별 잔액, 예산 상한, 변호사 회신 반영 항목을 적는다.

- [ ] **Step 5: 첫 실호출 승인 요청**

사용자에게 시범 병원, 예상 비용(측정 1회 약 $6, 상한 $8)을 보여주고 승인을 받는다.

- [ ] **Step 6: 시범 병원 1곳 실행**

```bash
PYTHONPATH=. .venv/bin/python3 -m ops.tick --brand <slug> --dry-run
```

승인 후 `brand_ops.max_cost_usd = 8`, `max_calls = 180` 으로 일꾼을 실행한다. 비용, 소요 시간, 실패율, 정지 사유, 콘텐츠 단가를 `docs/clinic_launch_checklist.md` 에 기록하고 스펙 12장 추정치와 비교한다.

- [ ] **Step 7: Commit**

```bash
git add tests/test_clinic_e2e.py dashboard/tests/clinic-flow.test.ts docs/clinic_launch_checklist.md scripts/verify_repo.py
git commit -m "test: add clinic end-to-end flow and launch checklist"
```

---

## 스펙 대비 메모

- 스펙 6장의 `gate`, `held` 는 측정 공개에 적용한다. 콘텐츠는 일괄 단위로 따로 숨긴다. 진단은 정상인데 글만 실패한 경우 진단까지 막지 않기 위해서다.
- 결제, 호스팅 페이지, 전국 의원 처리, NAP 진단, 자동 게시는 스펙 14장대로 범위 밖이다.
- 변호사 회신은 착수 조건이 아니다. 회신이 오면 Task 11 규칙, Task 13 동의 문구, Task 16 확인 문구를 고친다.
