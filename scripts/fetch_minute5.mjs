#!/usr/bin/env node
/**
 * 5 分钟动态退出策略假设——数据采集 sidecar（2026-12-04 用户授权新建链路）。
 *
 * 纪律：
 *   1. 本脚本只采集/落盘，不产出策略结论。策略假设与证据门槛写在 data/minute5_index.json
 *      的 hypothesis 段；门槛未满足前 validate_minute5_exit.mjs 只能输出 HYPOTHESIS_ONLY。
 *   2. T 日收盘 buildCandidates(T) 出信号 → **T+1 交易日开盘买入** → T+1 日内动态退出。
 *      本脚本在每个交易日 D 收盘后采集 D 的 5 分钟 K，采集对象 = D-1 与 D 两日生产候选
 *      的并集：D-1 候选用于 T+1 退出验证，D 候选用于下一交易日验证。绝不用 D 日分钟 K
 *      评估 D 日收盘信号。
 *   3. 重档写 data/.minute5/<trade_date>.json（gitignore，Pi 本地持久 + R2 备份）；
 *      只把轻量索引 data/minute5_index.json 入库。禁止把分钟重档塞进 git。
 *   4. 幂等：同日档存在即跳过，--force 才覆盖；覆盖率不足不落空档（宁缺毋假）。
 *
 * 用法：node scripts/fetch_minute5.mjs [--date YYYY-MM-DD] [--force] [--dry-run]
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { buildCandidates } from '../src/picks.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ARCHIVE = join(ROOT, 'data/archive.json');
const DIR = join(ROOT, 'data/.minute5');
const INDEX = join(ROOT, 'data/minute5_index.json');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const HOSTS = [
  'push2his.eastmoney.com', '1.push2his.eastmoney.com', '2.push2his.eastmoney.com',
  '7.push2his.eastmoney.com', '82.push2his.eastmoney.com', '84.push2his.eastmoney.com',
];
const CONCURRENCY = 8;
const MIN_COVERAGE = 0.60;   // 低于此覆盖率不落档（接口全挂/大面积停牌都不冒充完整日）
const MIN_BARS = 20;         // 与探索性检验一致：当日至少 20 根 5 分钟 K 才算有效交易

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}
const force = process.argv.includes('--force');
const dryRun = process.argv.includes('--dry-run');

function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadArchiveDays() {
  const j = JSON.parse(readFileSync(ARCHIVE, 'utf8'));
  const days = Array.isArray(j?.all_days) ? j.all_days : [];
  if (!days.length) throw new Error('data/archive.json 无 all_days');
  return days;
}

/** 采集对象：D-1 与 D 两日生产候选并集；D-1 的退出验证不能缺票。 */
function collectTargets(days, date) {
  const di = days.findIndex((d) => d && d.trade_date === date);
  if (di < 0) throw new Error(`archive 无交易日 ${date}`);
  const signalDates = [days[di - 1]?.trade_date, date].filter(Boolean);
  const map = new Map();
  for (const sd of signalDates) {
    const day = days.find((d) => d && d.trade_date === sd);
    if (!day) continue;
    for (const c of buildCandidates(day)) {
      const code = String(c.code || '').padStart(6, '0');
      if (!/^\d{6}$/.test(code)) continue;
      const cur = map.get(code) || {
        code, name: c.name || code, signalDates: [], isZt: !!c.isZt,
        streak: Number.isFinite(+c.streak) ? +c.streak : null,
      };
      if (!cur.signalDates.includes(sd)) cur.signalDates.push(sd);
      cur.isZt = cur.isZt || !!c.isZt;
      if (c.streak != null) cur.streak = Number.isFinite(+c.streak) ? +c.streak : cur.streak;
      map.set(code, cur);
    }
  }
  return { signalDates, targets: [...map.values()].sort((a, b) => a.code.localeCompare(b.code)) };
}

function secid(code) {
  const c = String(code);
  if (/^(6|9)/.test(c)) return '1.' + c;
  if (/^(0|3|4|8)/.test(c)) return '0.' + c;
  return null;
}

/** 东财 5 分钟前复权 K；多镜像重试，返回仅目标交易日的紧凑行。 */
async function fetchOne(code, date) {
  const sid = secid(code);
  if (!sid) return [];
  const urlTail = `/api/qt/stock/kline/get?secid=${sid}&klt=5&fqt=1&lmt=600&end=20500101` +
    '&fields1=f1,f2,f3,f4,f5&fields2=f51,f52,f53,f54,f55,f56,f57';
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const host of HOSTS) {
      try {
        const res = await fetch('https://' + host + urlTail, {
          headers: { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) continue;
        const j = await res.json();
        const rows = j?.data?.klines;
        if (!Array.isArray(rows) || !rows.length) continue;
        const out = [];
        for (const line of rows) {
          const p = String(line).split(',');
          const t = p[0];
          if (!t || !t.startsWith(date)) continue;
          const o = +p[1], c = +p[2], h = +p[3], l = +p[4];
          if (![o, c, h, l].every(Number.isFinite)) continue;
          const vol = Number.isFinite(+p[5]) ? +p[5] : 0;
          const amt = Number.isFinite(+p[6]) ? +p[6] : 0;
          out.push([t, +o.toFixed(3), +c.toFixed(3), +h.toFixed(3), +l.toFixed(3), vol, amt]);
        }
        if (out.length) return out.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      } catch { /* 镜像失败 → 下一台 */ }
    }
    if (attempt === 0) await sleep(400);
  }
  return [];
}

