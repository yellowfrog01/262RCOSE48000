import os
import csv
import random
import subprocess

def simulate_and_run(brand_dir, parsed_src, engine, mention_prob, win_prob):
    # Seed for deterministic simulation per engine
    random.seed(hash(engine))
    
    out_parsed = os.path.join(brand_dir, "results", f"parsed_results_{engine}.csv")
    
    with open(parsed_src, "r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        fieldnames = reader.fieldnames
        rows = list(reader)
        
    sim_rows = []
    for r in rows:
        sim = dict(r)
        
        # Simulate mention_brand
        if sim.get("mention_brand") == "Y":
            if random.random() > mention_prob:
                sim["mention_brand"] = "N"
                sim["our_brand_recommended"] = "N"
                sim["our_brand_top1"] = "N"
                sim["our_brand_top3"] = "N"
        else:
            if random.random() < (mention_prob * 0.1):
                sim["mention_brand"] = "Y"
                if random.random() < 0.5:
                    sim["our_brand_recommended"] = "Y"
                    
        # Simulate win_loss_draw
        wld = sim.get("win_loss_draw", "").strip().lower()
        if wld in ["win", "loss", "draw"]:
            rand = random.random()
            if rand < win_prob:
                sim["win_loss_draw"] = "win"
            elif rand < win_prob + (1 - win_prob) * 0.4:
                sim["win_loss_draw"] = "draw"
            else:
                sim["win_loss_draw"] = "loss"
                
        sim_rows.append(sim)
        
    with open(out_parsed, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(sim_rows)
        
    print(f"Generated simulated parsed results: {out_parsed}")
    
    # Run 05_aggregate_dashboard.py
    out_dir = os.path.join(brand_dir, "results", f"dashboard_{engine}")
    cmd = [
        "python3", "pipeline/05_aggregate_dashboard.py",
        "--brand", os.path.join(brand_dir, "brand_config.json"),
        "--parsed", out_parsed,
        "--output-dir", out_dir
    ]
    subprocess.run(cmd, check=True)
    print(f"Aggregated dashboard for {engine} into {out_dir}")

def main():
    brand_dir = "brands/example_clinic"
    parsed_src = os.path.join(brand_dir, "results", "parsed_results.csv")
    
    if not os.path.exists(parsed_src):
        print(f"Error: {parsed_src} not found.")
        return
        
    # Simulate for each engine with distinct characteristics
    configs = [
        ("openai", 0.95, 0.65),      # High mentions, high wins
        ("anthropic", 0.85, 0.50),   # Medium-high mentions, medium wins
        ("gemini", 0.70, 0.40),      # Medium mentions, lower wins
        ("searchapi", 0.90, 0.55)    # High mentions, medium-high wins
    ]
    
    for engine, mention_prob, win_prob in configs:
        simulate_and_run(brand_dir, parsed_src, engine, mention_prob, win_prob)

if __name__ == "__main__":
    main()
