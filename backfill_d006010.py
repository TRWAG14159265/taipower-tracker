#!/usr/bin/env python3
"""Download Taipower d006010/001.json (3-month rolling 10-min unit history)
and split into daily JSON/CSV + daily_summary.csv matching Code.gs v2 format.

Output:
  backfill/YYYY-MM/YYYY-MM-DD.json
  backfill/YYYY-MM/YYYY-MM-DD.csv   (UTF-8 with BOM)
  backfill/daily_summary.csv        (UTF-8 with BOM)
"""

from __future__ import annotations

import collections
import csv
import json
import re
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

TAIPEI_TZ = timezone(timedelta(hours=8), name="Asia/Taipei")
URL = "https://service.taipower.com.tw/data/opendata/apply/file/d006010/001.json"

EMISSION_FACTORS = {
    "燃煤": 0.82,
    "民營電廠-燃煤": 0.82,
    "燃料油": 0.74,
    "輕油": 0.74,
    "汽電共生": 0.55,
    "燃氣": 0.49,
    "民營電廠-燃氣": 0.49,
    "核能": 0.012,
    "太陽能": 0.0,
    "風力": 0.0,
    "水力": 0.0,
    "其它再生能源": 0.0,
}
RENEWABLE_FUELS = {"太陽能", "風力", "水力", "其它再生能源"}
FUEL_ORDER = [
    "核能", "燃氣", "民營電廠-燃氣", "燃煤", "民營電廠-燃煤",
    "汽電共生", "燃料油", "輕油", "太陽能", "風力", "水力",
    "儲能", "其它再生能源", "儲能負載",
]


def normalize_fuel(raw: str) -> str:
    s = re.sub(r"<[^>]*>", "", str(raw or "")).strip()
    if not s:
        return ""
    if s.startswith("儲能負載"):
        return "儲能負載"
    return s


def calc_carbon(rec: dict[str, float]) -> float:
    em = 0.0
    gen = 0.0
    for f, ef in EMISSION_FACTORS.items():
        mw = max(float(rec.get(f, 0.0)), 0.0)
        if mw > 0:
            gen += mw
            em += mw * ef
    return round(em / gen, 3) if gen > 0 else 0.0


