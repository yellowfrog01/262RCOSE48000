# clinic-auto — 병원 AI 노출 진단·운영 자동화

병원이 AI 답변 엔진(ChatGPT·Claude·Gemini·Perplexity·Google AI Overview)에 어떻게 노출·추천되는지
측정하고, 대시보드로 보여주고, 사이트·콘텐츠 개선과 운영 알림까지 자동화하는 제품 레포다.
cheotdap(구 aao_gn) 레포의 일부를 복사해 시작했으며 **그 레포와 코드·DB·배포·launchd 를 공유하지 않는다.**
설계: `docs/superpowers/specs/2026-11-05-clinic-auto-product-design.md`, 구현 계획: `docs/superpowers/plans/2026-11-05-clinic-auto-product.md`.

## 지도

| 영역 | 역할 |
|---|---|
| `pipeline/` 02→07 | GEO 측정 본선. 02 프롬프트 생성 → 03 엔진 호출(유료) → 04 파싱(유료) → 05 집계 → 06 랭킹 → 07 Supabase 발행 |
| `audit_pipeline/` | 전체 진단 오케스트레이터(체크포인트·비용 게이트). 진입점 `run.py` |
| `ops/` | launchd 매시 일꾼(`ops.tick`). 정본은 Supabase `brand_ops` (`docs/architecture/ops_loop.md`) |
| `tech_audit/` `blog_audit/` | 수집기(Python) → 판정(`.claude/agents/*-audit-agent.md`) |
| `intake/research.py` | 공개정보 리서치 |
| `dashboard/` | Next.js 14 + Supabase. 자체 규칙은 `dashboard/CLAUDE.md` |
| `common/registry.json` | 엔진·언어 정본(대시보드 `lib/engines.ts` 에 복제, parity 시험이 강제) |

`.claude/agents/*.md` 는 문서가 아니라 런타임 입력이다(`audit_pipeline/judges.py` 가 해시해 체크포인트 키로 씀). 수정하면 해당 단계가 재실행된다.

## 설정·환경

- 병원 작업 폴더 루트: `CLINIC_DATA_DIR`(기본 `<repo>/brands`, 레포 밖 지정 가능). 병원별 `brand_config.json`·`prompts.csv`·`results/` 가 여기에 놓인다. `brands/` 는 git 제외.
- 키는 환경변수 또는 `pipeline/config.py`(git 제외, 샘플은 `pipeline/config.sample.py`): `SUPABASE_URL` `SUPABASE_SERVICE_ROLE_KEY` `ANTHROPIC_API_KEY` `OPENAI_API_KEY` `GEMINI_API_KEY` `SEARCHAPI_API_KEY`.
- 키를 코드·문서·커밋·로그에 쓰지 않는다. `dashboard/.env.local` 은 만들어도 커밋하지 않는다.
- launchd 라벨은 `com.clinicauto.*`. plist 는 `__REPO_ROOT__`/`__HOME__` 템플릿이며 `ops/launchd/install.sh` 로 설치한다. 특정 머신 경로를 넣지 않는다.

## 실행·검증

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python -m unittest discover -s tests        # 네트워크·키 불필요(config.py 없으면 config.sample.py 로 대체)
cd dashboard && npm install --no-save && npm run check   # typecheck + test + lint(배포 빌드가 lint 로 실패한다)
```

- 전체 시험: `tests/test_clinic_e2e.py`(일꾼 포함, 약 75초)와 `dashboard/tests/clinic-flow.test.ts`. 진짜 SQL(PGlite)·진짜 라우트·진짜 스크립트로 가입부터 다음 달까지 걷는다. 대역은 유료 엔진 호출, Anthropic(HTTP), 메일, 사이트 fetch 뿐이고 외부 연결과 `claude` CLI 는 막고 기록한다. HTTP 층은 `dashboard/tests/fixtures/postgrest-bridge.ts`(RLS 는 재현하지 않음).

- Python 은 항상 레포 `.venv`. 모든 도구는 `--brand <dir>/brand_config.json` 을 받고 그 폴더를 브랜드 루트로 쓴다.
- `dashboard/package-lock.json` 은 `npm ci` 가 실패(동기화 어긋남)한다. 당분간 `npm install --no-save`.

## 비용 규칙

- 03/04 와 `audit_pipeline.run` 의 유료 호출은 `--budget-usd`·`--max-calls` 를 명시해서만 실행한다. 재개는 `--resume`.
- `07_publish.py` 는 `--env dev --dry-run` 먼저. 발행은 곧 고객 화면 반영이다.
- 새 유료 경로는 예산 게이트(사전 예약)를 통과해야 한다. 한도 없는 반복 호출 금지.

## 마이그레이션 규칙

- Supabase 마이그레이션(`dashboard/supabase/migrations/`)은 사용자가 SQL Editor 로 적용한다. 임의 적용·`down` 금지.
- cheotdap 의 Supabase 프로젝트를 쓰지 않는다. 이 제품은 별도 프로젝트를 쓴다.

## 발송 범위

- **고객 시스템 알림(대시보드·운영 알림)은 자동 발송, 그 밖의 발송(메일·카카오톡·외부 DM·콜드 아웃리치)은 금지.** 초안까지만 만든다.
- 프로덕션 배포·발행은 사용자 요청 시에만.

## 하지 말 것

- `git add -A` 금지(첫 부트스트랩 커밋 제외). 경로를 명시해 add.
- 커밋 금지: `*.har`, `.env*`, `pipeline/config.py`, 리뷰·문의 원문, 고객 입력 자료, `ops/logs/`.
- 대형 파일(`04`·`03`·`07` 2k+줄, `stages_geo.py`)은 통째로 읽지 말고 grep 후 offset 으로 읽는다.
