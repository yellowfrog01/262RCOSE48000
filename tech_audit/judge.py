"""Deterministic Tech Audit verdicts.

The collector owns observations. This module applies the published thresholds
without an LLM and writes the same Markdown artifact consumed by report-agent.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import tempfile
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional


VERDICT_VERSION = "tech-verdict-v2"
LABELS = {"ok": "OK", "warning": "경고", "problem": "문제", "error": "측정실패", "na": "해당없음"}
MARKS = {"ok": "[OK]", "warning": "[WARN]", "problem": "[PROBLEM]", "error": "[ERROR]", "na": "[N/A]"}


@dataclass(frozen=True)
class Verdict:
    check_id: str
    category: str
    level: str
    evidence: str
    action: str = ""
    owner: str = "Codebase/CMS 담당"
    url: str = ""


def _bool(obs: Dict[str, Any], key: str) -> bool:
    return bool(obs.get(key))


def _number(obs: Dict[str, Any], key: str) -> Optional[float]:
    try:
        value = obs.get(key)
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _compact(value: Any, limit: int = 220) -> str:
    text = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return text if len(text) <= limit else text[: limit - 3] + "..."


def _base_level(check: Dict[str, Any]) -> Optional[str]:
    status = str(check.get("status") or "").lower()
    cid = str(check.get("id") or "")
    observed = check.get("observed") if isinstance(check.get("observed"), dict) else {}
    # These are successfully observed syntax failures, not transport/measurement errors.
    if cid == "sitemap_valid_xml" and observed.get("valid_xml") is False:
        return None
    if cid == "jsonld_valid" and bool(observed.get("parse_errors")):
        return None
    if status in {"error", "skipped_robots"}:
        return "error"
    return None


def evaluate_check(check: Dict[str, Any], page_type: str = "") -> Verdict:
    cid = str(check.get("id") or "unknown")
    category = str(check.get("category") or "other")
    obs = check.get("observed") if isinstance(check.get("observed"), dict) else {}
    status = str(check.get("status") or "")
    url = str(check.get("target_url") or "")
    base = _base_level(check)
    if base:
        return Verdict(cid, category, base, _compact(obs), "수집 오류를 확인한 뒤 다시 측정", url=url)

    level, action = "ok", ""
    present = _bool(obs, "present")

    if cid == "https_enabled":
        level = "ok" if _bool(obs, "https") and obs.get("status_code") == 200 else "problem"
        action = "HTTPS 정상 응답을 구성"
    elif cid == "http_to_https_redirect":
        level = "ok" if _bool(obs, "redirects_to_https") else "problem"
        action = "HTTP 요청을 HTTPS로 영구 리다이렉트"
    elif cid == "hsts":
        max_age = _number(obs, "max_age") or 0
        level = "ok" if present and max_age >= 31536000 and _bool(obs, "include_subdomains") else ("warning" if present else "problem")
        action = "HSTS max-age를 1년 이상으로 설정하고 includeSubDomains 검토"
    elif cid == "csp":
        level = "ok" if present and not _bool(obs, "has_unsafe_inline") else ("warning" if present else "problem")
        action = "Content-Security-Policy를 적용하고 unsafe-inline 축소"
    elif cid in {"x_frame_options", "x_content_type_options"}:
        level = "ok" if present else "problem"
        action = "보안 응답 헤더 추가"
    elif cid in {"referrer_policy", "permissions_policy"}:
        level = "ok" if present else "warning"
        action = "권장 보안 응답 헤더 추가"
    elif cid == "server_header_leak":
        level = "warning" if obs.get("version_leaks") else "ok"
        action = "Server/X-Powered-By 버전 정보 제거"
    elif cid == "cookie_flags":
        if not _bool(obs, "has_set_cookie"):
            level = "na"
        else:
            flags = sum(bool(obs.get(k)) for k in ("secure", "httponly", "samesite"))
            level = "ok" if flags == 3 else ("problem" if flags == 0 else "warning")
            action = "쿠키에 Secure, HttpOnly, SameSite 속성 적용"
    elif cid == "robots_present":
        level = "ok" if present else "warning"
        action = "robots.txt를 명시적으로 제공"
    elif cid == "robots_blocks_all":
        level = "problem" if _bool(obs, "blocks_all") else "ok"
        action = "의도하지 않은 전체 크롤 차단 해제"
    elif cid == "robots_lists_sitemap":
        level = "ok" if _bool(obs, "lists_sitemap") else "warning"
        action = "robots.txt에 sitemap 위치 추가"
    elif cid == "ai_search_crawler_access":
        agents = obs.get("agents") or []
        blocked = obs.get("blocked_all_agents") or []
        partial = obs.get("partial_restriction_agents") or []
        if agents and len(blocked) >= len(agents):
            level = "problem"
        elif blocked or partial:
            level = "warning"
        else:
            level = "ok"
        action = "AI 검색 crawler별 robots 규칙을 검토하고 핵심 콘텐츠 접근 허용"
    elif cid == "ai_crawler_purpose_policy":
        purposes = obs.get("purposes") or {}
        search = purposes.get("search_index") or {}
        fetch = purposes.get("realtime_fetch") or {}
        training = purposes.get("training") or {}
        citation_blocked = bool(search.get("all_blocked")) or bool(
            fetch.get("all_blocked")
        )
        citation_restricted = bool(
            (search.get("blocked_all_agents") or [])
            or (search.get("partial_restriction_agents") or [])
            or (fetch.get("blocked_all_agents") or [])
            or (fetch.get("partial_restriction_agents") or [])
        )
        if citation_blocked:
            level = "problem"
            action = "검색 색인·실시간 fetch용 AI 크롤러 차단 해제 (인용 유입 자체가 죽는다)"
        elif citation_restricted:
            level = "warning"
            action = "검색 색인·fetch용 AI 크롤러의 부분 제한 규칙 검토"
        elif training.get("all_blocked"):
            level = "warning"
            action = "학습용 크롤러 전면 차단은 미래 모델의 브랜드 인지(LLMO) 손실 — 의도한 전략인지 확인"
        else:
            level = "ok"
    elif cid == "soft_404":
        code = int(_number(obs, "status_code") or 0)
        if _bool(obs, "returns_not_found"):
            level = "ok"
        elif code == 200:
            level = "problem"
            action = "없는 경로에 200 응답(soft-404) 수정 — 색인 예산 낭비와 오류 페이지 색인 유발"
        else:
            level = "warning"
            action = "없는 경로의 응답 코드를 404/410으로 정리"
    elif cid == "visible_text_volume":
        chars = int(_number(obs, "chars") or 0)
        if _bool(obs, "skipped_non_html"):
            level = "na"
        elif chars < 150:
            level = "problem"
            action = "JS 없이 받은 HTML에 본문이 거의 없음(CSR 의심) — SSR/SSG/프리렌더 적용"
        elif chars < 400:
            level = "warning"
            action = "크롤러가 읽는 본문 텍스트가 적음 — SSR 노출 범위 확대 검토"
        else:
            level = "ok"
    elif cid == "sitemap_detail_coverage":
        if not _bool(obs, "sitemap_present"):
            level = "na"
        elif (
            int(_number(obs, "homepage_linked_pdp_count") or 0) > 0
            and int(_number(obs, "sitemap_pdp_count") or 0) == 0
            and not _bool(obs, "sitemap_discovery_truncated")
        ):
            level = "warning"
            action = "홈에서 링크되는 상세(PDP) 페이지가 sitemap에 없음 — 상세 페이지 전체를 sitemap에 포함"
        else:
            level = "ok"
    elif cid == "sitemap_size_limit":
        if not _bool(obs, "present"):
            level = "na"
        elif _bool(obs, "approaching_limit"):
            level = "warning"
            action = "단일 sitemap 문서가 5만 URL 한도에 접근 — sitemap index로 샤딩"
        else:
            level = "ok"
    elif cid == "jsonld_org_identity":
        pages = int(_number(obs, "pages_with_organization") or 0)
        distinct = obs.get("distinct_ids") or []
        missing = int(_number(obs, "pages_missing_id_count") or 0)
        if pages < 2:
            level = "na" if status == "not_present" else "ok"
        elif len(distinct) > 1 or (not distinct and missing >= 2):
            level = "warning"
            action = "Organization @id를 사이트 전역 단일 값으로 통일 (페이지별 재선언은 엔티티 분열)"
        else:
            level = "ok"
    elif cid == "sitemap_present":
        level = "ok" if present else "problem"
        action = "유효한 sitemap.xml 제공"
    elif cid == "sitemap_valid_xml":
        level = "ok" if _bool(obs, "valid_xml") else ("na" if status == "not_present" else "problem")
        action = "sitemap XML 형식 수정"
    elif cid == "sitemap_index_resolves":
        if not _bool(obs, "is_index"):
            level = "na"
        elif int(_number(obs, "confirmed_failure_count") or 0) > 0:
            level = "problem"
        else:
            level = (
                "ok"
                if str(obs.get("resolution_status") or "") == "observed"
                and (_number(obs, "child_urls_found") or 0) > 0
                else "problem"
            )
        action = "sitemap index의 하위 sitemap 접근성 수정"
    elif cid in {"llms_txt_present", "favicon_present"}:
        level = "ok" if present else "warning"
        action = "AI/브랜드 발견성 보조 파일 제공"
    elif cid == "response_status":
        code = int(_number(obs, "status_code") or 0)
        level = "ok" if 200 <= code < 400 else "problem"
        action = "페이지 HTTP 응답 오류 수정"
    elif cid == "title_present":
        length = _number(obs, "length") or 0
        level = "problem" if not present else ("ok" if 10 <= length <= 60 else "warning")
        action = "고유 title을 10~60자로 작성"
    elif cid == "meta_description_present":
        length = _number(obs, "length") or 0
        level = "problem" if not present else ("ok" if 50 <= length <= 160 else "warning")
        action = "고유 meta description을 50~160자로 작성"
    elif cid == "canonical_present":
        level = "warning" if not present or obs.get("self_referential") is False else "ok"
        action = "의도에 맞는 canonical URL 지정"
    elif cid == "h1_count":
        level = "ok" if int(_number(obs, "count") or 0) == 1 else "warning"
        action = "페이지의 대표 H1을 하나로 정리"
    elif cid == "og_tags":
        level = "ok" if _bool(obs, "has_title") and _bool(obs, "has_image") else ("warning" if present else "problem")
        action = "og:title과 og:image를 포함한 Open Graph 메타 추가"
    elif cid == "jsonld_present":
        level = "ok" if present else ("problem" if page_type == "pdp" else "warning")
        action = "페이지 유형에 맞는 JSON-LD 추가"
    elif cid == "jsonld_valid":
        errors = obs.get("parse_errors") or []
        level = "problem" if errors else ("na" if status == "not_present" else "ok")
        action = "JSON-LD 구문 오류 수정"
    elif cid == "jsonld_types":
        if page_type == "pdp":
            level = "ok" if _bool(obs, "has_product") else "problem"
            action = "PDP에 Product 구조화데이터 추가"
        else:
            level = "ok" if obs.get("types") else "na"
    elif cid == "hreflang_present":
        level = "na" if not present else ("ok" if _bool(obs, "has_x_default") else "warning")
        action = "다국어 페이지에 x-default hreflang 추가"
    elif cid in {"viewport_meta", "charset_declared", "html_lang"}:
        level = "ok" if present else "warning"
        action = "기본 문서 메타데이터 추가"
    elif cid == "images_alt_coverage":
        coverage = _number(obs, "coverage_pct")
        if coverage is None:
            level = "na"
        else:
            level = "ok" if coverage >= 90 else ("warning" if coverage >= 50 else "problem")
            action = "정보성 이미지의 alt 텍스트 보강"
    elif cid == "mixed_content":
        level = "ok" if int(_number(obs, "insecure_count") or 0) == 0 else "problem"
        action = "HTTPS 페이지의 HTTP 리소스 제거"
    elif cid == "noindex_meta":
        level = "problem" if _bool(obs, "noindex") else "ok"
        action = "의도하지 않은 noindex 제거"
    elif status == "not_present":
        level = "warning"

    if level in {"warning", "problem"} and not action:
        action = "관련 메타데이터와 설정 보강"
    return Verdict(cid, category, level, _compact(obs), action if level in {"warning", "problem"} else "", url=url)


def evaluate(data: Dict[str, Any]) -> List[Verdict]:
    verdicts = [evaluate_check(check) for check in data.get("host_checks") or []]
    for page in data.get("sampled_pages") or []:
        page_type = str(page.get("page_type") or "")
        for check in page.get("checks") or []:
            verdicts.append(evaluate_check(check, page_type=page_type))
    return verdicts



# warning이어도 GEO(AI 검색 가시성) 레버리지가 커서 P2(개선 권장)에 묻히면 안 되는 체크.
# dashboard/lib/site-audit/judge-tech.ts의 TECH_GEO_WARNING_P1과 동일하게 유지할 것.
_GEO_WARNING_P1 = {
    "llms_txt_present", "ai_search_crawler_access", "jsonld_present",
    "jsonld_types", "robots_lists_sitemap", "ai_crawler_purpose_policy",
    "sitemap_detail_coverage", "jsonld_org_identity",
}


def _priority(verdict: Verdict) -> str:
    if verdict.level == "problem" and verdict.check_id in {
        "https_enabled", "http_to_https_redirect", "robots_blocks_all",
        "ai_search_crawler_access", "response_status", "noindex_meta",
        "mixed_content", "ai_crawler_purpose_policy", "visible_text_volume",
    }:
        return "P0"
    if verdict.level == "problem":
        return "P1"
    if verdict.level == "warning" and verdict.check_id in _GEO_WARNING_P1:
        return "P1"
    return "P2"


def render_markdown(data: Dict[str, Any], verdicts: Iterable[Verdict], input_hash: str) -> str:
    rows = list(verdicts)
    counts = Counter(v.level for v in rows)
    inputs = data.get("inputs") or {}
    coverage = data.get("sample_coverage") or {}
    coverage_mode = str(coverage.get("mode") or "unknown")
    discovered = coverage.get("discovered_url_count")
    eligible = coverage.get("eligible_url_count")
    sampled = coverage.get("sampled_page_count")
    generated = str(data.get("generated_at") or "")[:10]
    lines = [
        f"# Tech Audit - {data.get('brand_name') or data.get('brand_slug') or ''} ({generated})",
        f"- 대상: {inputs.get('site_url') or ''} (platform: {inputs.get('platform') or 'unknown'}, 입력출처: {inputs.get('url_source') or 'unknown'})",
        f"- 판정기: {VERDICT_VERSION} / input_sha256: `{input_hash}`",
        "- 범위: 정적 인프라 체크 (Lighthouse/JS 렌더 제외)",
        (
            f"- 페이지 범위: {coverage_mode} / 발견 {discovered if discovered is not None else '?'}개"
            f" / 적격 {eligible if eligible is not None else '?'}개"
            f" / 상세 점검 {sampled if sampled is not None else len(data.get('sampled_pages') or [])}개"
        ),
        (
            "- 해석: 페이지 유형별 대표 표본이며 전체 하위 페이지 상세 검사가 아님"
            if coverage_mode == "representative"
            else "- 해석: 발견 URL 중 설정 상한 안의 적격 페이지를 상세 검사"
        ),
        "",
        "## 요약",
        f"- OK {counts['ok']} / 경고 {counts['warning']} / 문제 {counts['problem']} / 측정실패 {counts['error']} / 해당없음 {counts['na']}",
        "",
        "## 우선순위 권장조치",
    ]
    actionable = [v for v in rows if v.level in {"problem", "warning"}]
    for priority in ("P0", "P1", "P2"):
        lines.append(f"### {priority}")
        selected = [v for v in actionable if _priority(v) == priority]
        if not selected:
            lines.append("- 없음")
        for v in selected:
            lines.append(f"- **{v.check_id}** - 근거: `{v.evidence}` -> 권장: {v.action} -> 담당: {v.owner}")
    lines.extend(["", "## 항목별 상세"])
    grouped: Dict[str, List[Verdict]] = defaultdict(list)
    for verdict in rows:
        grouped[verdict.category].append(verdict)
    for category, items in grouped.items():
        lines.append(f"### {category}")
        for v in items:
            suffix = f" ({v.url})" if v.url else ""
            lines.append(f"- {MARKS[v.level]} {v.check_id}{suffix} - {v.evidence}")
    blog = data.get("blog_discovery") or {}
    lines.extend(["", "## 블로그"])
    if blog.get("found"):
        targets = blog.get("blog_targets") or []
        lines.append(f"- 감지됨: {targets[0].get('url') if targets else ''} -> Blog Audit 대상")
    else:
        lines.append("- 감지되지 않음")
    lines.extend([
        "",
        "## 측정 불가 항목 (등록 권장)",
        "- Bing Webmaster Tools 등록 여부는 정적 수집으로 확인 불가 — ChatGPT 검색과 Copilot은 Bing 색인에 의존하므로 미등록이면 등록 권장 (GSC 원클릭 임포트 지원)",
        "- IndexNow 연동 여부는 확인 불가 — 신규/갱신 페이지 색인 가속에 Bing·Naver 계열이 소비",
        "- 네이버 서치어드바이저 등록 여부는 확인 불가 — 한국 시장 대상이면 등록 필수",
        "",
        "## 하지 않은 것 / 한계",
        "- 정적 수집만 사용했으며 JS 렌더링과 Core Web Vitals는 포함하지 않음",
        "- sitemap/홈 링크로 발견되지 않은 고립 URL은 범위에 포함되지 않을 수 있음",
        "- 수집 status=error/skipped_robots는 사이트 문제와 분리해 측정실패로 표시",
        "- 사이트 수정은 수행하지 않음",
        "",
        "## 재측정",
        "- 권장조치 반영 후 **14일 뒤** 같은 명령으로 재수집·재판정해 P0/P1 감소를 확인할 것",
        "- 이 리포트의 요약 카운트(OK/경고/문제)가 기준선이다 — 고치고 끝이 아니라 숫자로 확인해야 완료",
        "",
    ])
    return "\n".join(lines)


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent), text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def run(input_path: str, output_path: str = "") -> str:
    source = Path(input_path)
    raw = source.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    target = Path(output_path) if output_path else source.with_suffix(".md")
    report = render_markdown(data, evaluate(data), hashlib.sha256(raw).hexdigest())
    _atomic_write(target, report)
    print(f"Tech verdict saved: {target}")
    return str(target)


def main() -> None:
    parser = argparse.ArgumentParser(description="Deterministic Tech Audit verdict")
    parser.add_argument("--input", required=True, help="tech_audit_*.json")
    parser.add_argument("--output", default="", help="output Markdown path")
    args = parser.parse_args()
    run(args.input, args.output)


if __name__ == "__main__":
    main()