def main() -> int:
    out_root = Path("backfill")
    raw_cache = out_root / "_raw_d006010.json"

    if raw_cache.exists() and raw_cache.stat().st_size > 100_000:
        print(f"Using cached {raw_cache} ({raw_cache.stat().st_size / 1024 / 1024:.1f} MB)")
        payload = json.loads(raw_cache.read_text(encoding="utf-8-sig"))
    else:
        print(f"Downloading {URL} ...")
        req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=120) as resp:
            raw_bytes = resp.read()
        out_root.mkdir(parents=True, exist_ok=True)
        raw_cache.write_bytes(raw_bytes)
        print(f"Saved raw cache: {raw_cache} ({len(raw_bytes) / 1024 / 1024:.1f} MB)")
        payload = json.loads(raw_bytes.decode("utf-8-sig", errors="replace"))

    items = payload.get("records", {}).get("NET_P", [])
    print(f"Total unit records: {len(items):,}")

    # Aggregate: day -> time -> fuel -> sum MW
    agg: dict[str, dict[str, dict[str, float]]] = collections.defaultdict(
        lambda: collections.defaultdict(lambda: collections.defaultdict(float))
    )
    all_fuels_seen: set[str] = set()

    for it in items:
        dt = str(it.get("DATETIME", "")).strip()
        if len(dt) < 16:
            continue
        fuel = normalize_fuel(it.get("FUEL_TYPE", ""))
        if not fuel:
            continue
        try:
            mw = float(str(it.get("NET_P", "0")).replace(",", "").strip())
        except ValueError:
            continue
        if fuel == "儲能負載" and mw > 0:
            mw = -mw
        day = dt[:10]
        hhmm = dt[11:16]
        agg[day][hhmm][fuel] += mw
        all_fuels_seen.add(fuel)

    fuel_cols = [f for f in FUEL_ORDER if f in all_fuels_seen]
    for f in sorted(all_fuels_seen):
        if f not in fuel_cols:
            fuel_cols.append(f)
    columns = ["時間", *fuel_cols, "總計_MW", "碳排強度_kg_kWh"]

    summary_rows = []
    for day in sorted(agg.keys()):
        times = sorted(agg[day].keys())
        records = []
        fuel_sums = {f: 0.0 for f in fuel_cols}
        total_sum_mw = 0.0
        peak_mw = float("-inf")
        peak_time = ""
        max_wind = 0.0
        max_solar = 0.0
        min_carbon = float("inf")
        min_carbon_time = ""
        max_carbon = float("-inf")
        max_carbon_time = ""
        em_weight = 0.0
        gen_for_carbon = 0.0

        for t in times:
            fmap = agg[day][t]
            rec: dict[str, object] = {"時間": t}
            row_tot = 0.0
            for f in fuel_cols:
                v = round(fmap.get(f, 0.0), 2)
                rec[f] = v
                fuel_sums[f] += v
                row_tot += v
                if f in EMISSION_FACTORS and v > 0:
                    gen_for_carbon += v
                    em_weight += v * EMISSION_FACTORS[f]
            row_tot = round(row_tot, 2)
            c_val = calc_carbon({f: float(rec[f]) for f in fuel_cols})
            rec["總計_MW"] = row_tot
            rec["碳排強度_kg_kWh"] = c_val
            records.append(rec)

            total_sum_mw += row_tot
            if row_tot > peak_mw:
                peak_mw, peak_time = row_tot, t
            if float(rec.get("風力", 0.0)) > max_wind:
                max_wind = float(rec["風力"])
            if float(rec.get("太陽能", 0.0)) > max_solar:
                max_solar = float(rec["太陽能"])
            if c_val > 0 and c_val < min_carbon:
                min_carbon, min_carbon_time = c_val, t
            if c_val > max_carbon:
                max_carbon, max_carbon_time = c_val, t

        n = len(records) or 1
        avg_load = round(total_sum_mw / n, 2)
        total_mwh = round(avg_load * 24, 2)
        avg_carbon = round(em_weight / gen_for_carbon, 3) if gen_for_carbon > 0 else 0.0
        pos_sum = sum(max(v, 0.0) for v in fuel_sums.values())

        by_fuel = []
        ren_pct = 0.0
        for f in fuel_cols:
            avg_mw = round(fuel_sums[f] / n, 2)
            pct = round(fuel_sums[f] / pos_sum * 100.0, 2) if pos_sum > 0 else 0.0
            if f in RENEWABLE_FUELS:
                ren_pct += pct
            by_fuel.append({"fuel": f, "energy_mwh": round(avg_mw * 24, 2), "avg_mw": avg_mw, "share_pct": pct})

        summary = {
            "total_energy_mwh": total_mwh,
            "avg_load_mw": avg_load,
            "peak_load_mw": round(peak_mw, 2),
            "peak_time": peak_time,
            "avg_carbon_kg_per_kwh": avg_carbon,
            "min_carbon_kg_per_kwh": min_carbon if min_carbon != float("inf") else 0.0,
            "min_carbon_time": min_carbon_time,
            "max_carbon_kg_per_kwh": max_carbon if max_carbon != float("-inf") else 0.0,
            "max_carbon_time": max_carbon_time,
            "renewable_pct": round(ren_pct, 2),
            "max_wind_mw": round(max_wind, 2),
            "max_solar_mw": round(max_solar, 2),
            "by_fuel": by_fuel,
        }

        month_dir = out_root / day[:7]
        month_dir.mkdir(parents=True, exist_ok=True)
        (month_dir / f"{day}.json").write_text(
            json.dumps(
                {
                    "date": day,
                    "timezone": "Asia/Taipei",
                    "updated_at": datetime.now(TAIPEI_TZ).isoformat(),
                    "source_url": URL,
                    "unit": "MW",
                    "carbon_method": "IPCC lifecycle median (kg CO2e/kWh), storage excluded",
                    "interval_minutes": 10,
                    "sample_count": n,
                    "columns": columns,
                    "summary": summary,
                    "records": records,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        with (month_dir / f"{day}.csv").open("w", encoding="utf-8-sig", newline="") as fp:
            w = csv.DictWriter(fp, fieldnames=columns)
            w.writeheader()
            w.writerows(records)

        srow = {
            "date": day,
            "sample_count": n,
            "total_energy_mwh": total_mwh,
            "avg_load_mw": avg_load,
            "peak_load_mw": round(peak_mw, 2),
            "peak_time": peak_time,
            "avg_carbon_kg_per_kwh": avg_carbon,
            "min_carbon_kg_per_kwh": min_carbon if min_carbon != float("inf") else 0.0,
            "min_carbon_time": min_carbon_time,
            "max_carbon_kg_per_kwh": max_carbon if max_carbon != float("-inf") else 0.0,
            "max_carbon_time": max_carbon_time,
            "renewable_pct": round(ren_pct, 2),
            "max_wind_mw": round(max_wind, 2),
            "max_solar_mw": round(max_solar, 2),
        }
        for bf in by_fuel:
            srow[f"{bf['fuel']}_pct"] = bf["share_pct"]
        summary_rows.append(srow)

    if summary_rows:
        sfields = list(summary_rows[0].keys())
        with (out_root / "daily_summary.csv").open("w", encoding="utf-8-sig", newline="") as fp:
            w = csv.DictWriter(fp, fieldnames=sfields)
            w.writeheader()
            w.writerows(summary_rows)

    print(f"[OK] Wrote {len(summary_rows)} days into {out_root.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
