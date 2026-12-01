#!/usr/bin/env node
// ── 推荐票「模拟委托记录」企微推送（2026-12-02 用户纠正后的唯一口径）────────
//
// 用法：
//   node scripts/sim_order_push.mjs --dry-run   # 只在本机预览，不发企微
//   node scripts/sim_order_push.mjs             # 经 OPS_WEBHOOK 真发【模拟】记录
//   node scripts/sim_order_push.mjs --picks <path> --account <path>
//
// 推送对象 = 推荐票的模拟委托记录（data/reco_picks_latest.json），不是推荐买入信号，
// 也不是 paper 账户里的历史委托。记录生成与工作台页面共用 src/sim_order_shared.js：
//   · 买价 = auction.jjPrice（9:25 竞价匹配价），缺档如实标注、不猜价；
//   · 仓位 = suggestWeight，数量 = 模拟账户可用现金 × 仓位 ÷ 匹配价，向下取整到 100 股；
//   · 状态固定 sim_pending（模拟待撮合），T+1 按真实收盘价撮合；止损固定 -8%。
//
// 硬边界：只读 picks/account 两个 JSON；不写账户、不下单、不撮合、不挂 EOD；
// 复用 pushReports 但 stateFile:null → 不读写生产去重指纹，同内容重跑照推。

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSimOrders, buildSimOrderMessage } from '../src/sim_order_shared.js';
import { pushReports, renderPushText, PUSH_CONSTS } from '../src/ai_report_push.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PICKS = resolve(ROOT, 'data', 'reco_picks_latest.json');
const DEFAULT_ACCOUNT = resolve(ROOT, 'data', 'paper', 'account.json');

/**
 * 生成一条完整的模拟委托记录报文（纯函数，零 IO）。
 * @param {object} picksRaw reco_picks_latest.json
 * @param {object} acctRaw  data/paper/account.json（只读 cash）
 * @returns {{orders:Array, reports:Array, messages:Array}}
 */
export function buildSimOrderPush(picksRaw, acctRaw) {
  const cash = acctRaw && Number.isFinite(+acctRaw.cash) ? +acctRaw.cash : null;
  const orders = buildSimOrders(picksRaw, cash);
  const text = buildSimOrderMessage(picksRaw, orders, { cash });
  const report = {
    report_type: 'signal_sync',
    date: (picksRaw && picksRaw.date) || null,
    trigger: 'schedule',
    status: 'ok',
    generated_at: new Date().toISOString(),
    payload: { text },
  };
  return { orders, reports: [report], messages: [renderPushText(report)] };
}

/**
 * 执行推送（唯一副作用：可选的一次企微 HTTP；绝不落盘）。
 */
export async function runSimOrderPush({
  picksFile = DEFAULT_PICKS,
  accountFile = DEFAULT_ACCOUNT,
  env = process.env,
  fetchImpl,
  dryRun = false,
  log = console.log,
  now = new Date(),
} = {}) {
  const picksRaw = JSON.parse(readFileSync(picksFile, 'utf8'));
  let acctRaw = null;
  try { acctRaw = JSON.parse(readFileSync(accountFile, 'utf8')); }
  catch { acctRaw = null; } // 账户档读不到 → 现金未取到，数量显示 —，推送照常
  const { orders, reports, messages } = buildSimOrderPush(picksRaw, acctRaw);
  if (dryRun) {
    log(`[模拟委托·预览] ${picksRaw.date || '—'} 共 ${orders.length} 笔推荐票模拟委托（只预览，未发企微、未落任何状态）`);
    messages.forEach((m) => log(m));
    return { orders, reports, messages, result: null, dryRun: true };
  }
  const result = await pushReports(reports, {
    env,
    fetchImpl,
    stateFile: null, // 铁律：不写 data/reports/push_state.json
    now,
    suppressAiBrief: true,
    delayMs: 0,
  });
  for (const r of result.results) {
    log(`[模拟委托] ${r.type} ${r.date}: ${r.pushed ? '已推送' : '未推送'}（${r.reason}）`);
  }
  log(`[模拟委托] 完成：推 ${result.pushed} / 跳 ${result.skipped} · 通道 ${PUSH_CONSTS.WEBHOOK_ENV}${env?.[PUSH_CONSTS.WEBHOOK_ENV] ? '' : '（未配置 → 不发送）'} · 记录 ${orders.length} 笔 · 不写账户、不记去重指纹、不进 EOD。`);
  return { orders, reports, messages, result, dryRun: false };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：node scripts/sim_order_push.mjs [--dry-run] [--picks <path>] [--account <path>]');
  } else {
    const dryRun = argv.includes('--dry-run');
    const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
    const picksArg = arg('--picks');
    const accountArg = arg('--account');
    try {
      await runSimOrderPush({
        picksFile: picksArg ? resolve(ROOT, picksArg) : DEFAULT_PICKS,
        accountFile: accountArg ? resolve(ROOT, accountArg) : DEFAULT_ACCOUNT,
        dryRun,
      });
    } catch (e) {
      console.error(`[模拟委托] 读档/生成失败：${e?.message || e}`);
      process.exitCode = 1;
    }
  }
}
