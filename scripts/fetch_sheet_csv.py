# -*- coding: utf-8 -*-
"""
通用：把腾讯文档 sheet 的前三个 worksheet 抓成 CSV 文本，供台账 CSVParser 解析。
用法：python fetch_sheet_csv.py <file_id> <out_csv_path>

与 fetch_evaluation.py 的区别：
  - fetch_evaluation.py 只抽评标字段生成结构化 JSON（供评标事件）
  - 本脚本原样导出单元格为 CSV（保留表头行），供通用台账解析
运行时需宿主注入腾讯文档票据（WorkBuddy 环境）。
"""
import os
import sys
import json
import csv
import io
import subprocess

# skill 目录由宿主/环境变量注入，不内置个人路径
SKILL_DIR = os.environ.get("TDOC_SKILL_DIR", "")


def tdoc(tool, args):
    cmd = [sys.executable, "tencentdocs.py", "tdoc_call", "sheet-mcp", tool,
           json.dumps(args, ensure_ascii=False)]
    p = subprocess.run(cmd, cwd=SKILL_DIR, capture_output=True, text=True, encoding="utf-8")
    if p.returncode != 0:
        raise RuntimeError("tdoc_call %s failed: %s" % (tool, p.stderr or p.stdout))
    env = json.loads(p.stdout)
    if "error" in env:
        raise RuntimeError(str(env["error"]))
    content = env.get("result", {}).get("content", [])
    for c in content:
        if c.get("type") == "text":
            return json.loads(c["text"])
    return env.get("result", {}).get("structuredContent")


def main():
    if len(sys.argv) < 3:
        print("USAGE python fetch_sheet_csv.py <file_id> <out_csv_path>", file=sys.stderr)
        sys.exit(2)
    file_id = sys.argv[1].strip()
    out_path = sys.argv[2]

    info = tdoc("get_sheet_info", {"file_id": file_id})
    sheets = [s for s in info["sheets"]
              if not s.get("hidden") and s.get("sheet_type") == "worksheet"][:3]
    if not sheets:
        raise RuntimeError("no worksheet found")

    all_rows = []
    for sh in sheets:
        sid = sh["sheet_id"]
        ur = sh.get("used_range") or {}
        er = int(ur.get("end_row", 60))
        ec = int(ur.get("end_col", 80))
        data = tdoc("get_cell_data", {
            "file_id": file_id, "sheet_id": sid,
            "start_row": 0, "end_row": er, "start_col": 0, "end_col": ec,
            "return_csv": True,
        })
        rows = list(csv.reader(io.StringIO(data.get("csv_data") or "")))
        for r in rows:
            # 去掉整行空行
            if any((c or "").strip() for c in r):
                all_rows.append(r)

    # 首个 sheet 的表头在最前；后续 sheet 的表头行会重复，
    # 但 CSVParser 只认第一行表头并按列名取值，重复表头行会被当作数据行，
    # 因其不含日期/状态字段通常被忽略——这里保留原样以兼容多 sheet 台账。
    with open(out_path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        for r in all_rows:
            w.writerow(r)

    print("WROTE", out_path)
    print("SHEETS", [s["sheet_name"] for s in sheets])
    print("ROWS", len(all_rows))


if __name__ == "__main__":
    main()
