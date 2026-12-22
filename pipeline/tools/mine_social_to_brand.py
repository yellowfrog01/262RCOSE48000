"""브랜드 카테고리 → 최신 소셜 신호 수집 → brands/<slug>/social_intents.json (opt-in).

02_generate_prompts.py 는 이 파일이 있으면 최신 소셜 언어를 NEUTRAL 질문에 태우고,
게시일 기준 신선도(recency)로 가중한다(load_social_intents; 없으면 폴백 → 현 동작 불변).
장수령 교수 '최신성' 요구의 데이터 소스.

수집 소스(전부 무료):
  · 유튜브 — yt-dlp 로 검색 + 한국어 자막(키 불필요). 게시일·조회수 포함.
  · 네이버 — 검색 API(블로그·카페·지식iN). NAVER_CLIENT_ID/NAVER_CLIENT_SECRET 있을 때만.
LLM distill 은 각 항목을 소비자 의도 canonical 문구로 정제(web_search 미사용이라 소액).

    python3 pipeline/tools/mine_social_to_brand.py brands/<slug> [--category "..."] \
        [--max-videos 10] [--yes]

--yes 없으면 dry-run(수집만 보여주고 LLM·기록 안 함, 무비용).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]  # aao-gn/
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))


def _load_brand_cfg(cfg_path: Path) -> dict:
    """brand_config 정본 로더(pipeline/_brandcfg.load_brand_config) — 읽기 전용.

    Supabase env 가 있으면 DB 정본(product_category·competitors 등)을 병합하고, 없으면 파일 그대로.
    이 도구는 brand_config.json 에 쓰지 않는다(산출은 별도 json) — 병합값이 캐시로 역류할 일 없음.
    """
    pdir = str(_ROOT / "pipeline")
    if pdir not in sys.path:
        sys.path.append(pdir)
    from _brandcfg import load_brand_config

    return load_brand_config(str(cfg_path))


def _load_env() -> None:
    """pipeline/.env 를 읽어 아직 없는 환경변수만 주입(네이버 키 등). 외부 의존성 없음."""
    envp = _ROOT / "pipeline" / ".env"
    if not envp.exists():
        return
    for line in envp.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, _, v = line.partition("=")
            os.environ.setdefault(k.strip(), v.strip())


_load_env()

_VTT_TAG = re.compile(r"<[^>]+>")
_TS = re.compile(r"^\d{2}:\d{2}:\d{2}\.\d{3}\s-->")


def _clean_vtt(text: str) -> str:
    """vtt 자막 → 평문(타임스탬프·태그·중복 제거)."""
    lines, seen = [], set()
    for ln in text.splitlines():
        ln = ln.strip()
        if not ln or ln.startswith(("WEBVTT", "Kind:", "Language:")) or _TS.match(ln) or "-->" in ln:
            continue
        ln = _VTT_TAG.sub("", ln).strip()
        if ln and ln not in seen:
            seen.add(ln)
            lines.append(ln)
    return " ".join(lines)


def collect_youtube(category: str, max_videos: int, days: int = 730) -> list[dict]:
    """yt-dlp 로 유튜브 검색 → 상위 영상 메타(게시일·조회수) + 한국어 자막 수집. 키 불필요.

    최신성(장수령 교수 요구): --dateafter 로 오래된 영상 제외(최근 N일). 신선한 정렬은
    load 시 recency 가중이 담당(네이버 sort=date 와 함께 최신 신호를 위로).
    (ytsearchdate 는 이 yt-dlp 버전에서 빈 결과라 ytsearch(관련도)+dateafter 사용.)"""
    items: list[dict] = []
    with tempfile.TemporaryDirectory() as td:
        query = f"ytsearch{max_videos}:{category} 후기 추천 비교"
        try:
            out = subprocess.run(
                ["yt-dlp", query, "--dump-json", "--write-auto-subs", "--write-subs",
                 "--sub-langs", "ko", "--skip-download", "--no-warnings",
                 "--dateafter", f"today-{max(1, int(days))}day",
                 "-o", str(Path(td) / "%(id)s.%(ext)s")],
                capture_output=True, text=True, timeout=240,
            ).stdout
        except Exception as e:
            print(f"  ⚠️ 유튜브 수집 실패: {str(e)[:80]}")
            return items
        for line in out.splitlines():
            try:
                meta = json.loads(line)
            except Exception:
                continue
            vid = meta.get("id")
            title = (meta.get("title") or "").strip()
            transcript = ""
            for f in Path(td).glob(f"{vid}*.vtt"):
                try:
                    transcript = _clean_vtt(f.read_text(encoding="utf-8", errors="ignore"))
                    break
                except Exception:
                    pass
            ud = str(meta.get("upload_date") or "")  # YYYYMMDD
            published_at = f"{ud[0:4]}-{ud[4:6]}-{ud[6:8]}" if len(ud) == 8 else ""
            text = (title + ". " + transcript)[:1200]
            if len(text.strip()) < 8:
                continue
            items.append({
                "text": text,
                "published_at": published_at,
                "member_count": int(meta.get("view_count") or 1),
                "platform": "youtube",
                "url": meta.get("webpage_url", ""),
            })
    return items


def collect_naver(category: str, per: int = 20) -> list[dict]:
    """네이버 검색 API(블로그·카페·지식iN). 키 없으면 빈 목록(무료·공식)."""
    cid = os.environ.get("NAVER_CLIENT_ID")
    sec = os.environ.get("NAVER_CLIENT_SECRET")
    if not (cid and sec):
        return []
    import requests
    items: list[dict] = []
    hdr = {"X-Naver-Client-Id": cid, "X-Naver-Client-Secret": sec}
    for kind in ("blog", "cafearticle", "kin"):
        try:
            r = requests.get(
                f"https://openapi.naver.com/v1/search/{kind}.json",
                params={"query": category, "display": per, "sort": "date"},
                headers=hdr, timeout=15,
            )
            for it in r.json().get("items", []):
                text = re.sub(r"<[^>]+>", "", (it.get("title", "") + ". " + it.get("description", "")))
                pd = it.get("postdate") or ""  # YYYYMMDD (blog)
                published_at = f"{pd[0:4]}-{pd[4:6]}-{pd[6:8]}" if len(pd) == 8 else ""
                if len(text.strip()) >= 8:
                    items.append({"text": text[:800], "published_at": published_at,
                                  "member_count": 1, "platform": f"naver_{kind}", "url": it.get("link", "")})
        except Exception as e:
            print(f"  ⚠️ 네이버 {kind} 실패: {str(e)[:60]}")
    return items


_DISTILL = (
    "다음은 '{cat}' 관련 최신 소셜 게시물(유튜브 자막·블로그·카페) 목록이다. 각 항목에서 "
    "'실제 소비자가 제품을 고르거나 비교할 때 쓰는 의도'를 한국어 canonical 문구 하나로 정제하라. "
    "홍보/사업자/무관 내용은 건너뛰고, 브랜드명은 넣지 마라. "
    "JSON 배열만 출력: [{{\"i\": 항목번호, \"canonical\": \"...\"}}]. 소비자 의도가 없으면 그 항목은 생략.\n\n{body}"
)


def distill(category: str, items: list[dict]) -> list[dict]:
    """수집 항목 → 소비자 의도 canonical(LLM 1회 배치, web_search 미사용=소액). 게시일·조회수 보존."""
    from src.research.providers import make_client
    client = make_client()
    body = "\n".join(f"[{i}] {it['text'][:400]}" for i, it in enumerate(items))
    msg = client.messages.create(
        model="claude-haiku-4-5-20251001", max_tokens=2000,
        messages=[{"role": "user", "content": _DISTILL.format(cat=category, body=body)}],
    )
    raw = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
    m = re.search(r"\[.*\]", raw, re.S)
    if not m:
        return []
    out = []
    for row in json.loads(m.group(0)):
        i = row.get("i")
        canon = str(row.get("canonical") or "").strip()
        if not isinstance(i, int) or not (0 <= i < len(items)) or not canon:
            continue
        src = items[i]
        out.append({"canonical": canon, "member_count": src["member_count"],
                    "published_at": src["published_at"], "platform": src["platform"]})
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="최신 소셜 신호 수집 → social_intents.json")
    ap.add_argument("brand_dir")
    ap.add_argument("--category", default=None)
    ap.add_argument("--max-videos", type=int, default=10)
    ap.add_argument("--days", type=int, default=1095, help="유튜브 최근 N일 이내만(최신성). 기본 1095")
    ap.add_argument("--yes", action="store_true", help="LLM distill + 기록(소액). 없으면 dry-run.")
    a = ap.parse_args()

    bdir = Path(a.brand_dir)
    cfg_path = bdir / "brand_config.json"
    if not cfg_path.exists():
        print(f"✗ brand_config.json 없음: {cfg_path}")
        return 1
    cfg = _load_brand_cfg(cfg_path)
    category = a.category or cfg.get("product_category") or cfg.get("category") or cfg.get("brand_name")
    if not category:
        print("✗ 카테고리 불명. --category 지정."); return 1

    print(f"[수집] '{category}' — 유튜브 검색+자막(최신순, 무료)…", flush=True)
    items = collect_youtube(category, a.max_videos, a.days)
    naver = collect_naver(category)
    if naver:
        print(f"[수집] 네이버 {len(naver)}건")
    items += naver
    print(f"[수집] 총 {len(items)}건 (유튜브 자막·게시일·조회수 + 네이버)")

    if not a.yes:
        print("\n[dry-run] LLM distill·기록 안 함(무비용). 샘플 3건:")
        for it in items[:3]:
            print(f"  · [{it['platform']} {it['published_at']} 조회 {it['member_count']}] {it['text'][:70]}…")
        print(f"\n  실제 실행(소액 LLM): 위 명령에 --yes 추가 → {bdir / 'social_intents.json'}")
        return 0

    if not items:
        print("✗ 수집 0건 — 기록 생략"); return 1
    print(f"[distill] {len(items)}건 → 소비자 의도 canonical(LLM)…", flush=True)
    intents = distill(category, items)
    out = bdir / "social_intents.json"
    out.write_text(json.dumps({"category": category, "intents": intents}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"✓ 소셜 의도 {len(intents)}개 → {out} (신선도 가중은 02 가 로드 시 계산)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
