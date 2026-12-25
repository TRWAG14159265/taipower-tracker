#!/usr/bin/env python3
"""Export local backfill (d006010 92 days) into docs/data/ for GitHub Pages."""

from __future__ import annotations

import csv
import json
import shutil
from pathlib import Path


def main() -> int:
    root = Path(__file__).parent
    bf = root / "backfill"
    docs_data = root / "docs" / "data"
    legacy_dir = docs_data / "legacy_days"
    legacy_dir.mkdir(parents=True, exist_ok=True)

    summary_rows = []
    s_csv = bf / "daily_summary.csv"
    if s_csv.exists():
        with s_csv.open("r", encoding="utf-8-sig", newline="") as fp:
            summary_rows = list(csv.DictReader(fp))

    dates = []
    for jf in sorted(bf.rglob("2026-??-??.json")):
        dst = legacy_dir / jf.name
        shutil.copy2(jf, dst)
        dates.append(jf.stem)

    dates = sorted(set(dates), reverse=True)
    meta = {"exists": bool(dates), "dates": dates, "summaryRows": summary_rows}
    (docs_data / "legacy_meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] Exported {len(dates)} legacy days -> {docs_data}")

    # Also seed meta.json if not yet created by Apps Script
    meta_path = docs_data / "meta.json"
    if not meta_path.exists():
        (docs_data / "days").mkdir(parents=True, exist_ok=True)
        meta_path.write_text(
            json.dumps({"dates": [], "summaryRows": [], "records": {}}, ensure_ascii=False),
            encoding="utf-8",
        )
        print("[OK] Initialized empty docs/data/meta.json (Apps Script syncToGitHub will populate it).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
