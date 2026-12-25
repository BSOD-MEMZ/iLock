"""Merge the three user-visible-string CSV fragments into one inventory.

Reads web.csv / client.csv / server.csv produced by the extraction subagents,
adds a 端 (surface) column, de-duplicates by string (keeping first occurrence),
sorts, and writes a single UTF-8-BOM CSV suitable for Excel.
"""
from __future__ import annotations

import csv
import os
from collections import Counter

TEMP = os.path.join(os.environ["TEMP"], "ilock-strings")
SOURCES = ["web.csv", "client.csv", "server.csv"]
OUT = r"D:\Dev\iLock\docs\用户可见字符串清单.csv"

HEADER = ["端", "界面", "文件", "字符串", "类型"]


def surface(path: str) -> str:
    p = path.strip().replace("\\", "/")
    if p.startswith("client/"):
        return "学生端"
    if "server/web" in p or p.startswith("server/web"):
        return "管理端Web"
    return "服务端"


def main() -> None:
    rows: list[dict] = []
    per_file_counts: Counter = Counter()
    # Track every surface a given string appears on (for the shared-word report).
    string_surfaces: dict[str, set[str]] = {}

    for name in SOURCES:
        src = os.path.join(TEMP, name)
        with open(src, "r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            for r in reader:
                s = (r.get("字符串") or "").strip()
                if not s:
                    continue
                f = (r.get("文件") or "").strip()
                sf = surface(f)
                per_file_counts[f] += 1
                string_surfaces.setdefault(s, set()).add(sf)
                rows.append(
                    {
                        "端": sf,
                        "界面": (r.get("界面") or "").strip(),
                        "文件": f,
                        "字符串": s,
                        "类型": (r.get("类型") or "").strip(),
                    }
                )

    surface_order = {"管理端Web": 0, "学生端": 1, "服务端": 2}
    rows.sort(key=lambda r: (surface_order.get(r["端"], 9), r["文件"], r["界面"], r["字符串"]))

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=HEADER)
        writer.writeheader()
        writer.writerows(rows)

    unique_strings = len(string_surfaces)
    shared = {s: v for s, v in string_surfaces.items() if len(v) > 1}

    print(f"总行数(全部出现位置): {len(rows)}")
    print(f"去重后的唯一字符串数: {unique_strings}")
    print(f"出现在多个端的字符串: {len(shared)} 个")
    print("\n按端统计:")
    for k, v in Counter(r["端"] for r in rows).most_common():
        print(f"  {k}: {v}")
    print("\n按文件统计:")
    for k, v in per_file_counts.most_common():
        print(f"  {k}: {v}")
    print(f"\n输出: {OUT}")


if __name__ == "__main__":
    main()