async function fetchAll(targets, date) {
  const symbols = {};
  let done = 0;
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const batch = targets.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (t) => {
      const bars = await fetchOne(t.code, date);
      if (bars.length >= MIN_BARS) symbols[t.code] = { ...t, bars };
    }));
    done += batch.length;
    if (done % 100 < CONCURRENCY || done === targets.length) {
      console.error(`[minute5] ${done}/${targets.length} 已处理，有效 ${Object.keys(symbols).length}`);
    }
  }
  return symbols;
}

function hypothesisMeta() {
  return {
    id: 'minute5-dynamic-exit-first-board-v1',
    status: 'HYPOTHESIS_ONLY',
    signal: 'T 日收盘 buildCandidates(T)（生产同源）',
    entry: 'T+1 第一根 5 分钟 K 开盘价买入，扣 0.15% 往返成本',
    exits: [
      { id: 'r1', rule: '+2% 止盈 / -1% 止损', caliber: '5分钟K无法判定同根先后，验收必须使用止损优先保守口径' },
      { id: 'r2', rule: '第4根起收盘价跌破累计(开+收)/2均值卖出' },
      { id: 'r3', rule: '当日收盘卖' },
    ],
    focusGroup: '首板（isZt && streak===1）',
    gate: {
      minDays: 90,
      bhQD05: true,
      trainUpAbove50: true,
      testUpAbove50: true,
      dayMedianPositiveRateMin: 60,
      monthPositiveRateMin: 60,
      minMonths: 6,
      conservativeStopFirstForR1: true,
      note: '门槛未达或任一子项不通过，只能输出 HYPOTHESIS_ONLY；不得写成已验证策略结论。',
    },
  };
}

function loadIndex() {
  try {
    const j = JSON.parse(readFileSync(INDEX, 'utf8'));
    if (j && Array.isArray(j.days)) return j;
  } catch { /* 首次建索引 */ }
  return {
    schemaVersion: 1,
    updatedAt: null,
    caliber: {
      provider: 'eastmoney', endpoint: 'push2his /api/qt/stock/kline/get',
      klt: 5, fqt: 1, fields: 'f51..f57', storage: 'data/.minute5/<trade_date>.json',
      note: '重档 gitignore + R2 备份；只有本索引入库。',
    },
    hypothesis: hypothesisMeta(),
    days: [],
  };
}

function upsertDay(index, rec) {
  const i = index.days.findIndex((d) => d.tradeDate === rec.tradeDate);
  if (i >= 0) index.days[i] = rec; else index.days.push(rec);
  index.days.sort((a, b) => String(a.tradeDate).localeCompare(String(b.tradeDate)));
  index.updatedAt = new Date().toISOString();
}

async function main() {
  const days = loadArchiveDays();
  const date = arg('--date') || days.at(-1).trade_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`非法日期 ${date}`);
  const dayFile = join(DIR, `${date}.json`);
  if (existsSync(dayFile) && !force) {
    console.log(`[minute5] ${date} 已采集，跳过（--force 覆盖）`);
    return;
  }
  const { signalDates, targets } = collectTargets(days, date);
  if (!targets.length) throw new Error(`${date} 无采集对象（候选池空）`);
  console.error(`[minute5] ${date} 信号日 ${signalDates.join(',')} 目标 ${targets.length} 只`);
  if (dryRun) { console.log(JSON.stringify({ date, signalDates, n: targets.length, codes: targets.slice(0, 20).map((t) => t.code) }, null, 2)); return; }
  const symbols = await fetchAll(targets, date);
  const coverage = symbols.length / targets.length;
  if (coverage < MIN_COVERAGE) {
    console.error(`[minute5] ${date} 覆盖率 ${(coverage * 100).toFixed(1)}% < ${MIN_COVERAGE * 100}%——不落档（宁缺毋假）`);
    process.exitCode = 2;
    return;
  }
  const rec = {
    schemaVersion: 1,
    tradeDate: date,
    capturedAt: new Date().toISOString(),
    source: { provider: 'eastmoney', klt: 5, fqt: 1, url: 'push2his /api/qt/stock/kline/get' },
    signalDates,
    targetCount: targets.length,
    okCount: Object.keys(symbols).length,
    coverage: +coverage.toFixed(4),
    minBars: Math.min(...Object.values(symbols).map((s) => s.bars.length)),
    maxBars: Math.max(...Object.values(symbols).map((s) => s.bars.length)),
    symbols,
  };
  mkdirSync(DIR, { recursive: true });
  const text = JSON.stringify(rec);
  atomicWrite(dayFile, text);
  const index = loadIndex();
  upsertDay(index, {
    tradeDate: date,
    capturedAt: rec.capturedAt,
    file: `data/.minute5/${date}.json`,
    sha256: sha256(text),
    targetCount: rec.targetCount,
    okCount: rec.okCount,
    coverage: rec.coverage,
    minBars: rec.minBars,
    maxBars: rec.maxBars,
    signalDates,
  });
  atomicWrite(INDEX, JSON.stringify(index, null, 2) + '\n');
  console.log(`[minute5] ${date} 落档：${rec.okCount}/${rec.targetCount} 只，覆盖 ${(coverage * 100).toFixed(1)}%，bars ${rec.minBars}~${rec.maxBars}`);
}

main().catch((e) => { console.error('[minute5] 失败:', e && e.stack || e); process.exit(1); });
