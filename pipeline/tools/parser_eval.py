#!/usr/bin/env python3
"""파서 정확도 평가 harness (read-only).

gold 라벨(brands/<slug>/results/gold/) vs parsed_results.csv를 조인해
sentiment 3-class 정확도/혼동행렬/positive-precision, 브랜드추출 recall/precision/F1,
교차필드 정합 위반(loss+positive, rec=N+positive)을 리포트.

사용:
  python tools/parser_eval.py --brand example_clinic --parsed <parsed_results.csv>
"""
import argparse
import csv
import json
import os
import re
import sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))

CONFIGURED = {"이지케이", "닥터케이", "easyk", "easy", "dr"}  # 설정 경쟁사(추출 난이도 낮음) — 별도 분리


def norm(s):
    s = (s or "").lower()
    return re.sub(r"[\s\-_/\.\(\)\[\]]+", "", s)


def load_csv(p):
    with open(p, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def key(r):
    return (str(r.get("prompt_id", "")).strip(), str(r.get("run_number", r.get("run", ""))).strip())


def brand_match(gold, caught):
    """정규화 부분일치(3자 이상 prefix 또는 포함)."""
    g = norm(gold)
    for c in caught:
        cn = norm(c)
        if not g or not cn:
            continue
        if g in cn or cn in g or (len(g) >= 3 and len(cn) >= 3 and (g[:4] == cn[:4])):
            return True
    return False


def eval_sentiment(parsed_by, gold_path):
    rows = load_csv(gold_path)
    labels = ["positive", "neutral", "negative"]
    conf = Counter()
    correct = tot = 0
    pred_pos = gold_pos_in_predpos = 0
    misses = []
    for g in rows:
        k = key(g)
        pr = parsed_by.get(k)
        if not pr:
            continue
        gold = (g["gold_sentiment"] or "").strip()
        pred = (pr.get("sentiment_to_brand") or "").strip() or "neutral"
        tot += 1
        conf[(gold, pred)] += 1
        if gold == pred:
            correct += 1
        else:
            misses.append((k, gold, pred, g.get("reason", "")))
        if pred == "positive":
            pred_pos += 1
            if gold == "positive":
                gold_pos_in_predpos += 1
    acc = correct / tot * 100 if tot else 0
    pos_prec = gold_pos_in_predpos / pred_pos * 100 if pred_pos else 0
    return {"n": tot, "accuracy": acc, "positive_precision": pos_prec,
            "confusion": {f"{a}->{b}": c for (a, b), c in sorted(conf.items())},
            "misses": misses}


def eval_brand(parsed_by, gold_path):
    rows = load_csv(gold_path)
    tp = fp = fn = 0
    nc_total = nc_caught = 0  # 비설정(non-configured) 브랜드 recall
    detail = []
    for g in rows:
        k = key(g)
        pr = parsed_by.get(k)
        if not pr:
            continue
        gold = set(x.strip() for x in (g.get("gold_brands") or "").split(";") if x.strip())
        caught = set()
        for col in ("competitor_mentioned", "recommended_competitors", "brands_in_response"):
            for x in (pr.get(col) or "").replace(";", ",").split(","):
                if x.strip():
                    caught.add(x.strip())
        matched = set(gd for gd in gold if brand_match(gd, caught))
        tp += len(matched)
        fn += len(gold - matched)
        # precision 분모: caught 중 gold에 매칭된 것 (노이즈 caught는 fp)
        caught_hit = set(c for c in caught if any(brand_match(gd, [c]) for gd in gold))
        fp += len(caught - caught_hit)
        for gd in gold:
            if norm(gd) not in {norm(x) for x in CONFIGURED} and not any(norm(x) in norm(gd) for x in CONFIGURED):
                nc_total += 1
                if gd in matched:
                    nc_caught += 1
        detail.append((k, sorted(gold), sorted(caught), sorted(matched)))
    prec = tp / (tp + fp) * 100 if (tp + fp) else 0
    rec = tp / (tp + fn) * 100 if (tp + fn) else 0
    f1 = 2 * prec * rec / (prec + rec) if (prec + rec) else 0
    nc_recall = nc_caught / nc_total * 100 if nc_total else 0
    return {"n": len(detail), "precision": prec, "recall": rec, "f1": f1,
            "nonconfigured_total": nc_total, "nonconfigured_caught": nc_caught,
            "nonconfigured_recall": nc_recall, "detail": detail}


def eval_coherence(all_rows):
    yn = lambda v: str(v or "").strip().upper() in ("Y", "YES", "TRUE", "1")
    loss_pos = sum(1 for r in all_rows if (r.get("win_loss_draw") or "").strip().lower() == "loss"
                   and (r.get("sentiment_to_brand") or "").strip() == "positive")
    recN_pos = sum(1 for r in all_rows if not yn(r.get("our_brand_recommended"))
                   and (r.get("sentiment_to_brand") or "").strip() == "positive"
                   and (r.get("win_loss_draw") or "").strip().lower() not in ("win",)
                   and (r.get("surfacing_outcome") or "").strip().lower() not in ("surfaced",))
    return {"loss_and_positive": loss_pos, "recN_and_positive_nosignal": recN_pos}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--brand", required=True)
    ap.add_argument("--parsed", default="")
    ap.add_argument("--label", default="")
    args = ap.parse_args()

    bdir = os.path.join(ROOT, "brands", args.brand, "results")
    parsed_path = args.parsed or os.path.join(bdir, "parsed_results.csv")
    gold_dir = os.path.join(bdir, "gold")
    all_rows = load_csv(parsed_path)
    parsed_by = {key(r): r for r in all_rows}

    print(f"\n{'='*64}\n  PARSER EVAL — {args.brand}  {args.label}\n  parsed: {os.path.relpath(parsed_path, ROOT)}\n{'='*64}")

    sg = os.path.join(gold_dir, "sentiment_gold.csv")
    if os.path.exists(sg):
        s = eval_sentiment(parsed_by, sg)
        print(f"\n[SENTIMENT] n={s['n']}  3-class 정확도={s['accuracy']:.1f}%  positive-precision={s['positive_precision']:.1f}%")
        print(f"  confusion(gold->pred): {s['confusion']}")
        print(f"  오분류 {len(s['misses'])}건 (gold→pred):")
        for k, gold, pred, rsn in s["misses"][:25]:
            print(f"    {k[0]} r{k[1]}: {gold}→{pred}  [{rsn}]")

    bg = os.path.join(gold_dir, "brand_extraction_gold.csv")
    if os.path.exists(bg):
        b = eval_brand(parsed_by, bg)
        print(f"\n[BRAND EXTRACTION] n={b['n']}  precision={b['precision']:.1f}%  recall={b['recall']:.1f}%  F1={b['f1']:.1f}")
        print(f"  비설정 브랜드(엘펙/엠셀라 등) recall = {b['nonconfigured_caught']}/{b['nonconfigured_total']} = {b['nonconfigured_recall']:.1f}%")

    c = eval_coherence(all_rows)
    print(f"\n[교차필드 정합 위반] (전체 {len(all_rows)}행)")
    print(f"  loss인데 positive: {c['loss_and_positive']}")
    print(f"  rec=N인데 positive(무신호): {c['recN_and_positive_nosignal']}")
    print(f"{'='*64}\n")


if __name__ == "__main__":
    main()
