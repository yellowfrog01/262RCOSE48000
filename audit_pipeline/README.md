# Audit Pipeline — 완전자동 오케스트레이터

> intake 가 끝난 브랜드를 **자동으로 끝까지** 진단한다. 수집(결정적 python)과
> 판정(기본: 결정론 Python, 통합 report만 LLM)을 한 흐름으로 잇되, 파일 SHA-256
> 체크포인트와 브랜드 lock으로 중복 호출을 막는다.

## 전체 자동 흐름

```
 고객 메일
   │
   ▼ intake/poll.py (launchd 매시 0분)        ── 메일 수집 → intake/inbox/
   ▼ intake/process.py (poll 직후 자동 연쇄)   ── headless intake-agent [AUTO MODE]
   │                                            → intake_<날짜>.json + brand_config 스켈레톤
   │                                            (사람 판단 필요 건은 .needs_human 인계)
   ▼ audit_pipeline/run.py (launchd 매시 20분) ── 여기부터 무인 완전자동 ↓
   │    1) tech_audit.collect   (결정적 수집)  → tech_audit_<날짜>.json
   │    2) tech_audit.judge      (결정론 Python) → tech_audit_<날짜>.md
   │    3) blog_audit.collect    (블로그 감지 시) → blog_audit_<날짜>.json
   │    4) blog_audit.judge      (결정론 Python) → blog_audit_<날짜>.md
   │    5) GEO 진단 02→06        (brand_config.geo_audit.enabled 옵트인, 비용 게이트)
   │    6) report-agent           (headless claude) → report_<날짜>.md (통합 진단 리포트)
   ▼
  brands/<slug>/tech_audit/ · blog_audit/ · results/ · report_<날짜>.md
```

- **트리거**: `brands/<slug>/intake/intake_*.json` 이 생기거나 갱신되면(=정규화가 끝나면)
  다음 audit 잡이 그 브랜드를 자동 처리한다. **brand_config.json 이 없으면 처리되지 않으며**,
  그런 고아 브랜드는 매 실행 경고 로그로 표면화된다(정규화 단계가 스켈레톤을 만들어주는 게 정상).
- **콘텐츠 체크포인트**: `.audit_state.json`의 `stages.<stage>`에 `input_hash`, `status`,
  `output_hash`, `run_id`, `cost`, `error`를 저장한다. intake mtime이 아니라 실제 파일
  SHA-256을 사용하며, 상태파일은 임시 파일을 `fsync`한 뒤 원자적으로 교체한다.
- **단계별 재개**: `tech.collect`, `tech.judge`, `blog.collect`, `blog.judge`, GEO `02`~`06`,
  `report`가 각각 독립적으로 스킵된다. 따라서 05/06 실패가 03 API 재호출로 이어지지 않는다.
- **동시 실행 차단**: 브랜드 경로별 process lock을 잡는다. launchd와 수동 실행이 겹쳐도 같은
  브랜드를 동시에 처리하지 않는다.
- **실패 정책**: 유료 단계는 호출 전에 `running`을 기록한다. 출처가 불명확한 orphan
  `running`, 변경/유실된 성공 산출물, `AUDIT_MAX_FAILS` 도달 `blocked` 상태는 자동 호출하지
  않는다. 원인을 확인한 뒤 `--force`로만 다시 실행할 수 있다.
- **수집↔판단 분리는 유지** — 단지 사람이 매번 발동하던 걸 자동 연쇄로 바꾼 것.

## GEO 진단 게이트 (5단계 — 기본 OFF)

GEO 진단(02 프롬프트 생성 → 03 멀티엔진 감사 → 04 파싱 → 05 집계 → 06 랭킹)은 엔진 호출
비용이 들므로 **brand_config.json 옵트인**으로만 자동 실행된다:

```json
"geo_audit": {
  "enabled": true,
  "max_calls": 40,          // 스모크 규모 기본값 — 풀 진단(예: 50프롬프트×4회)은 수동 실행
  "max_cost_usd": 5.0,      // cost_utils 실측/추정 예상비용이 초과하면 실행 전 중단
  "engines": "",            // 콤마구분 엔진 필터 (빈값 = config ENGINES enabled 전부)
  "regenerate_prompts": false  // true 일 때만 기존 prompts.csv 재생성 (수작업 CSV 보호)
}
```

- 경쟁사(`competitors`)가 비어 있으면 H2H/COMP_ONLY 프롬프트를 만들 수 없으니, GEO 를 켜기
  전에 사람이 brand_config 를 검토·보강하는 것이 전제다(intake-agent 가 notes 에 표시해 둔다).
- `--no-geo` 플래그로 config 와 무관하게 GEO 단계를 끌 수 있다. `--no-judge` 면 GEO 도 안 돈다.
- 비용 추정이 실패하거나 단가가 0이면 기본적으로 03을 실행하지 않는다. 엔진 key/SDK/단가
  capability는 비밀값 없이 03 input hash에 포함되어 복구 시 checkpoint가 다시 계산된다. parser
  key가 없으면 text-only 04 예약은 0이며, key가 있으면 모든 routed model의 token/cache 단가가
  완전해야 한다. 무료/별도 과금 엔진을 의도적으로 허용할 때만 `geo_audit.allow_unpriced: true`를 설정한다.
