"""랭킹 스냅샷 2개 비교 → 변화 감지 (C: 데이터셋 최신·변화감지).

장수령 교수 지적("한 달이면 순위 1등→3등으로 바뀐다")에 대응 — 리프레시 때마다 직전 스냅샷과
비교해 순위 이동·신규 진입·이탈·SoV 변동을 뽑는다. 위클리 리포트의 '이번 주 변한 것' 원료.
순수 함수(무 API·무 네트워크)라 결정적이고 테스트 가능.

입력: 06_brand_ranking.py 산출물(<category>_brand_ranking.json) — 항목 예:
    {"rank": 1, "brand": "리스테린", "hit_count": 41, "share": 27.33, "is_ours": false, ...}

    python3 pipeline/tools/detect_ranking_changes.py <prev.json> <curr.json> [--share-delta 5]
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path


def load_ranking(obj_or_path) -> list:
    """리스트 그대로, 혹은 {ranking|brands|entries|rows: [...]} / 첫 리스트 값에서 랭킹을 뽑는다."""
    if isinstance(obj_or_path, (str, Path)):
        data = json.loads(Path(obj_or_path).read_text(encoding="utf-8"))
    else:
        data = obj_or_path
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for k in ("ranking", "brands", "entries", "rows"):
            if isinstance(data.get(k), list):
                return data[k]
        for v in data.values():
            if isinstance(v, list):
                return v
    return []


def _key(e: dict) -> str:
    return str(e.get("brand", "")).strip().lower()


def detect_changes(prev: list, curr: list, share_delta: float = 5.0) -> list:
    """직전(prev)→현재(curr) 랭킹 변화 목록. 순수 함수. 유의도 높은 순.

    반환 항목 type: new(신규) · rank_up/rank_down(순위 이동) · share_shift(SoV만 변동) · dropped(이탈).
    순위가 그대로고 SoV 변동도 임계 미만이면 '변화 없음'으로 보고 제외한다.
    """
    pv = {_key(e): e for e in prev if _key(e)}
    cu = {_key(e): e for e in curr if _key(e)}
    out: list = []
    for k, e in cu.items():
        cr, cs = e.get("rank"), float(e.get("share") or 0)
        if k not in pv:
            out.append({"type": "new", "brand": e.get("brand"), "rank": cr,
                        "share": cs, "_sev": 100 + cs})
            continue
        p = pv[k]
        pr, ps = p.get("rank"), float(p.get("share") or 0)
        dshare = round(cs - ps, 2)
        drank = (pr - cr) if isinstance(pr, int) and isinstance(cr, int) else 0
        if drank == 0 and abs(dshare) < share_delta:
            continue  # 변화 없음
        out.append({
            "type": "rank_up" if drank > 0 else "rank_down" if drank < 0 else "share_shift",
            "brand": e.get("brand"), "prev_rank": pr, "curr_rank": cr,
            "prev_share": ps, "curr_share": cs, "rank_delta": drank, "share_delta": dshare,
            "_sev": abs(drank) * 10 + abs(dshare),
        })
    for k, p in pv.items():
        if k not in cu:
            out.append({"type": "dropped", "brand": p.get("brand"), "prev_rank": p.get("rank"),
                        "prev_share": float(p.get("share") or 0), "_sev": 50 + float(p.get("share") or 0)})
    out.sort(key=lambda c: -c.get("_sev", 0))
    for c in out:
        c.pop("_sev", None)
    return out


def format_changes(changes: list) -> list:
    """위클리 리포트용 사람이 읽는 줄."""
    lines = []
    for c in changes:
        t, b = c["type"], c.get("brand", "?")
        if t == "new":
            lines.append(f"🆕 {b} 신규 진입 (#{c.get('rank')}, SoV {c.get('share')}%)")
        elif t == "rank_up":
            lines.append(f"▲ {b} {c['prev_rank']}위→{c['curr_rank']}위 상승 (SoV {c['prev_share']}→{c['curr_share']}%)")
        elif t == "rank_down":
            lines.append(f"▼ {b} {c['prev_rank']}위→{c['curr_rank']}위 하락 (SoV {c['prev_share']}→{c['curr_share']}%)")
        elif t == "share_shift":
            lines.append(f"↔ {b} SoV {c['prev_share']}→{c['curr_share']}% ({c['share_delta']:+}%p)")
        elif t == "dropped":
            lines.append(f"✖ {b} 이탈 (직전 #{c.get('prev_rank')})")
    return lines


def main() -> int:
    ap = argparse.ArgumentParser(description="랭킹 스냅샷 변화 감지 (C)")
    ap.add_argument("prev", help="직전 랭킹 json")
    ap.add_argument("curr", help="현재 랭킹 json")
    ap.add_argument("--share-delta", type=float, default=5.0, help="SoV 변동 유의 임계(%p, 기본 5)")
    ap.add_argument("--out", default=None, help="변화 json 저장 경로(선택)")
    a = ap.parse_args()

    prev, curr = load_ranking(a.prev), load_ranking(a.curr)
    changes = detect_changes(prev, curr, a.share_delta)
    if not changes:
        print("변화 없음 (순위·SoV 안정)")
        return 0
    print(f"이번 리프레시 변화 {len(changes)}건:")
    for line in format_changes(changes):
        print("  " + line)
    if a.out:
        # measured_at 스탬프(리프레시 시각) 함께 기록 — 데이터셋 최신성 추적.
        Path(a.out).write_text(json.dumps(
            {"measured_at": datetime.now().isoformat(timespec="seconds"), "changes": changes},
            ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"→ {a.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
