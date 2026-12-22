"""promptgen — 02_generate_prompts.py(GEO 진단셋 생성기)의 구현 모듈 묶음.

02_generate_prompts.py 는 CLI 엔트리포인트(main/cli_main)로 남고, 나머지 구현은
책임별로 여기 나뉘어 있다. 02 는 아래 모듈의 모든 이름을 재노출하므로
`mod02.<이름>` 으로 접근하던 기존 코드·테스트는 그대로 동작한다.

의존 방향(아래로만 import, 순환 없음):
    settings      모델·버전·출력 스키마·카테고리 목표/라벨·NEUTRAL 각도·페르소나/지역·길이/배치 상수
    fewshots      few-shot·anti-example 뱅크와 GEN_TEMPLATE
    brand_inputs  brand_config 해석(설정·목표·경쟁사·토큰), 인사이트/프로필 블록, 정규화·중복 제거
    runtime       call_llm·GenerationBudget·오류 클래스·실행 상태(GEN_*)·실패/인보케이션 원장·원자적 JSON 기록
    language      언어 테이블·언어 혼합/셀 배분기·언어별 규칙·다국어 태그·언어 인지 품질 필터
    signals       Stage 1 신호 추출(keywords/리뷰/문의/실수요/전환/소셜) + 수요·구매근접 가중
    trend_vocab   추세·실검색량 접지, 가중 배분, barrier, 리뷰 어휘, 불만/전환 힌트 블록
    generation    배치 생성(generate_batch)·브랜드 규칙 필터·mention 규칙·make_row·한국어 뜻·현지화
    report        품질 리포트(build_prompt_quality_report)
    artifacts     완전성 검증·입력 해시 캐시·스테이징·원자적 발행

테스트 patch 지점:
  · LLM 호출을 가짜로 바꿀 때는 `promptgen.runtime.call_llm` 을 patch 한다
    (generation 은 `_runtime.call_llm(...)` 으로 매번 이 모듈 속성을 조회한다).
  · 실행 상태 GEN_BUDGET/GEN_FAILURE_REPORT/GEN_INVOCATION_* 는 `promptgen.runtime` 에 쓴다.
"""

import os as _os
import sys as _sys

# language 가 common.registry 를 import 하므로 레포 루트가 sys.path 에 있어야 한다.
# 02 가 먼저 넣지만, promptgen 을 직접 import 하는 경우를 위해 같은 가드를 둔다(중복 삽입 없음).
_REPO_ROOT = _os.path.dirname(_os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
if _REPO_ROOT not in _sys.path:
    _sys.path.insert(0, _REPO_ROOT)
