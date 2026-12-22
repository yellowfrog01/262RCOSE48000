#!/usr/bin/env python3
"""Patch history snapshot card metrics from a reclassified parsed_results.csv.

The trend chart reads history/<timestamp>/snapshot.json, while snapshot pages
read history/<timestamp>/dashboard/category_cards.csv and summary.json. After a
classification criteria change, this keeps all three surfaces on the same
metric definition without re-running the original audit.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import shutil
from datetime import datetime
from pathlib import Path
from typing import Dict, List


CARD_FIELDS = [
    "category_code", "category", "total_rows",
    "primary_metric_label", "primary_metric_value",
    "primary_metric_count", "primary_metric_denom",
    "secondary_metric_label", "secondary_metric_value",
    "secondary_metric_count", "secondary_metric_denom",
    "extra_metric_label", "extra_metric_value",
    "clarification_count", "off_topic_count",
    "effective_denom",
    "effective_primary_count", "effective_primary_value",
    "effective_secondary_count", "effective_secondary_value",
    "explain",
]


def load_aggregator():
    root = Path(__file__).resolve().parents[1]
    mod_path = root / "05_aggregate_dashboard.py"
    spec = importlib.util.spec_from_file_location("aggregate_dashboard", mod_path)
    if not spec or not spec.loader:
        raise RuntimeError(f"cannot load {mod_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def backup(path: Path) -> None:
    if not path.exists():
        return
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    shutil.copy2(path, path.with_suffix(path.suffix + f".cards_bak_{ts}"))


def snapshot_card(card: Dict) -> Dict:
    return {
        "category_code": card.get("category_code", ""),
        "primary_metric_value": float(card.get("primary_metric_value") or 0),
        "primary_metric_count": int(card.get("primary_metric_count") or 0),
        "effective_primary_value": float(card.get("effective_primary_value") or 0),
        "effective_primary_count": int(card.get("effective_primary_count") or 0),
        "effective_denom": int(card.get("effective_denom") or 0),
        "secondary_metric_value": float(card.get("secondary_metric_value") or 0),
        "extra_metric_value": str(card.get("extra_metric_value") or ""),
    }


def update_summary(summary: Dict, cards: List[Dict]) -> None:
    by_code = {card["category_code"]: card for card in cards}
    summary["category_cards"] = cards
    for key, code in [
        ("neutral", "NEUTRAL"),
        ("brand_only", "BRAND_ONLY"),
        ("comp_only", "COMP_ONLY"),
        ("h2h", "H2H"),
    ]:
        if code in by_code:
            summary[key] = by_code[code]


def write_json(path: Path, data: Dict) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--history-dir", required=True, help="brands/.../results/history/<timestamp>")
    parser.add_argument("--parsed", required=True, help="reclassified parsed_results.csv")
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()

    agg = load_aggregator()
    rows = agg.load_parsed_results(args.parsed)
    cards = agg.aggregate_by_prompt_type(rows)
    history_dir = Path(args.history_dir)
    dashboard_dir = history_dir / "dashboard"

    print(f"{history_dir}")
    for card in cards:
        if card["category_code"] == "BRAND_ONLY":
            print(
                "BRAND_ONLY",
                f"{card['primary_metric_value']}%",
                f"{card['primary_metric_count']}/{card['primary_metric_denom']}",
                "effective",
                f"{card['effective_primary_value']}%",
                f"{card['effective_primary_count']}/{card['effective_denom']}",
            )

    if not args.write:
        print("dry-run only; pass --write to patch files")
        return 0

    snapshot_path = history_dir / "snapshot.json"
    if snapshot_path.exists():
        backup(snapshot_path)
        snap = json.loads(snapshot_path.read_text(encoding="utf-8"))
        snap["category_cards"] = [snapshot_card(card) for card in cards]
        if isinstance(snap.get("summary"), dict):
            update_summary(snap["summary"], cards)
        write_json(snapshot_path, snap)
        print(f"patched {snapshot_path}")

    for csv_name in ["category_cards.csv", "by_prompt_type.csv"]:
        csv_path = dashboard_dir / csv_name
        if csv_path.exists():
            backup(csv_path)
            agg.write_csv(str(csv_path), cards, CARD_FIELDS)
            print(f"patched {csv_path}")

    summary_path = dashboard_dir / "summary.json"
    if summary_path.exists():
        backup(summary_path)
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        update_summary(summary, cards)
        write_json(summary_path, summary)
        print(f"patched {summary_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