- 오케스트레이터가 03 호출 전에 `run_id`를 체크포인트에 기록한다. 실패/timeout 다음 실행은
  자동으로 같은 `--resume <run_id>`를 사용한다. run id는 `runs/`의 직접·비 symlink 자식으로 검증한다.
- 04/05/06은 `results/runs/<run_id>/raw_*.json`, `parsed_results.csv`, `dashboard/`를 CLI
  입력/출력으로 사용한다. 각 단계 성공을 검증한 뒤에만 기존 `results/raw_responses.json`,
  `parsed_results.csv`, `dashboard/` 호환 뷰를 원자적으로 갱신한다.

## 통합 리포트 (6단계)

tech/blog 결정론 판정과 (켜져 있으면) GEO가 성공한 브랜드만 `report-agent`가
`brands/<slug>/report_<날짜>.md`를 작성한다. 입력은 tech/blog Markdown과 GEO
`summary.json`/핵심 CSV로 제한하며 raw/parsed 응답은 다시 읽지 않는다. 기본 모델은
`AUDIT_REPORT_MODEL = "haiku"`이고 `--report-model`로 바꿀 수 있다.

Tech/Blog 결정론 판정 실패 시 LLM fallback이 반드시 필요하면
`AUDIT_LLM_JUDGE_ENABLED = True`로 명시적으로 켠다. 기본값은 `False`다.

## 실행

```bash
# intake JSON 있는 모든 브랜드 자동 처리 (launchd 가 호출하는 기본 동작)
PYTHONPATH=. python3 -m audit_pipeline.run --all

# 한 브랜드만
PYTHONPATH=. python3 -m audit_pipeline.run --brand brands/<slug>/brand_config.json

# state 무시 강제 재실행
PYTHONPATH=. python3 -m audit_pipeline.run --all --force

# 통합 report 모델만 override
PYTHONPATH=. python3 -m audit_pipeline.run --all --report-model haiku

# 수집만 (headless claude 판정 생략 — LLM 호출/비용 0, 임계 튜닝 기간에 유용)
PYTHONPATH=. python3 -m audit_pipeline.run --all --no-judge

# GEO 단계만 제외 (config 의 geo_audit.enabled 무시)
PYTHONPATH=. python3 -m audit_pipeline.run --all --no-geo
```

`--brand` 실행은 intake/config/stage가 차단되면 종료 코드 `1`을 반환한다. 이미
성공한 체크포인트만 일치하는 경우는 정상 no-op으로 종료 코드 `0`이다.

## 1시간 자동 실행 (launchd)

```bash
cp audit_pipeline/launchd/com.clinicauto.audit.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.clinicauto.audit.plist
launchctl start com.clinicauto.audit          # 즉시 1회 테스트
launchctl list | grep clinicauto
# 로그: audit_pipeline/logs/audit_<날짜>.log
```
해제: `launchctl unload ~/Library/LaunchAgents/com.clinicauto.audit.plist`

> intake(0분) → audit(20분) 으로 간격을 둬, Intake Agent 처리가 끝난 뒤 돌게 했다.

## LLM 인증 — 통합 report / opt-in fallback

Tech/Blog 기본 판정에는 API 인증이 필요 없다. 통합 report와 opt-in Tech/Blog fallback만
`claude -p ... --agent <name> --permission-mode acceptEdits`를 사용한다. `--bare`는 쓰지 않는다.
- **터미널에서 수동 실행**: 이미 로그인돼 있으면 그대로 동작(keychain 접근 가능).
- **launchd 무인 실행**: keychain 접근이 제한적이라, **API 키 방식이면** plist 의
  `ANTHROPIC_API_KEY` 를 채워야 한다(주석 해제). 구독(Claude Max/Pro) 인증을 쓰면
  토큰 위치/권한을 확인할 것. 인증이 안 되면 수집은 되고 판정만 실패(로그에 기록)한다.
- 비용 제어: fallback은 `AUDIT_JUDGE_MODEL`/`--model`, report는
  `AUDIT_REPORT_MODEL`/`--report-model`로 각각 라우팅한다.

## 산출물·git
- `tech_audit_*.json/.md`, `blog_audit_*.json/.md`, `report_*.md`, GEO `results/` 산출물 → 커밋 대상.
- `audit_pipeline/logs/`, `brands/*/.audit_state.json`, 크롤 캐시(`pages/`,`posts/`) → `.gitignore` 제외.

## 하지 않는 것
- **재요청 메일을 발송하지 않는다.** intake 정규화는 `intake/process.py` 가 자동이지만,
  재요청은 초안 파일(`rerequest_draft_*.md`)까지만 — 발송은 항상 사람이 승인한다.
- GEO 풀 진단을 임의로 돌리지 않는다 — 자동 실행은 `geo_audit` 옵트인 + 스모크 규모
  (`max_calls`) + 비용 상한(`max_cost_usd`) 안에서만.
- 사이트/블로그를 수정하거나 글을 쓰지 않는다(진단까지만 — 실행은 downstream 에이전트).
