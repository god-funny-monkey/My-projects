# -*- coding: utf-8 -*-
"""周汇总统计：读取落图台账，按片区汇总已完成面积，并输出本周汇总统计表。

口径见同目录的「周统计口径说明.md」。待复核记录不进汇总，只记入跳过日志。
"""

import csv
from collections import defaultdict
from pathlib import Path

SRC = Path(__file__).with_name("XX片区图斑落图台账.csv")
OUT = Path(__file__).with_name("本周汇总统计.csv")

EXCLUDE_STATUS = {"待复核"}


def read_rows(path):
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def summarize(rows):
    total = defaultdict(float)
    skipped = []
    for row in rows:
        code = (row.get("地块编号") or "").strip()
        raw = (row.get("图斑面积(亩)") or "").strip()
        try:
            area = float(raw)
        except ValueError:
            skipped.append((code, "面积不是数字"))
            continue
        if area <= 0:
            skipped.append((code, "面积非正数"))
            continue
        if (row.get("落图状态") or "").strip() in EXCLUDE_STATUS:
            skipped.append((code, "待复核，单列统计"))
            continue
        area_name = (row.get("片区") or "未标注").strip()
        total[area_name] += area
    return total, skipped


def main():
    rows = read_rows(SRC)
    total, skipped = summarize(rows)
    with OUT.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["片区", "已完成面积(亩)"])
        for area_name, area in sorted(total.items()):
            writer.writerow([area_name, round(area, 2)])
    print("台账记录数：", len(rows))
    print("已完成片区数：", len(total))
    print("跳过记录数：", len(skipped))
    for code, reason in skipped:
        print("  跳过", code, reason)


if __name__ == "__main__":
    main()
