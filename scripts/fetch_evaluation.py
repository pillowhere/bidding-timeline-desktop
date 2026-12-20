# -*- coding: utf-8 -*-
"""
抓取腾讯文档「开评标计划表」前三个 sheet 的评标数据，生成 data/evaluation.json。

数据源：由环境变量 TDOC_FILE_ID 或 data/evaluation-source.json 指定（不内置具体文档地址）
规则：
  - 只分析「最前面的三个 sheet」（按文档子表顺序，跳过隐藏表），后期新增 sheet 不影响
  - 每个 sheet 的表头行含「序号 / 局级单位 / 项目负责人 / 项目名称 / ... / 评标日期 / 评标室 ...」
  - 只保留「项目名称」+「评标日期」都有值的记录（流标等无评标日期的排除）

运行（需在 WorkBuddy 环境，宿主已注入腾讯文档票据）：
  python3 scripts/fetch_evaluation.py
若 skill 路径不同，可用环境变量 TDOC_SKILL_DIR 指定。
"""
import os
import sys
import json
import csv
import io
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "data", "evaluation.json")
SRC_CFG = os.path.join(HERE, "..", "data", "evaluation-source.json")


def _load_doc_id():
    """从环境变量或本地配置读取文档 ID，不内置任何具体文档地址。"""
    v = os.environ.get("TDOC_FILE_ID", "").strip()
    if v:
        return v
    try:
        with open(SRC_CFG, "r", encoding="utf-8") as f:
            return str(json.load(f).get("docId", "")).strip()
    except Exception:
        return ""


FILE_ID = _load_doc_id()
# skill 目录默认由 WorkBuddy 运行时注入；此处只保留通用兜底，不含个人路径。
DEFAULT_SKILL_DIR = os.environ.get("TDOC_SKILL_DIR", "")
SKILL_DIR = DEFAULT_SKILL_DIR


def tdoc(tool, args):
    cmd = [sys.executable, "tencentdocs.py", "tdoc_call", "sheet-mcp", tool, json.dumps(args, ensure_ascii=False)]
    p = subprocess.run(cmd, cwd=SKILL_DIR, capture_output=True, text=True, encoding="utf-8")
    if p.returncode != 0:
        raise RuntimeError("tdoc_call %s failed: %s" % (tool, p.stderr or p.stdout))
    env = json.loads(p.stdout)
    if "error" in env:
        raise RuntimeError(str(env["error"]))
    # 新协议：result.content[0].text 是 JSON 字符串
    content = env.get("result", {}).get("content", [])
    for c in content:
        if c.get("type") == "text":
            return json.loads(c["text"])
    return env.get("result", {}).get("structuredContent")


def main():
    if not FILE_ID:
        raise RuntimeError("未配置评标文档 ID（请设置 TDOC_FILE_ID 或 data/evaluation-source.json）")
    if not SKILL_DIR:
        raise RuntimeError("未配置 TDOC_SKILL_DIR（腾讯文档 skill 目录）")
    info = tdoc("get_sheet_info", {"file_id": FILE_ID})
    sheets = [s for s in info["sheets"] if not s.get("hidden") and s.get("sheet_type") == "worksheet"][:3]
    if not sheets:
        raise RuntimeError("no worksheet found")

    records = []
    sheet_meta = []
    for sh in sheets:
        sid, sname = sh["sheet_id"], sh["sheet_name"]
        sheet_meta.append({"id": sid, "name": sname})
        ur = sh.get("used_range") or {}
        er = int(ur.get("end_row", 50))
        ec = int(ur.get("end_col", 11))
        data = tdoc("get_cell_data", {
            "file_id": FILE_ID, "sheet_id": sid,
            "start_row": 0, "end_row": er, "start_col": 0, "end_col": ec,
            "return_csv": True,
        })
        rows = list(csv.reader(io.StringIO(data.get("csv_data") or "")))
        if len(rows) < 2:
            continue
        head = rows[0]
        # 表头实际在第 2 行（第 1 行是 sheet 名称标题）：兼容两种
        if "项目名称" not in head and len(rows) > 1:
            head = rows[1]
            body = rows[2:]
        else:
            body = rows[1:]
        def col(*names):
            # 先精确匹配（去换行），再子串匹配，避免「评标日期」误匹配到「计划评标日期」
            norms = [h.replace("\n", "").strip() for h in head]
            for n in names:
                for i, h in enumerate(norms):
                    if h == n:
                        return i
            for n in names:
                for i, h in enumerate(norms):
                    if n in h:
                        return i
            return -1
        cProj = col("项目名称")
        cOwner = col("项目负责人")
        cOrg = col("局级单位")
        cEvalDate = col("评标日期")
        cRoom = col("评标室")
        cOpen = col("开标日期")
        cPlan = col("计划评标日期")
        cHours = col("计划评标时长")
        cNote = col("备注")
        cSeq = col("序号")
        for r in body:
            if cProj < 0 or cProj >= len(r):
                continue
            proj = (r[cProj] or "").strip()
            def gv(i):
                return (r[i] or "").strip() if 0 <= i < len(r) else ""
            eval_date = gv(cEvalDate)
            if not proj or not eval_date:
                continue  # 流标/无评标日期的排除
            records.append({
                "seq": gv(cSeq),
                "org": gv(cOrg),
                "owner": gv(cOwner),
                "project": proj,
                "openDate": gv(cOpen),
                "planDate": gv(cPlan),
                "planHours": gv(cHours),
                "evalDate": eval_date,
                "evalRoom": gv(cRoom),
                "note": gv(cNote),
                "sheet": sname,
            })

    out = {
        "source": "腾讯文档 开评标计划表",
        "docId": FILE_ID,
        "url": "https://docs.qq.com/sheet/" + FILE_ID,
        "sheets": sheet_meta,
        "records": records,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print("WROTE", OUT)
    print("SHEETS", [s["name"] for s in sheet_meta])
    print("RECORDS", len(records))
    owners = sorted(set(r["owner"] for r in records if r["owner"]))
    print("OWNERS", owners)


if __name__ == "__main__":
    main()
