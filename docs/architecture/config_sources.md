# 설정 데이터 정본과 캐시

Phase 5 이후 운영 정본은 Supabase다. 로컬 `brand_config.json`과 `prompts.csv`는 파이프라인 02~05의 기존 입력 계약을 유지하기 위한 실행 캐시다.

## 정본 표

| 항목 | Supabase 정본 | 로컬 캐시/폴백 | 비고 |
|---|---|---|---|
| 브랜드 기본 정보 | `brands.slug`, `brands.name`, `brands.name_variants`, `brands.domains`, `brands.category` | `brands/<slug>/brand_config.json` | `DATA_BACKEND=db` 대시보드는 `brands`를 우선 읽는다. |
| 자사 설정 | `brands.brand_url`, `brands.brand_keywords` | `brand_config.json`의 `brand_url`/`url`, `brand_keywords` | 0004의 `brand_settings`는 0008에서 `brands`로 이관되는 폐기 경로다. |
| 경쟁사 | `competitors`, `dismissed_competitors` | `brand_config.json`의 `competitors[]`, `results/competitor_review.json` | Supabase 쿼리가 성공하면 빈 배열도 DB 상태로 본다. |
| 프롬프트 | `prompts` (`active=false`는 측정 중단) | `prompts.csv` | CSV는 감사 실행 직전 DB에서 생성되는 캐시다. |
| 실행 결과 | `audit_runs`, `prompt_results`, `run_metrics`, `report_files`, Supabase Storage | `results/` | publish된 run은 불변이며 `brands.latest_published_run_id`가 최신 포인터다. |

## 캐시 재생성

브랜드 설정/경쟁사 캐시:

```bash
python3 pipeline/tools/export_brand_config.py --brand example_clinic
```

프롬프트 실행 캐시:

```bash
python3 pipeline/tools/export_prompts.py --brand example_clinic
```

레거시 경쟁사 export도 유지된다:

```bash
cd dashboard
npm run competitors:sync -- --export example_clinic
```

단, 전체 `brand_config.json` 재생성은 `pipeline/tools/export_brand_config.py`를 우선 사용한다.

## 신규 브랜드 온보딩

1. `pipeline/02_generate_prompts.py`로 초기 `prompts.csv`를 만든다.
2. 최초 1회만 CSV를 DB에 시드한다.

```bash
cd dashboard
npm run brands:seed -- --import <slug>
npm run competitors:sync -- --import <slug>
./node_modules/.bin/tsx scripts/prompts-sync.ts --import <slug>
```

3. 이후 경쟁사, 키워드, 프롬프트 수정과 측정 중단은 대시보드/Supabase에서만 한다.
4. 감사 실행 전 `export_brand_config.py`와 `export_prompts.py`가 캐시를 갱신한다. 대시보드 감사 시작 API는 Supabase 설정 시 competitors/prompts export를 필수 preflight로 수행하며, export 실패나 활성 prompt 0건을 과거 캐시로 우회하지 않는다.

## Dev/Prod 주의

- Supabase SQL Editor에는 기존 `0005_prompts.sql`, `0006_publish_runs.sql`, 신규 `0008_brand_settings_into_brands.sql`이 적용돼 있어야 한다.
- `SUPABASE_URL`과 `SUPABASE_SERVICE_ROLE_KEY`가 있으면 파이프라인 `load_brand_config`는 DB를 먼저 읽고 파일을 보충으로만 사용한다.
- env가 없으면 02~07은 기존처럼 파일만 읽는다.
- `DATA_BACKEND=db`에서는 `brands.brand_url`/`brands.brand_keywords`가 인용 출처의 자사/경쟁 판정에 사용된다.
- `brand_config.json`에 `_generated`가 있으면 손편집하지 말고 export 커맨드로 재생성한다.
- `prompts.csv`는 CSV 특성상 마커 행을 넣지 않는다. 생성 로그와 이 문서를 기준으로 캐시로 취급한다.
