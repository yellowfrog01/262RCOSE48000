# 레퍼런스 패널 (엔진 드리프트 통제) — 운영 가이드

## 왜 필요한가

고객 오딧은 **통제군 없는 전후 비교**다. "개선 조치 후 언급률 +14%p"가
(a) 우리가 한 조치의 효과인지, (b) 그 사이 엔진이 통째로 바뀐 효과인지
전후 비교만으로는 구분할 수 없다 — 적대적 리뷰가 지적한 최대 방법론 공백.

해법은 차분의 차분(DiD): **아무 조치도 하지 않는 비고객 브랜드 패널**을
고객과 같은 시점·같은 모델로 재측정해 엔진 자체 변동 Δ_panel 을 빼 준다.

```
패널 보정 델타 = Δ_고객브랜드 − Δ_패널
Var(보정 델타) = Var(Δ_고객) + Var(Δ_패널)     ← 보수적 합산, 질문-군집 n_eff 기준
```

구현: `pipeline/panel.py` (API 0콜, 로컬 parsed_results.csv 만 사용).
대시보드: 유효 패널 윈도우가 비교 구간을 덮으면 "패널 보정 델타(엔진 드리프트
차감)"를 원시 델타 옆에 표기, 없으면 "패널 미보정 — 관측 전후 비교"를 정직 표기.

## 현재 상태 (2026-08-14)

회고 데이터 감사 결과, **유효한(동일 모델) 2시점 패널은 아직 없다**:

| 후보 | t0 → t1 | 판정 |
|---|---|---|
| prospect_* 12종 ↔ *_geo 12종 | 08-02 → 08-04 | ❌ 모델 교체 (haiku-4-5 → sonnet-4-5) — `valid=false`, 감도 증거로만 사용 |
| example_clinic_t0 ↔ example_clinic | 04-27 → 06-27 | ❌ gpt-4o-search-preview → chatgpt-web (모델·수집경로 모두 다름) |
| clinic_alpha / clinic_beta / clinic_gamma `_날짜` 복제 dir | 동일 데이터 사본 | ❌ 2시점 아님 |
| example_clinic · zaksimlab · tightsaju (claude-sonnet-5) | 각 1시점 | 시점 1개 — 다음 재측정부터 패널과 짝지으면 유효 |

그래서 `panel_spec.json` v0 는 12쌍을 등록하되 `panel.py` 의 모델 게이트가
자동으로 무효 처리하고, 교차모델 감도(모델 교체만으로 지표가 얼마나 흔들리는지)만
`cross_model_sensitivity` 로 남긴다. 이것 자체가 "드리프트 통제가 왜 필수인지"의
정량 증거다.

## 활성화 절차 (다음 오딧부터)

1. **패널 지정** — `config.PANEL_BRANDS` (현재 prospect_* 12종 지정됨).
   목표는 **8~12개 다양한 비고객 브랜드**:
   - 8개 미만이면 패널 SE 가 커서 보정 CI 가 원시 CI 를 삼켜 버리고,
     12개 초과는 비용 대비 SE 개선이 미미 (SE ∝ 1/√B).
   - 산업 다양성(법률/이커머스/SaaS/뷰티 등)이 중요 — 특정 산업 쏠림이면
     그 산업 고유 변동이 "엔진 드리프트"로 오인된다.
   - 반드시 **비고객** — 고객이면 우리가 개입하므로 통제군 자격 상실.
   - 질문세트·프롬프트를 고정(해시 스탬핑으로 검증됨)하고 절대 개입하지 않는다.
2. **측정** — 고객 오딧을 실행하는 날마다(전후 각 시점) 패널도 같은 모델로:
   ```bash
   for b in $(python3 panel.py --list-panel-brands); do
     python3 03_run_audit.py --brand ../brands/$b/brand_config.json
     python3 04_parse_responses.py --brand ../brands/$b/brand_config.json
   done
   python3 panel.py --run-05     # 오프라인 재집계 (API 0콜)
   ```
   비용 감각: 12브랜드 × 50문항 × r=2 ≈ 1,200콜/시점.
3. **스펙 갱신** — `panel_spec.json` 에 새 윈도우 추가 (t0/t1 슬러그·날짜).
   같은 슬러그의 회차는 `results/history/<ts>/` 백제 후 `parsed_path` 로 지정 가능.
4. **드리프트 산출** — `python3 panel.py` → `brands/_panel/panel_drift.json`.
   모델 게이트 통과(valid=true) 시 대시보드가 자동으로 보정 델타를 병기한다.

## 통계 세부 (요지)

- 각 시점 비율의 분산은 질문-군집 유효표본 `n_eff = n/DEFF` 기준
  (DEFF=1+(m̄−1)·ICC, `src/research/landscape/stats.py:icc_deff` 재사용).
- 두 시점 공통 `prompt_id` 교집합만 사용 — 질문세트 변경 교란 차단.
- Δ_panel 분산은 브랜드간 경험분산과 브랜드내 분산 평균 중 **큰 쪽** (보수적).
- 모델 불일치 윈도우는 어떤 경우에도 보정에 사용 금지 (`valid=false`).

## 실검색량 스냅샷 주기 — 패널과 같은 시간축에 둔다

검색광고 키워드도구는 **시계열을 주지 않는다**(현재 월 1점). 그래서 수요 추세는
우리 스냅샷 이력의 차분으로 만든다 → **스냅샷 간격이 곧 추세의 해상도**다.

이 간격이 측정 사이클과 어긋나면 추세와 지표가 다른 시간축에 놓여, 패널 보정 델타를
"수요가 늘어서" 로 해석해도 되는지가 불분명해진다. 그래서 같은 슬롯에 고정했다 —
`docs/PERIODIC_OPERATIONS_PLAN.md` 의 Cycle C(**매월 1일 03:00**).

| | |
|---|---|
| 실행 | `pipeline/tools/refresh_demand_snapshots.sh [slug ...]` |
| 대상 | `pipeline/demand_snapshot_brands.txt` (활성 브랜드만 — 아래 참고) |
| 스케줄 | `pipeline/launchd/com.clinicauto.demand-snapshot.plist` (매월 1일 03:00) |
| 로그 | `~/Library/Logs/FirstAnswer/demand-snapshot.{out,err}.log` |
| 해제 | `launchctl unload -w ~/Library/LaunchAgents/com.clinicauto.demand-snapshot.plist` |

- **활성 브랜드만 돈다.** 추세는 반복 측정하는 브랜드에서만 의미가 있다. 한 번 찍고
  끝나는 `prospect_*` 179곳까지 매월 긁으면 쓰지도 않을 이력만 쌓이고 호출만 는다.
- **첫 회차에는 추세가 없다.** 스냅샷 2개 + `--min-gap-days`(기본 21일) 이상의 간격이
  필요하다. 월 1회 주기면 두 번째 회차부터 추세가 붙는다. 그전까지 02 는 추세 가중
  없이 동작한다(비파괴).
- `RunAtLoad` 는 일부러 껐다 — 로드할 때마다 스냅샷이 찍히면 이력에 의도치 않은 점이
  생겨 간격이 흐트러진다.

## 전문가 미팅 한 줄

"전후 비교엔 통제군이 없다는 지적에 대해, 저희는 아무 조치도 하지 않는 비고객
레퍼런스 패널을 같은 날 같은 모델로 재측정해 엔진 자체 변동을 차감하는 DiD 를
제품 파이프라인에 상시 탑재했고, 패널이 없는 구간은 '미보정'을 화면에 명시합니다."
