#!/usr/bin/env node
/**
 * 5 分钟动态退出策略假设——严格验证器（2026-12-04 用户授权新建链路）。
 *
 * 只读 data/archive.json + data/.minute5/<entry_date>.json，按同一口径重建：
 *   T 日收盘 buildCandidates(T) 信号 → T+1 第一根 5 分钟 K 开盘买入（扣 0.15%）
 *   → T+1 日内三种退出（r1 保守止损优先 / r2 分时均价跌破 / r3 收盘卖）。
 *
 * 输出只有两种状态：
 *   HYPOTHESIS_ONLY —— 默认状态。数据不足、FDR 不过、样本外不过、逐日/逐月不稳，均属此类。
 *   STRATEGY_CANDIDATE —— 仅在 focus 组的某个退出规则同时通过全部硬门槛时给出。
 * 本脚本不自动接生产信号、不下单、不改策略参数；STRATEGY_CANDIDATE 只代表可按用户拍板进入
 * 下一轮人工复核，不代表已经实盘有效。
 *
 * 用法：node scripts/validate_minute5_exit.mjs [--min-days 90] [--out data/minute5_validation.json]
 */
import { readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { buildCandidates } from '../src/picks.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ARCHIVE = join(ROOT, 'data/archive.json');
const MINUTE_DIR = join(ROOT, 'data/.minute5');
const COST = 0.15;
const DEFAULT_GATE = {
  minDays: 90,
  bhQD05: true,
  trainUpAbove50: true,
  testUpAbove50: true,
  dayMedianPositiveRateMin: 60,   // 百分比，与 stats.dayMedianPositiveRate 同口径
  monthPositiveRateMin: 60,
  minMonths: 6,
  conservativeStopFirstForR1: true,
};

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const r2 = (v) => Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
function med(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return r2(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}
function stat(a) {
  const up = a.filter((v) => v > 0).length;
  return {
    n: a.length, med: med(a),
    avg: a.length ? r2(a.reduce((x, y) => x + y, 0) / a.length) : null,
    up: a.length ? r2(up / a.length * 100) : null,
  };
}
/** 二项检验正态近似（H0: 上涨率=50%），供 BH-FDR 排序使用。 */
export function binomP(k, n) {
  if (!n) return 1;
  const z = (k / n - 0.5) / Math.sqrt(0.25 / n);
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp(-z * z / 2);
  const p = 2 * d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return Math.max(0, Math.min(1, p));
}
export function bhFDR(items) {
  const sorted = [...items].sort((a, b) => a.p - b.p);
  let prev = 1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    prev = Math.min(prev, sorted[i].p * sorted.length / (i + 1));
    sorted[i].q = prev;
  }
  return items.map((x) => ({ ...x, q: sorted.find((s) => s.key === x.key)?.q ?? 1 }));
}
function exits(bars) {
  const entry = bars[0][1];
  if (!(entry > 0)) return null;
  const tp = entry * 1.02, sl = entry * 0.99;
  let r1p = null, r1c = null;
  for (const b of bars) {
    const hitTP = b[3] >= tp, hitSL = b[2] <= sl;
    if (r1p === null) r1p = hitTP ? 1.85 : (hitSL ? -1.15 : null);
    if (r1c === null) r1c = (hitTP && hitSL) || hitSL ? -1.15 : (hitTP ? 1.85 : null);
    if (r1p !== null && r1c !== null) break;
  }
  const close = (last) => (last / entry - 1) * 100 - COST;
  const last = bars.at(-1)[2];
  r1p ??= close(last);
  r1c ??= close(last);
  let cum = 0;
  let r2v = null;
  for (let i = 0; i < bars.length; i++) {
    cum += (bars[i][1] + bars[i][2]) / 2;
    const ma = cum / (i + 1);
    if (i >= 3 && bars[i][2] < ma) { r2v = close(bars[i][2]); break; }
  }
  r2v ??= close(last);
  return { r1p, r1c, r2: r2v, r3: close(last) };
}
function groupsOf(c) {
  const g = [['all', true], ['zt', !!c.isZt], ['streak2', Number.isFinite(+c.streak) && +c.streak >= 2]];
  if (c.isZt && Number.isFinite(+c.streak) && +c.streak === 1) g.push(['first', true]);
  if (!c.isZt && Number.isFinite(+c.netWan) && +c.netWan > 0) g.push(['nonzt_fund', true]);
  return g;
}
const RULES = [
  { id: 'r1_conservative', primary: true, note: '同根5分钟K同时触及止盈止损按止损成交' },
  { id: 'r2_ma_break', primary: true, note: '第4根起收盘跌破累计分时均价' },
  { id: 'r3_close', primary: true, note: '收盘卖' },
  { id: 'r1_optimistic', primary: false, note: '诊断上界：同根同时触及按止盈成交，不参与验收' },
];
function ruleValue(row, id) {
  return row[id === 'r1_conservative' ? 'r1c' : id === 'r1_optimistic' ? 'r1p' : id];
}
/** 硬门槛判定：focus=首板；只要有一个 primary 退出规则全过即给出 STRATEGY_CANDIDATE。 */
export function decideStatus(stats, gate = DEFAULT_GATE) {
  const reasons = [];
  if (stats.days < gate.minDays) reasons.push(`入场日 ${stats.days} < ${gate.minDays}`);
  if (stats.months < gate.minMonths) reasons.push(`月份 ${stats.months} < ${gate.minMonths}`);
  const focus = stats.groups.filter((s) => s.group === 'first' && s.rule.primary);
  if (!focus.length) reasons.push('无首板 primary 规则统计');
  const pass = focus.filter((s) => {
    const ok = s.n >= 30 && s.q < 0.05 && s.trainUp > 50 && s.testUp > 50 &&
      s.dayMedianPositiveRate >= gate.dayMedianPositiveRateMin &&
      s.monthPositiveRate >= gate.monthPositiveRateMin;
    return ok;
  });
  if (!pass.length) reasons.push('首板 primary 规则无一同时通过 FDR/train/test/逐日/逐月门槛');
  // 硬门槛（天数/月份）与逐规则门槛必须同时成立——不能因为某条规则漂亮就跨过样本量闸。
  const hardOk = stats.days >= gate.minDays && stats.months >= gate.minMonths;
  return {
    status: hardOk && pass.length ? 'STRATEGY_CANDIDATE' : 'HYPOTHESIS_ONLY',
    passed: hardOk ? pass.map((s) => `${s.group}:${s.rule.id}`) : [],
    reasons,
  };
}

function loadDays() {
  const j = JSON.parse(readFileSync(ARCHIVE, 'utf8'));
  if (!Array.isArray(j?.all_days)) throw new Error('archive 无 all_days');
  return j.all_days;
}

function buildRows(days) {
  const rows = [];
  for (let i = 0; i + 1 < days.length; i++) {
    const signalDate = days[i].trade_date;
    const entryDate = days[i + 1].trade_date;
    const file = join(MINUTE_DIR, `${entryDate}.json`);
    if (!existsSync(file)) continue;
    const md = JSON.parse(readFileSync(file, 'utf8'));
    const barsByCode = md?.symbols || {};
    for (const c of buildCandidates(days[i])) {
      const code = String(c.code || '').padStart(6, '0');
      const bars = barsByCode[code]?.bars;
      if (!Array.isArray(bars) || bars.length < 20) continue;
      const ex = exits(bars);
      if (!ex) continue;
      for (const [g, ok] of groupsOf(c)) {
        if (!ok) continue;
        rows.push({ group: g, signalDate, entryDate, code, ...ex });
      }
    }
  }
  return rows;
}

function summarize(rows) {
  const entryDates = [...new Set(rows.map((r) => r.entryDate))].sort();
  const split = Math.max(1, Math.floor(entryDates.length * 0.7));
  const trainSet = new Set(entryDates.slice(0, split));
  const testSet = new Set(entryDates.slice(split));
  const combos = [];
  for (const group of [...new Set(rows.map((r) => r.group))].sort()) {
    for (const rule of RULES) {
      const subset = rows.filter((r) => r.group === group);
      const arr = subset.map((r) => ruleValue(r, rule.id)).filter(Number.isFinite);
      if (!arr.length) continue;
      const k = arr.filter((v) => v > 0).length;
      const byDate = new Map();
      subset.forEach((r) => {
        const v = ruleValue(r, rule.id);
        if (!Number.isFinite(v)) return;
        if (!byDate.has(r.entryDate)) byDate.set(r.entryDate, []);
        byDate.get(r.entryDate).push(v);
      });
      const dayMeds = [...byDate.values()].map(med).filter((v) => v !== null);
      const byMonth = new Map();
      subset.forEach((r) => {
        const v = ruleValue(r, rule.id);
        if (!Number.isFinite(v)) return;
        const m = r.entryDate.slice(0, 7);
        if (!byMonth.has(m)) byMonth.set(m, []);
        byMonth.get(m).push(v);
      });
      const monthStats = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([m, a]) => ({ month: m, ...stat(a) }));
      const key = `${group}:${rule.id}`;
      combos.push({
        key, group, rule: { id: rule.id, primary: rule.primary, note: rule.note },
        ...stat(arr),
        p: binomP(k, arr.length),
        trainUp: stat(subset.filter((r) => trainSet.has(r.entryDate)).map((r) => ruleValue(r, rule.id)).filter(Number.isFinite)).up,
        testUp: stat(subset.filter((r) => testSet.has(r.entryDate)).map((r) => ruleValue(r, rule.id)).filter(Number.isFinite)).up,
        dayCount: dayMeds.length,
        dayMedianPositiveRate: dayMeds.length ? r2(dayMeds.filter((v) => v > 0).length / dayMeds.length * 100) : null,
        monthPositiveRate: monthStats.length ? r2(monthStats.filter((m) => m.up > 50 && m.med > 0).length / monthStats.length * 100) : null,
        months: monthStats.length,
        byMonth: monthStats,
      });
    }
  }
  const withQ = bhFDR(combos.map((c) => ({ key: c.key, p: c.p })));
  const qMap = new Map(withQ.map((x) => [x.key, x.q]));
  return {
    days: entryDates.length,
    months: new Set(entryDates.map((d) => d.slice(0, 7))).size,
    trainDays: trainSet.size,
    testDays: testSet.size,
    groups: combos.map((c) => ({ ...c, q: qMap.get(c.key) })),
  };
}

function main() {
  const minDays = Number(arg('--min-days', String(DEFAULT_GATE.minDays)));
  const gate = { ...DEFAULT_GATE, minDays };
  const rows = buildRows(loadDays());
  const s = summarize(rows);
  const decision = decideStatus(s, gate);
  const out = {
    status: decision.status,
    reason: decision.reasons.length ? decision.reasons.join('；') : '全部硬门槛通过（仍需人工复核，不自动接策略）',
    passed: decision.passed,
    meta: { records: rows.length, gate, note: '本文件只做验证，不改生产；STRATEGY_CANDIDATE 不等于实盘结论。' },
    stats: s,
  };
  const text = JSON.stringify(out, null, 2) + '\n';
  const outFile = arg('--out');
  if (outFile) {
    const tmp = outFile + '.tmp';
    writeFileSync(tmp, text);
    renameSync(tmp, outFile);
    console.log(`[minute5-validate] ${out.status} → ${outFile}`);
  } else {
    console.log(text);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
