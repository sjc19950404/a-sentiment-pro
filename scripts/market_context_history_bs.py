#!/usr/bin/env python3
"""market_context_history.json 的 Baostock 兜底重建器。

只在东财 push2his 不可达时由 scripts/market_context_history.mjs 调用。
口径与 Node 主源一致：250 日成交额分位 / 20 日波动分位 / 250 日指数位置；
已落档历史按日期保留，只补新日期，避免把 7416 行历史截成 320 行。
"""
import json
import math
import os
from datetime import datetime, timezone

import baostock as bs

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'data', 'market_context_history.json')
LMT = 320
WINDOW = 250
VOL_N = 20
CODES = [('sh.000001', 'sh'), ('sz.399106', 'sz')]


def r1(x):
    return None if x is None else math.floor(x * 10 + 0.5) / 10


def r2(x):
    return None if x is None else math.floor(x * 100 + 0.5) / 100


def pct_rank(x, arr):
    if len(arr) < 60:
        return None
    le = sum(1 for v in arr if v <= x)
    return r1(le / len(arr) * 100)


def fetch(code):
    rs = bs.query_history_k_data_plus(code, 'date,close,amount', '1990-01-01', '2050-01-01', frequency='d', adjustflag='3')
    if rs.error_code != '0':
        raise RuntimeError(f'{code} baostock error {rs.error_code}: {rs.error_msg}')
    out = []
    while rs.next():
        d = rs.get_row_data()
        try:
            out.append({'date': d[0], 'close': float(d[1]), 'amount': float(d[2])})
        except (ValueError, TypeError, IndexError):
            continue
    if len(out) < WINDOW + VOL_N:
        raise RuntimeError(f'{code} 数据不足：{len(out)} 根（需 ≥{WINDOW + VOL_N}）')
    return out[-LMT:]


def main():
    lg = bs.login()
    if lg.error_code != '0':
        raise RuntimeError(f'baostock login failed: {lg.error_code} {lg.error_msg}')
    try:
        series = {key: fetch(code) for code, key in CODES}
    finally:
        bs.logout()

    sh_by = {r['date']: r for r in series['sh']}
    sz_by = {r['date']: r for r in series['sz']}
    dates = [d for d in (r['date'] for r in series['sh']) if d in sz_by]

    new_rows = []
    for i, d in enumerate(dates):
        sh, sz = sh_by[d], sz_by[d]
        total = sh['amount'] + sz['amount']
        row = {'date': d, 'shAmount': sh['amount'], 'szAmount': sz['amount'], 'totalAmount': total}

        amt_win = [sh_by[x]['amount'] + sz_by[x]['amount'] for x in dates[max(0, i - WINDOW + 1):i + 1]]
        row['amountPct'] = pct_rank(total, amt_win)

        if i >= VOL_N:
            rets = [sh_by[dates[k]]['close'] / sh_by[dates[k - 1]]['close'] - 1 for k in range(i - VOL_N + 1, i + 1)]
            mu = sum(rets) / len(rets)
            vol20 = math.sqrt(sum((x - mu) ** 2 for x in rets) / (len(rets) - 1)) * 100
            row['vol20'] = r2(vol20)
            vol_win = []
            for j in range(VOL_N, i + 1):
                rs = [sh_by[dates[k]]['close'] / sh_by[dates[k - 1]]['close'] - 1 for k in range(j - VOL_N + 1, j + 1)]
                m = sum(rs) / len(rs)
                vol_win.append(math.sqrt(sum((x - m) ** 2 for x in rs) / (len(rs) - 1)) * 100)
            row['vol20Pct'] = pct_rank(vol20, vol_win[-WINDOW:])

        close_win = [sh_by[x]['close'] for x in dates[max(0, i - WINDOW + 1):i + 1]]
        if len(close_win) >= 60:
            lo, hi = min(close_win), max(close_win)
            row['rangePosPct'] = None if hi <= lo else r2((sh['close'] - lo) / (hi - lo) * 100)

        new_rows.append(row)

    existing = {}
    try:
        with open(OUT, 'r', encoding='utf-8') as f:
            old = json.load(f)
        existing = {r['date']: r for r in old.get('rows', [])}
    except Exception:
        old = {}

    added = 0
    for row in new_rows:
        if row['date'] not in existing:
            existing[row['date']] = row
            added += 1
    rows = [existing[k] for k in sorted(existing)]

    meta = dict(old.get('meta') or {})
    meta['source'] = meta.get('source', 'eastmoney push2his klt=101 fqt=1')
    meta['fallbackSource'] = 'baostock daily close/amount adjustflag=3（东财 push2his 不可达时兜底）'
    meta['fallbackAt'] = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    meta.setdefault('window', WINDOW)
    meta.setdefault('volN', VOL_N)
    meta.setdefault('口径', [
        '成交额=上证综指+深证综指当日成交额之和（元），北交所不计入',
        '分位=当日值在含当日的滚动250日窗口内的百分位（0~100）',
        'vol20=上证综指20日日收益标准差(%)；rangePosPct=收盘在250日收盘区间内的相对位置(%)',
        '只读留存，不产生信号，不触发交易；回场触发判定仍为人工/事件信号',
    ])

    out = {
        'kind': 'market-context-history',
        'version': 1,
        'updatedAt': datetime.now(timezone.utc).date().isoformat(),
        'meta': meta,
        'rows': rows,
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1)

    last = rows[-1]
    print(
        f"市场背景采集完成（Baostock 兜底）：{len(rows)} 行（新增 {added} 行，截至 {last['date']}）"
        f"成交额分位 {last.get('amountPct', '—')}｜vol20 {last.get('vol20', '—')}%"
        f"(分位 {last.get('vol20Pct', '—')})｜指数位置 {last.get('rangePosPct', '—')}%"
    )


if __name__ == '__main__':
    main()
