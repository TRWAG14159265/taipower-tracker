#!/usr/bin/env python3
"""Fetch and parse Taipower daily fuel-type load curve (loadfueltype.csv).

Standard library only — no PowerShell cmdlets or third-party packages required.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

TAIPEI_TZ = timezone(timedelta(hours=8), name="Asia/Taipei")

URL_TODAY = "https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/loadfueltype.csv"
URL_YESTERDAY = "https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/loadfueltype_1.csv"

DEFAULT_FUEL_COLUMNS = [
    "燃氣",
    "民營電廠-燃氣",
    "燃煤",
    "民營電廠-燃煤",
    "汽電共生",
    "燃料油",
    "太陽能",
    "風力",
    "水力",
    "儲能",
    "其它再生能源",
    "儲能負載",
]

# Taipower loadfueltype.csv / loadfueltype_1.csv reports values in 萬瓩 (10 MW).
RAW_UNIT_TO_MW = 10.0


def is_number(value: str) -> bool:
    s = value.strip()
    if not s:
        return False
    try:
        float(s)
        return True
    except ValueError:
        return False


def fetch_raw_csv(url: str, timeout: int = 25) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/120.0.0.0 Safari/537.36"
            ),
            "Referer": "https://www.taipower.com.tw/d006/loadGraph/loadGraph/load_fueltype_.html",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8-sig", errors="replace")


def parse_loadfueltype_csv(raw_text: str, target_date: str) -> dict:
    reader = csv.reader(io.StringIO(raw_text.strip()))
    all_rows = [row for row in reader if row and any(c.strip() for c in row)]
    if not all_rows:
        raise ValueError("CSV content is empty.")

    first_row = [c.strip() for c in all_rows[0]]
    has_header = len(first_row) > 1 and not all(is_number(c) for c in first_row[1:])

    if has_header:
        time_col_name = first_row[0] or "時間"
        fuel_names = first_row[1:]
        data_rows = all_rows[1:]
    else:
        time_col_name = "時間"
        num_fuels = max(len(r) for r in all_rows) - 1
        fuel_names = [
            DEFAULT_FUEL_COLUMNS[i] if i < len(DEFAULT_FUEL_COLUMNS) else f"燃料_{i + 1}"
            for i in range(num_fuels)
        ]
        data_rows = all_rows

    records = []
    fuel_totals_mw_samples = {name: 0.0 for name in fuel_names}
    total_mw_series: list[tuple[str, float]] = []

    for row in data_rows:
        t = row[0].strip() if row else ""
        if not t:
            continue
        values: dict[str, float] = {}
        row_total = 0.0
        for idx, name in enumerate(fuel_names):
            raw_val = row[idx + 1].strip() if idx + 1 < len(row) else ""
            val_mw = (float(raw_val) * RAW_UNIT_TO_MW) if is_number(raw_val) else 0.0
            val_mw = round(val_mw, 2)
            values[name] = val_mw
            fuel_totals_mw_samples[name] += val_mw
            row_total += val_mw
        records.append({time_col_name: t, **values, "總計_MW": round(row_total, 2)})
        total_mw_series.append((t, row_total))

    if not total_mw_series:
        raise ValueError("No time-series data rows found in CSV.")

    # Each sample represents a 10-minute interval -> multiply MW sum by (10/60) to approximate MWh.
    interval_hours = 10.0 / 60.0
    sample_count = len(total_mw_series)
    sum_mw = sum(v for _, v in total_mw_series)
    avg_load_mw = sum_mw / sample_count
    peak_time, peak_load_mw = max(total_mw_series, key=lambda x: x[1])
    total_energy_mwh = sum_mw * interval_hours

    fuel_summary = []
    positive_sum_mw = sum(max(v, 0.0) for v in fuel_totals_mw_samples.values())
    for name in fuel_names:
        mw_sum = fuel_totals_mw_samples[name]
        energy_mwh = mw_sum * interval_hours
        share_pct = (mw_sum / positive_sum_mw * 100.0) if positive_sum_mw > 0 else 0.0
        fuel_summary.append(
            {
                "fuel": name,
                "energy_mwh": round(energy_mwh, 2),
                "avg_mw": round(mw_sum / sample_count, 2),
                "share_pct": round(share_pct, 2),
            }
        )

    return {
        "date": target_date,
        "timezone": "Asia/Taipei",
        "fetched_at": datetime.now(TAIPEI_TZ).isoformat(),
        "raw_unit": "萬瓩 (10 MW)",
        "output_unit": "MW",
        "interval_minutes": 10,
        "sample_count": sample_count,
        "has_header": has_header,
        "columns": [time_col_name, *fuel_names, "總計_MW"],
        "summary": {
            "total_energy_mwh": round(total_energy_mwh, 2),
            "avg_load_mw": round(avg_load_mw, 2),
            "peak_load_mw": round(peak_load_mw, 2),
            "peak_time": peak_time,
            "by_fuel": fuel_summary,
        },
        "records": records,
    }


def write_outputs(parsed: dict, raw_text: str, out_dir: Path) -> tuple[Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    date_str = parsed["date"]

    json_path = out_dir / f"{date_str}.json"
    csv_path = out_dir / f"{date_str}.csv"

    json_payload = {**parsed, "raw_csv": raw_text}
    json_path.write_text(json.dumps(json_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    with csv_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=parsed["columns"])
        writer.writeheader()
        writer.writerows(parsed["records"])

    return json_path, csv_path


def update_daily_summary(parsed: dict, summary_path: Path) -> None:
    date_str = parsed["date"]
    s = parsed["summary"]
    fuel_shares = {item["fuel"]: item["share_pct"] for item in s["by_fuel"]}

    base_fields = [
        "date",
        "sample_count",
        "total_energy_mwh",
        "avg_load_mw",
        "peak_load_mw",
        "peak_time",
    ]
    fuel_fields = [f"{name}_pct" for name in fuel_shares.keys()]
    fieldnames = base_fields + fuel_fields

    rows_by_date: dict[str, dict[str, str]] = {}
    if summary_path.exists():
        with summary_path.open("r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            if reader.fieldnames:
                for col in reader.fieldnames:
                    if col not in fieldnames:
                        fieldnames.append(col)
            for row in reader:
                d = (row.get("date") or "").strip()
                if d:
                    rows_by_date[d] = row

    new_row: dict[str, object] = {
        "date": date_str,
        "sample_count": parsed["sample_count"],
        "total_energy_mwh": s["total_energy_mwh"],
        "avg_load_mw": s["avg_load_mw"],
        "peak_load_mw": s["peak_load_mw"],
        "peak_time": s["peak_time"],
    }
    for name, pct in fuel_shares.items():
        new_row[f"{name}_pct"] = pct

    rows_by_date[date_str] = {k: str(v) for k, v in new_row.items()}

    with summary_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for d in sorted(rows_by_date.keys()):
            writer.writerow(rows_by_date[d])


def run_selftest(out_dir: Path) -> None:
    sample_csv = (
        "00:00,0,10000,1000,2000,12000,3000,500,0,300,1200,0,100,0,-500,50,0\n"
        "12:00,0,10500,1100,2100,13000,3200,400,0,400,1000,4500,120,0,-200,80,0\n"
    )
    parsed = parse_loadfueltype_csv(sample_csv, "2026-12-22")
    json_path, csv_path = write_outputs(parsed, sample_csv, out_dir)
    summary_path = out_dir / "daily_summary.csv"
    update_daily_summary(parsed, summary_path)
    print(json.dumps({"selftest": "ok", "json": str(json_path), "csv": str(csv_path), "summary": parsed["summary"]}, ensure_ascii=False, indent=2))


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch Taipower daily fuel-type load curve.")
    parser.add_argument("--yesterday", action="store_true", help="Fetch yesterday's loadfueltype_1.csv.")
    parser.add_argument("--date", help="Override target date (YYYY-MM-DD, Asia/Taipei).")
    parser.add_argument("--out-dir", default="output", help="Output directory for JSON/CSV files.")
    parser.add_argument("--summary-csv", help="Optional path to cumulative daily_summary.csv.")
    parser.add_argument("--selftest", action="store_true", help="Run offline parser test.")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    if args.selftest:
        run_selftest(out_dir)
        return 0

    now_taipei = datetime.now(TAIPEI_TZ)
    target_date = args.date or (
        (now_taipei - timedelta(days=1)).strftime("%Y-%m-%d")
        if args.yesterday
        else now_taipei.strftime("%Y-%m-%d")
    )
    url = URL_YESTERDAY if args.yesterday else URL_TODAY

    raw_text = fetch_raw_csv(url)
    parsed = parse_loadfueltype_csv(raw_text, target_date)
    json_path, csv_path = write_outputs(parsed, raw_text, out_dir)

    if args.summary_csv:
        update_daily_summary(parsed, Path(args.summary_csv))

    print(
        json.dumps(
            {
                "date": target_date,
                "source_url": url,
                "json_path": str(json_path),
                "csv_path": str(csv_path),
                "summary": parsed["summary"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
