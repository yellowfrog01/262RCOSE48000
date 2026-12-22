# dashboard/ — 첫답 고객 대시보드 (Next.js 14.2 App Router + Supabase)

루트 `../CLAUDE.md` 를 먼저 따른다. 여기는 대시보드 고유 규칙만.

## 버전 주의

- **Next 14.2 / React 18.** Next 15+ 문법을 쓰지 않는다 — `params`·`cookies()` 는 동기 객체다(`await params` 금지).
- 인증은 `middleware.ts`. 일부 라우트는 `runtime = "nodejs"`, 긴 작업은 `maxDuration = 300`.
- `app/[brand]/@modal/(.)…` 인터셉트 라우트가 있다(프롬프트 상세 등은 모달+전체페이지 두 경로).

## 데이터 백엔드

- `DATA_BACKEND=db`(프로드): Supabase 테이블·Storage 를 읽는다. `files`(기본, 로컬): `../brands/<slug>/` 파일을 읽는다.
- 브랜드 경로 탐색은 `lib/paths.ts brandsRoots()` 하나로 — `GEO_BRANDS_DIR` → `../brands` → `./brands` → Storage 폴백.
  `brands/기타/`(아카이브)는 보지 않는다. `./brands` 는 `npm run brands:bundle` 이 만드는 번들 사본(로컬엔 보통 없음)이다.
- 기능마다 정본이 다르다: 콘텐츠(`content_items` 등)·온보딩·ops 는 **DB 정본**, 일부(brand-settings·value-axes·competitors·prompts)는
  files 모드에서 `brand_config.json`·`prompts.csv` 에 직접 쓴다. 새 기능은 DB 정본으로 만든다.
- 마이그레이션 `supabase/migrations/NNNN_*.sql` 은 번호 연속(현재 0023). 적용은 사용자가 SQL Editor 로.
  미적용 컬럼·테이블은 코드가 프로브해 조용히 기능을 끈다(`prompt_text_ko`, `brand_ops`) — "안 보임" 버그면 적용 여부부터 의심.

## lib/ 구조 — 도메인 폴더 + contracts 패턴

`lib/` 는 도메인 폴더로 묶여 있다(2026-10-16 평면 89개 → 폴더 재배치). 폴더의 `index.ts` 가 그 도메인의 주 모듈이라
`@/lib/content`·`@/lib/prompts`·`@/lib/citations` 같은 짧은 경로로 import 한다.

- `lib/<domain>/contracts.ts` = zod 스키마·상수·라벨만 담은 **순수 모듈**(클라이언트·서버·API 공용). 서버 전용 import(supabase, fs, node:crypto) 금지.
  계산 로직도 계약에 두지 않는다 — 예: 사이트 진단 판정은 `site-audit/judge-*.ts`, 해시는 `content/hash.ts`.
- `lib/<domain>/index.ts`(또는 같은 폴더의 다른 파일) = 실제 IO(supabase/fs). 계약을 바꾸면 `tests/<domain>-contracts.test.ts` 를 함께 고친다.
- 새 파일은 맞는 도메인 폴더에 접두사 없이 둔다(`content/qa.ts`, `trends/neutral.ts`). 여러 도메인이 쓰는 작은 유틸만 루트에.

