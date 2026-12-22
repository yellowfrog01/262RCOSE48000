# Blog Audit 모듈 — 결정적 수집기 + 결정적 판정기 (조건부, 3-C)

> Tech Audit 이 블로그를 감지하면 실행한다. 블로그를 크롤해 **발행 빈도·평균 길이·
> 키워드 커버리지·중복 콘텐츠·H1/meta·내부링크 그래프**를 계측(수집기)하고, Blog
> Audit 판정기가 고정 임계값으로 OK/경고/문제를 판정해 보고서(.md)를 쓴다.

## 아키텍처 (수집 ↔ 판단 분리)

```
 블로그 URL
   (--blog-url → tech_audit blog_discovery → brand_config.site.blog_url)
        │
        ▼  [blog_audit/collect.py]  ← 사람 또는 tech_audit --auto-blog (수집 = 결정적)
  피드 우선 크롤(RSS/Atom·WP REST) → 글 HTML fetch → trafilatura 본문 추출 → 메트릭
        │
        ▼
  brands/<slug>/blog_audit/
        ├─ blog_audit_<날짜>.json   (기계용 raw — 빈도/길이/커버리지/중복/링크그래프)
        └─ posts/                    (글 raw HTML 캡처, gitignore)
        │
        ▼  [blog_audit/judge.py]  ← 결정적 임계값 판정(LLM 호출 0)
  OK/경고/문제 판정 + 우선순위 권장조치
        │
        ▼
  brands/<slug>/blog_audit/blog_audit_<날짜>.md
```

## 크롤 전략 (플랫폼 무관, 피드 우선)

1. **WordPress REST API** (`/wp-json/wp/v2/posts`) — 본문까지 클린 JSON (가능 시).
2. **RSS/Atom 피드** — 최근 글 URL·pubDate·title 을 XML 파싱(가장 신뢰도 높음).
   - tistory `/rss`, wordpress `/feed/`, naver `rss.blog.naver.com/<id>.xml`, head 의 `<link rel=alternate>`.
3. **인덱스 HTML 링크 스캔** — 피드가 없을 때 폴백.

본문은 **trafilatura** 로 추출(없으면 lxml 텍스트밀도 폴백). 네이버 블로그는 본문이
iframe/JS 라 정적 추출이 RSS summary 에 의존 — 길이/중복 판정이 과소평가될 수 있고,
이 한계는 `crawl_notes` 에 기록되어 Agent 보고서에 반영된다.

## 메트릭 (결정적)

- **빈도**: posts/week, median gap, 최근글 경과일 (RSS/WP 날짜 기반)
- **길이**: 평균/중앙/min/max 문자수
- **키워드 커버리지**: brand_config 의 brand_keywords + 경쟁사명 + product_category 가
  각각 등장하는 글 수(글 단위 containment) → coverage %
- **중복**: 완전중복(SHA-256) + near-dup(difflib ratio ≥ 임계)
- **H1 패턴**: 글당 H1 0/1/다수 분포 + title 일치
- **meta**: 글당 meta description 유무·title 길이
- **내부링크 그래프**: 글 간 같은 호스트 링크 → in/out degree + orphan

## 셋업·실행

```bash
pip install -r blog_audit/requirements.txt   # requests, lxml, trafilatura
# 블로그 URL 직접
PYTHONPATH=. python3 -m blog_audit.collect --brand brands/<slug>/brand_config.json --blog-url https://blog.naver.com/<id>
# tech_audit 의 blog_discovery 에서 자동 해석
PYTHONPATH=. python3 -m blog_audit.collect --brand brands/<slug>/brand_config.json
# tech_audit 에서 체이닝
PYTHONPATH=. python3 -m tech_audit.collect --brand ... --auto-blog
```
수집 후 결정적 판정기를 실행한다.

```bash
PYTHONPATH=. python3 -m blog_audit.judge --input brands/<slug>/blog_audit/blog_audit_<날짜>.json
```

## 산출물·git
- `blog_audit_<날짜>.json` / `.md` → **커밋 대상**.
- `blog_audit/posts/` (글 raw HTML) → `.gitignore` 제외.
- raw JSON 에는 `posts[]` 요약(메타)만 싣고 본문 text 는 싣지 않는다(용량/PII).
- 각 실행은 초·마이크로초가 포함된 파일명으로 저장되어 같은 날 재시도도 덮어쓰지 않는다.

## 하지 않는 것
- 새 글 작성/발행 ❌ (Blog Content Agent)
- 키워드 검색량/난이도 검증 ❌ (커버리지만)
- 크롤 외 사이트 수정 ❌
