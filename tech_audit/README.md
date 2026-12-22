# Tech Audit 모듈 — 결정적 수집기 + 결정적 판정기

> 고객사 사이트의 **기술 인프라**(HTTPS·보안헤더·robots·sitemap·llms.txt·canonical·
> JSON-LD·hreflang·meta·OG·alt)를 정적으로 점검한다. 수집기가 사실을 긁어 raw JSON 을
> 떨구고, 고정 임계값 판정기가 OK/경고/문제를 판정해 보고서(.md)를 쓴다.

## 아키텍처 (수집 ↔ 판단 분리)

```
 고객사 site URL
   (Intake JSON fields.url 1순위 → brand_config.site → --url)
        │
        ▼  [tech_audit/collect.py]  ← 사람이 실행 (수집 = 결정적 코드, LLM 호출 0)
  requests + lxml 로 호스트/페이지 체크 (36+ 항목)
        │
        ▼
  brands/<slug>/tech_audit/
        ├─ tech_audit_<날짜>.json   (기계용 raw — 항목별 status + observed)
        └─ pages/                    (페이지 raw HTML 캡처, gitignore)
        │
        ▼  [tech_audit/judge.py]  ← 공개된 임계값을 적용하는 결정적 판정(LLM 호출 0)
  OK/경고/문제 판정 + 우선순위 권장조치
        │
        ▼
  brands/<slug>/tech_audit/tech_audit_<날짜>.md   (사람·downstream 인계용)
```

- **왜 분리?** fetch/파싱과 verdict 규칙의 책임을 나눠 원자료를 보존하면서도 판정은 재현 가능하게 한다.
- **수집기와 판정기 모두 LLM 호출이 없어 API 키 없이 동작**한다.

## 점검 항목 (36+)

- **보안/전송**: https, http→https 리다이렉트, HSTS, CSP, X-Frame-Options, X-Content-Type-Options,
  Referrer-Policy, Permissions-Policy, Server 버전노출, 쿠키 플래그
- **크롤가능성/AI 발견성**: robots.txt(+전면차단·sitemap 명시), sitemap.xml(+유효성·index 재귀),
  AI 검색 crawler별 robots 접근(OAI-SearchBot·ChatGPT-User·ClaudeBot·PerplexityBot),
  llms.txt, favicon
- **페이지별(샘플)**: title, meta description, canonical, h1 수, OG, twitter card, JSON-LD(존재·유효·타입),
  hreflang(+x-default), viewport, charset, html lang, 이미지 alt 커버리지, mixed content, noindex,
  응답상태/리다이렉트, HTML 크기

기본 페이지 샘플은 sitemap 을 경로 토큰으로 분류해
**메인/PDP/카테고리/게시판/콘텐츠/정책/기타**에서 타입별로 뽑고,
템플릿 시그니처(말단 숫자 ID 제거)로 디둡한다. 이미 수집한 홈페이지 링크도 항상 합쳐
sitemap 에 빠진 섹션을 보완한다.

- `representative`: 타입별 템플릿 표본. `TECH_SAMPLE_PER_TYPE`과
  `TECH_MAX_PAGES` 상한이 적용된다.
- `full`: 모든 적격 후보를 고려하지만 호출자가 `max_pages`를 반드시 명시해야 한다.
  산출물에는 무제한 전체 크롤로 오해하지 않도록 `capped_full`로 기록된다.
- 범위 요약에는 발견/적격/실제 점검 URL 수, 타입별 수, robots 제외 수,
  상한에 의한 잘림 여부가 포함된다.

## 1회 셋업

```bash
cd <repo>
pip install -r tech_audit/requirements.txt   # requests, lxml (보통 이미 설치됨)
```
설정값은 `pipeline/config.py` 에서 읽되, 없으면 안전 기본값으로 동작한다
(`HTTP_TIMEOUT_S`, `TECH_MAX_PAGES`, `*_PATH_TOKENS`, `SECURITY_HEADERS` 등 — `config.sample.py` 참고).

## 실행

```bash
# URL 자동 해석 (Intake JSON fields.url → brand_config.site → --url 순)
PYTHONPATH=. python3 -m tech_audit.collect --brand brands/<slug>/brand_config.json

# URL 직접 지정 (Intake 전이거나 config 미설정)
PYTHONPATH=. python3 -m tech_audit.collect --brand brands/<slug>/brand_config.json --url https://site.com

# 입력 해석 + 샘플 플랜만 (페이지 체크/저장 생략)
PYTHONPATH=. python3 -m tech_audit.collect --brand ... --dry-run

# 블로그 감지 시 blog_audit 자동 체인
PYTHONPATH=. python3 -m tech_audit.collect --brand ... --auto-blog

# sitemap/홈 링크에서 발견한 모든 적격 URL을 최대 300개까지 상세 점검
# (산출물에는 오해를 막기 위해 capped_full로 기록)
PYTHONPATH=. python3 -m tech_audit.collect --brand ... --crawl-mode full --max-pages 300
```

수집 후 결정적 판정기를 실행한다.

```bash
PYTHONPATH=. python3 -m tech_audit.judge --input brands/<slug>/tech_audit/tech_audit_<날짜>.json
```

## 입력: brand_config.json 의 `site` 블록 (선택)

Intake JSON 이 1순위라 보통 불필요하지만, Intake 전에 돌리려면:
```json
"site": {
  "url": "https://brand.example.com",
  "platform": "cafe24|shopify|smartstore|wordpress|self-hosted|unknown",
  "blog_url": "https://blog.brand.example.com",
  "extra_urls": ["https://.../products/123"],
  "audit_mode": "representative|full",
  "audit_max_pages": 300
}
```

`full`을 설정할 때는 `audit_max_pages`를 함께 지정해야 한다. 기본
`representative`는 메인과 6개 하위 유형에서 최대 19페이지를 상세 점검하며,
raw JSON의 `sample_coverage`에 발견/적격/점검/제외 수를 기록한다.

## 산출물·git
- `tech_audit_<날짜>.json` / `.md` → **커밋 대상**(보고용 산출물).
- `tech_audit/pages/` (페이지 raw HTML 캡처) → `.gitignore` 제외.
- 각 실행은 초·마이크로초가 포함된 파일명으로 저장되어 같은 날 재시도도 덮어쓰지 않는다.

## 하지 않는 것
- 사이트 직접 수정/배포 ❌ (Cafe24/Codebase Agent)
- Lighthouse·성능 점수·JS 렌더링 ❌ (정적 체크만)
- 블로그 콘텐츠 진단 ❌ → 감지만 하고 Blog Audit(3-C) 에 넘김