| 위치 | 내용 |
|---|---|
| `lib/*.ts` (루트) | 공용 유틸 — `paths`(brandsRoots) `supabase` `auth`(Edge 안전) `access` `route-access` `accounts` `engines` `constants` `csv` `atomic-file` `process` `run-id` `format` `format-ko` `stats` `url-match` |
| `lib/citations/` | 인용 출처 분석. `index.ts` 는 공개 API 배럴, 구현은 `types` `rules`(채널·호스트 맵) `classify` `io` `profile` `action-plan` `summary`(loadCitationSummary) `domain`. `source-affiliation`·`source-observations`(클라이언트 안전), `page-classifier`(scrape-citations 전용 LLM 분류) |
| `lib/content/` | 콘텐츠 워크플로. `index.ts`(content_items 저장소) `contracts` `execution-contracts` `plan-contracts` `execution` `generation` `plan-*` `planning` `qa` `knowledge` `publication` `targets` `attribution` `provenance` `approval` `images` `image-prompts` `geo-score` `hash`(서버 전용) `topic-opportunities` `topic-recommendation-loader` `opportunities` `coverage` `closing-block` |
| `lib/prompts/` | 질문셋. `index.ts`(prompts.csv/DB) `contracts` `display` `metrics` `sources` `timeline` `measurement`(측정 중단 플래그) |
| `lib/trends/` | 회차 추이 — `category` `citation` `comp-competitor` `h2h-competitor` `neutral` `prompt` `recognition` |
| `lib/report/` | 화면 데이터 조립 — `data`(loadBrandData) `derive`(개요·인쇄 리포트 파생값) `history`(회차 델타) `panel`(레퍼런스 패널 DiD) |
| `lib/runs/` | 측정 회차·아티팩트 — `index.ts`(runs) `artifacts` `by-prompt-artifacts` `call-trace` `audit-jobs`(로컬 진단 실행) |
| `lib/brands/` | 브랜드 설정 — `index.ts` `settings` `competitors` `entities` `factbook` `factbook-contracts` |
| `lib/value-axes/` | 가치 축 — `index.ts` `contracts` `recommend` `report`(축별 성적표) |
| `lib/site-audit/` | 사이트 진단 — `index.ts`(IO) `contracts`(스키마·라벨) `judge-common` `judge-tech` `judge-blog`(tech/blog_audit judge.py 포팅 — 임계값은 파이썬과 함께 바꾼다) |
| `lib/ops/` `lib/onboarding/` `lib/ceo-home/` `lib/ai-traffic/` | 각각 `index.ts` + `contracts.ts` (+ `ops/work-logs`, `onboarding/generate`, `ceo-home/citation-battlefield`) |

- 큰 파일: `lib/report/data.ts`(1.3k줄), `lib/content/topic-opportunities.ts`(1.1k), `lib/citations/summary.ts`(0.9k, loadCitationSummary 한 함수가 대부분) — grep 후 부분 읽기.
- `components/content/ContentWorkspace.tsx` 는 화면 골격만, 상태·API 핸들러는 `components/content/workspace/useContentWorkspace.ts`,
  하위 컴포넌트는 `components/content/workspace/*`(ContentDetail·MetaExposureTab·WorkflowActions·SafeMarkdown·ImageSlotPanel·CreateModal).
  `tests/content-workspace-route.test.ts` 는 진입 파일과 `workspace/*` 를 합친 소스를 검사한다.

엔진·언어 목록은 `lib/engines.ts`(= `../common/registry.json` 복제)만 쓴다. 컴포넌트에 엔진 배열을 새로 하드코딩하지 않는다.

## scripts/

- `scripts/*.ts` = 운영 스크립트(`npx tsx scripts/<name>.ts`): brands-seed, prompts-sync(`--import`/`--export`), competitors-sync,
  artifacts-sync, site-audit-sync, ai-traffic-upload, scrape-citations, capture-snapshot, onboard / onboard-generate /
  onboard-seed-research / onboard-cli-advance, create-account, grant-account-brands, preflight-db, verify-db-parity.
  대부분 `npm run <분야>:<동작>`(예: `prompts:sync`, `onboard:advance`, `db:preflight`)으로도 노출돼 있다 — package.json 참고.
- `scripts/dev/` = 일회성·실험. **브랜드 전용 스크립트를 새로 만들지 말고** 기존 스크립트에 `--brand` 인자를 추가한다.
  산출물을 쓴다면 `../brands/<slug>/work/<주제>/` 로(브랜드 루트 금지).

## 검증

```bash
npm run typecheck && npm test      # ~3초. 테스트는 실제 브랜드 데이터 대신 tests/fixtures/ 를 쓴다
npm run lint
```

`npm run deploy:prod` 는 프로드 즉시 배포(`CONFIRM_PROD=1` 필요) — 사용자가 요청할 때만. 검증은 `npm run check`(typecheck+test+lint).
