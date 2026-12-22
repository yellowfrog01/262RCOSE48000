#!/usr/bin/env python3
"""Build prompt-generation customer signal CSVs from raw review/inquiry exports.

Inputs, by default:
  brands/<slug>/customer_signals/raw_reviews.csv|json
  brands/<slug>/customer_signals/raw_inquiries.csv|json

Outputs:
  brands/<slug>/reviews.csv
  brands/<slug>/inquiries.csv

This is intentionally deterministic and API-free. It groups similar customer
signals with simple keyword heuristics, keeps frequency counts, and removes
obvious personal data before the prompt generator sees the text.
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import re
import shutil
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Dict, Iterable, List, Tuple

ROOT = Path(__file__).resolve().parents[2]

REVIEW_FIELDS = [
    "review_text", "review", "text", "content", "body", "comment", "message",
    "title", "pros", "cons", "summary",
]
INQUIRY_FIELDS = [
    "question", "inquiry", "message", "text", "content", "body", "comment",
    "title", "answer",
]
PRODUCT_FIELDS = ["product", "product_name", "sku", "item", "line"]
COUNT_FIELDS = ["count", "volume", "source_volume", "frequency", "freq", "n"]
SOURCE_FIELDS = ["source", "marketplace", "site", "platform"]
CHANNEL_FIELDS = ["channel", "source", "platform", "site"]
URL_FIELDS = ["url", "link", "source_url"]

REVIEW_OUT_FIELDS = ["topic", "product", "review_text", "sentiment", "count", "source", "url", "note"]
INQUIRY_OUT_FIELDS = ["type", "product", "question", "count", "channel", "url", "note"]

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"(?<!\d)(?:\+?82[-.\s]?)?0?1[016789][-\s.]?\d{3,4}[-\s.]?\d{4}(?!\d)")
ORDER_RE = re.compile(r"(주문\s*(?:번호|No\.?|ID)?|order\s*(?:no\.?|id)?)[\s:#-]*[A-Za-z0-9-]{5,}", re.I)
LONG_ID_RE = re.compile(r"(?<![A-Za-z0-9])[A-Z0-9][A-Z0-9-]{9,}(?![A-Za-z0-9])", re.I)
WHITESPACE_RE = re.compile(r"\s+")


def norm_key(value: str) -> str:
    return re.sub(r"\s+", "", (value or "").lower())


def first_nonempty(row: Dict, fields: Iterable[str]) -> str:
    for field in fields:
        value = row.get(field)
        if value not in (None, ""):
            return str(value).strip()
    return ""


def coerce_count(value, default: int = 1) -> int:
    try:
        if value in (None, ""):
            return default
        return max(1, int(float(str(value).replace(",", ""))))
    except Exception:
        return default


def load_brand(path: Path) -> Dict:
    # This preprocessing step should be API-free: use the local config as the
    # term dictionary and leave Supabase overlays to the audit/dashboard paths.
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def list_terms(brand: Dict) -> List[str]:
    terms = [str(brand.get("brand_name", "") or ""), str(brand.get("brand_name_en", "") or "")]
    terms.extend(str(x) for x in (brand.get("brand_keywords") or []) if x)
    for comp in brand.get("competitors") or []:
        terms.append(str(comp.get("name", "") or ""))
        terms.extend(str(x) for x in (comp.get("keywords") or []) if x)
    return sorted({t.strip() for t in terms if t and len(t.strip()) >= 2}, key=len, reverse=True)


def clean_text(text: str) -> str:
    text = str(text or "")
    text = EMAIL_RE.sub("[email]", text)
    text = PHONE_RE.sub("[phone]", text)
    text = ORDER_RE.sub("[order]", text)
    text = LONG_ID_RE.sub("[id]", text)
    text = re.sub(r"https?://\S+", "", text)
    text = WHITESPACE_RE.sub(" ", text).strip()
    return text


def strip_brand_terms(text: str, terms: List[str]) -> str:
    out = text
    for term in terms:
        out = re.sub(re.escape(term), "", out, flags=re.I)
    return WHITESPACE_RE.sub(" ", out).strip(" ,./-")


def merge_text(row: Dict, fields: Iterable[str]) -> str:
    parts: List[str] = []
    for field in fields:
        value = row.get(field)
        if value not in (None, ""):
            parts.append(str(value).strip())
    if not parts:
        values = [str(v).strip() for v in row.values() if isinstance(v, str) and str(v).strip()]
        values.sort(key=len, reverse=True)
        parts = values[:3]
    return clean_text(" / ".join(dict.fromkeys(p for p in parts if p)))


def load_json_rows(path: Path) -> List[Dict]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return []
    if isinstance(raw, list):
        items = raw
    elif isinstance(raw, dict):
        items = []
        for key in ("reviews", "inquiries", "items", "data", "rows"):
            if isinstance(raw.get(key), list):
                items = raw[key]
                break
        if not items:
            for key, value in raw.items():
                if isinstance(value, list):
                    for item in value:
                        if isinstance(item, dict):
                            item = {**item, "topic": item.get("topic") or key}
                        items.append(item)
    else:
        return []
    rows: List[Dict] = []
    for item in items:
        if isinstance(item, dict):
            rows.append(item)
        elif isinstance(item, str) and item.strip():
            rows.append({"text": item.strip()})
    return rows


def load_raw_rows(raw_dir: Path, stem: str) -> List[Dict]:
    rows: List[Dict] = []
    for suffix in (".csv", ".json"):
        path = raw_dir / f"{stem}{suffix}"
        if not path.exists():
            continue
        if suffix == ".csv":
            try:
                with open(path, "r", encoding="utf-8-sig", newline="") as f:
                    rows.extend(dict(r) for r in csv.DictReader(f))
            except Exception as exc:
                print(f"  ⚠️  {path} 읽기 실패: {exc}")
        else:
            rows.extend(load_json_rows(path))
    return rows


def infer_review_topic(text: str) -> str:
    t = text.lower()
    checks = [
        ("sensitivity", ["자극", "따가", "눈 시림", "알러지", "알레르기", "민감", "트러블", "홍조"]),
        ("moisture", ["보습", "건조", "각질", "촉촉", "수분", "갈라짐"]),
        ("texture", ["끈적", "흡수", "발림", "제형", "밀림", "백탁", "번들"]),
        ("shade_color", ["색", "컬러", "호수", "톤", "발색", "틴트", "진하"]),
        ("scent", ["향", "무향", "향료", "냄새"]),
        ("ingredient_cert", ["성분", "비건", "크루얼티", "peta", "eve", "b corp", "인증"]),
        ("price_value", ["가격", "비싸", "저렴", "가성비", "할인", "만원", "원대"]),
        ("packaging_gift", ["패키지", "선물", "디자인", "케이스"]),
        ("repurchase_trust", ["재구매", "만족", "후회", "리뷰", "믿", "추천"]),
    ]
    for label, keywords in checks:
        if any(k in t for k in keywords):
            return label
    return "general_review"


def infer_inquiry_type(text: str) -> str:
    t = text.lower()
    checks = [
        ("DELIVERY", ["배송", "발송", "도착", "며칠", "언제 와", "delivery", "ship"]),
        ("RETURN", ["교환", "반품", "환불", "취소", "return", "refund", "exchange"]),
        ("AUTHENTIC", ["정품", "가품", "공식", "구매처", "amazon", "sephora", "authentic"]),
        ("SENSITIVITY", ["자극", "민감", "알러지", "알레르기", "눈 시림", "따가", "트러블"]),
        ("SHADE", ["색상", "컬러", "호수", "톤", "shade", "color"]),
        ("CARE", ["사용기한", "유통기한", "개봉", "보관", "storage", "expiry"]),
        ("CERTIFICATION", ["인증", "비건", "크루얼티", "b corp", "peta", "eve"]),
        ("INGREDIENT", ["성분", "전성분", "ingredient", "향료"]),
    ]
    for label, keywords in checks:
        if any(k in t for k in keywords):
            return label
    return "QUESTION"


def infer_sentiment(row: Dict, text: str) -> str:
    raw = first_nonempty(row, ["sentiment", "label", "polarity"]).lower()
    if raw in {"positive", "negative", "mixed", "neutral"}:
        return raw
    rating = first_nonempty(row, ["rating", "score", "stars", "star"])
    try:
        if rating:
            value = float(str(rating).replace(",", ""))
            if value >= 4:
                return "positive"
            if value <= 2:
                return "negative"
            return "neutral"
    except Exception:
        pass
    t = text.lower()
    if any(k in t for k in ["좋", "만족", "재구매", "촉촉", "무난", "추천"]):
        if any(k in t for k in ["아쉽", "걱정", "따가", "시림", "불편", "비싸"]):
            return "mixed"
        return "positive"
    if any(k in t for k in ["아쉽", "별로", "따가", "시림", "불편", "반품", "실망"]):
        return "negative"
    return "neutral"


def append_example(group: Dict, text: str) -> None:
    if not text:
        return
    examples: List[str] = group.setdefault("examples", [])
    if text not in examples:
        examples.append(text[:220])


def top_join(counter: Counter, limit: int = 3) -> str:
    return "/".join(k for k, _ in counter.most_common(limit) if k)


def build_reviews(raw_rows: List[Dict], terms: List[str]) -> List[Dict]:
    groups: Dict[Tuple[str, str], Dict] = {}
    for row in raw_rows:
        text = merge_text(row, REVIEW_FIELDS)
        if not text:
            continue
        product = first_nonempty(row, PRODUCT_FIELDS)
        neutral = strip_brand_terms(text, terms) or text
        topic = first_nonempty(row, ["topic", "intent", "category", "tag"]) or infer_review_topic(neutral)
        count = coerce_count(first_nonempty(row, COUNT_FIELDS), 1)
        key = (norm_key(topic), norm_key(product))
        if key not in groups:
            groups[key] = {
                "topic": topic,
                "product": product,
                "count": 0,
                "sentiments": Counter(),
                "sources": Counter(),
                "urls": [],
                "examples": [],
            }
        group = groups[key]
        group["count"] += count
        group["sentiments"][infer_sentiment(row, neutral)] += count
        source = first_nonempty(row, SOURCE_FIELDS)
        if source:
            group["sources"][source] += count
        url = first_nonempty(row, URL_FIELDS)
        if url and url not in group["urls"]:
            group["urls"].append(url)
        append_example(group, neutral)

    out: List[Dict] = []
    for group in groups.values():
        sentiment = group["sentiments"].most_common(1)[0][0] if group["sentiments"] else "neutral"
        if len([s for s, _ in group["sentiments"].most_common() if s != sentiment]) > 0:
            sentiment = "mixed" if sentiment not in {"negative", "positive"} else sentiment
        out.append({
            "topic": group["topic"],
            "product": group["product"],
            "review_text": "; ".join(group["examples"][:3]),
            "sentiment": sentiment,
            "count": str(group["count"]),
            "source": top_join(group["sources"]),
            "url": group["urls"][0] if group["urls"] else "",
            "note": "auto-built from raw_reviews",
        })
    out.sort(key=lambda r: (-coerce_count(r["count"]), r["topic"], r["product"]))
    return out


def build_inquiries(raw_rows: List[Dict], terms: List[str]) -> List[Dict]:
    groups: Dict[Tuple[str, str], Dict] = {}
    for row in raw_rows:
        text = merge_text(row, INQUIRY_FIELDS)
        if not text:
            continue
        product = first_nonempty(row, PRODUCT_FIELDS)
        neutral = strip_brand_terms(text, terms) or text
        inquiry_type = (first_nonempty(row, ["type", "topic", "intent", "category", "tag"]) or infer_inquiry_type(neutral)).upper()
        count = coerce_count(first_nonempty(row, COUNT_FIELDS), 1)
        key = (norm_key(inquiry_type), norm_key(product))
        if key not in groups:
            groups[key] = {
                "type": inquiry_type,
                "product": product,
                "count": 0,
                "channels": Counter(),
                "urls": [],
                "examples": [],
            }
        group = groups[key]
        group["count"] += count
        channel = first_nonempty(row, CHANNEL_FIELDS)
        if channel:
            group["channels"][channel] += count
        url = first_nonempty(row, URL_FIELDS)
        if url and url not in group["urls"]:
            group["urls"].append(url)
        append_example(group, neutral)

    out: List[Dict] = []
    for group in groups.values():
        out.append({
            "type": group["type"],
            "product": group["product"],
            "question": "; ".join(group["examples"][:3]),
            "count": str(group["count"]),
            "channel": top_join(group["channels"]),
            "url": group["urls"][0] if group["urls"] else "",
            "note": "auto-built from raw_inquiries",
        })
    out.sort(key=lambda r: (-coerce_count(r["count"]), r["type"], r["product"]))
    return out


def has_data_rows(path: Path) -> bool:
    if not path.exists():
        return False
    try:
        with open(path, "r", encoding="utf-8-sig", newline="") as f:
            return sum(1 for _ in csv.DictReader(f)) > 0
    except Exception:
        return False


def backup_existing(path: Path) -> None:
    if not has_data_rows(path):
        return
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = path.with_suffix(path.suffix + f".bak_{stamp}")
    shutil.copy2(path, backup)
    print(f"  backup: {path} → {backup.name}")


def render_csv(fieldnames: List[str], rows: List[Dict]) -> str:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=fieldnames, quoting=csv.QUOTE_ALL)
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def write_csv(path: Path, fieldnames: List[str], rows: List[Dict], *, dry_run: bool = False) -> None:
    content = render_csv(fieldnames, rows)
    if dry_run:
        print(f"  dry-run: would write {len(rows)} rows → {path}")
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        try:
            if path.read_text(encoding="utf-8") == content:
                print(f"  unchanged: {path}")
                return
        except Exception:
            pass
    backup_existing(path)
    path.write_text(content, encoding="utf-8", newline="")
    print(f"  wrote {len(rows)} rows → {path}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Build reviews.csv/inquiries.csv from raw customer signal exports.")
    ap.add_argument("--brand", required=True, help="brands/<slug>/brand_config.json")
    ap.add_argument("--raw-dir", default="", help="Raw signal directory. Default: brands/<slug>/customer_signals")
    ap.add_argument("--out-dir", default="", help="Output directory. Default: brands/<slug>")
    ap.add_argument("--dry-run", action="store_true", help="Print what would be written without changing files")
    args = ap.parse_args()

    brand_path = Path(args.brand)
    brand_dir = brand_path.parent
    raw_dir = Path(args.raw_dir) if args.raw_dir else brand_dir / "customer_signals"
    out_dir = Path(args.out_dir) if args.out_dir else brand_dir
    brand = load_brand(brand_path)
    terms = list_terms(brand)

    raw_reviews = load_raw_rows(raw_dir, "raw_reviews")
    raw_inquiries = load_raw_rows(raw_dir, "raw_inquiries")
    print(f"▶ Customer signal build: {brand_path}")
    print(f"  raw_dir={raw_dir}")
    print(f"  raw_reviews={len(raw_reviews)} raw_inquiries={len(raw_inquiries)}")

    review_rows = build_reviews(raw_reviews, terms)
    inquiry_rows = build_inquiries(raw_inquiries, terms)

    if raw_reviews:
        write_csv(out_dir / "reviews.csv", REVIEW_OUT_FIELDS, review_rows, dry_run=args.dry_run)
    else:
        print("  reviews: raw rows 없음 — 기존 reviews.csv 유지")
    if raw_inquiries:
        write_csv(out_dir / "inquiries.csv", INQUIRY_OUT_FIELDS, inquiry_rows, dry_run=args.dry_run)
    else:
        print("  inquiries: raw rows 없음 — 기존 inquiries.csv 유지")

    print(f"  built review_groups={len(review_rows)} inquiry_groups={len(inquiry_rows)}")


if __name__ == "__main__":
    main()
