#!/usr/bin/env node
// ── 模拟「实盘跟单」企微推送（2026-12-02 用户授权）────────────────────────
//
// 用法：
//   node scripts/sim_signal_push.mjs --dry-run   # 只在本机预览，不发企微
//   node scripts/sim_signal_push.mjs             # 经 OPS_WEBHOOK 真发【模拟】消息
//   node scripts/sim_signal_push.mjs --data data/reco_picks_latest.json
//
// 硬边界（与真实 signal_sync 严格隔离）：
//   · 买价 = data/reco_picks_latest.json::picks[].auction.jjPrice（9:25 竞价匹配价）；
//     缺档沿用既有兜底文案「预估未取到（T+1 按真实收盘价撮合）」，绝不猜价。
//   · 仓位 = suggestWeight；止损固定 -8%（相对换手逻辑继续锁死，不启用）。
//   · 每条消息带【模拟】前缀 + 明确「不涉及真实账户」说明。
//   · 只复用 src/ai_report_push.js 的 buildSignalSyncReports / pushReports 生成与出口，
//     但 pushReports 传 stateFile:null → **不读写生产去重指纹档**，同内容重跑照推。
//   · 不 import paper.js / 不写 account.json / 不挂 EOD / 不新建任何 trading channel。
//   · 推送失败永不 throw（与既有推送纪律一致）；参数/读档错误才 exit 1。
//
// 当前数据面只覆盖模拟「买入」：卖出信号没有独立授权数据源，脚本不伪造卖出指令。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildSignalSyncReports, pushReports, renderPushText, PUSH_CONSTS,
} from '../src/ai_report_push.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DATA = joinRoot('data', 'reco_picks_latest.json');
const STOP_LABEL = '-8%';
const SIM_PREFIX = '【模拟】';
const SIM_NOTE = '说明：模拟推送，不涉及真实账户，不构成投资建议。';

function joinRoot(...parts) { return resolve(ROOT, ...parts); }
const finite = (v) => (v == null || v === '' || !Number.isFinite(+v)) ? null : +v;

/**
 * 把推荐票投影成模拟买入报告（纯函数，零 IO）。
 * @param {object} raw reco_picks_latest.json 解析结果
 * @param {{date?:string, stopLabel?:string}} opts
 * @returns {Array<object>} 已加【模拟】前缀的 signal_sync 报告
 */
export function buildSimBuyReports(raw, { date, stopLabel = STOP_LABEL } = {}) {
  const picks = Array.isArray(raw && raw.picks) ? raw.picks : [];
  const buys = picks
    .filter((p) => p && /^\d{6}$/.test(String(p.code || '')))
    .map((p) => {
      const jj = finite(p.auction && p.auction.jjPrice);
      const pct = finite(p.suggestWeight);
      return {
        code: String(p.code),
        name: p.name || String(p.code),
        // 关键：有 jjPrice 才给价；没给就传 null → 既有 builder 走兜底文案，不猜价。
        price: (jj != null && jj > 0) ? jj : null,
        // suggestWeight 缺席时留给既有 builder 的 0.1 默认值，不在本脚本另拍一个仓位。
        pct: pct == null ? undefined : pct,
      };
    });
  const base = buildSignalSyncReports({ date: date || (raw && raw.date), buys, stopLabel });
  return base.map((r) => {
    let text = SIM_PREFIX + (r.payload && r.payload.text ? r.payload.text : '');
    // 竞价匹配价不是「含滑点价」：把 builder 的通用措辞换成真实来源，避免口径误导。
    text = text.replace('买价：≈', '买价：').replace('（含滑点）', '（9:25 竞价匹配价 jjPrice）');
    return { ...r, payload: { ...(r.payload || {}), text: text + '\n' + SIM_NOTE } };
  });
}

/**
 * 执行模拟推送（唯一副作用：可选的一次企微 HTTP）。
 * @param {{dataFile?:string, env?:object, fetchImpl?:Function, dryRun?:boolean,
 *          log?:Function, now?:Date}} opts
 */
export async function runSimSignalPush({
  dataFile = DEFAULT_DATA,
  env = process.env,
  fetchImpl,
  dryRun = false,
  log = console.log,
  now = new Date(),
} = {}) {
  const raw = JSON.parse(readFileSync(dataFile, 'utf8'));
  const reports = buildSimBuyReports(raw);
  const messages = reports.map((r) => renderPushText(r));
  if (!reports.length) {
    log(`[模拟跟单] ${raw.date || '—'} 无有效推荐票（picks 空或代码非 6 位），不发送。`);
    return { reports, messages, result: null, dryRun };
  }
  if (dryRun) {
    log(`[模拟跟单·预览] ${raw.date || '—'} 共 ${messages.length} 条（只预览，未发企微、未落任何状态）`);
    messages.forEach((m) => log(m));
    return { reports, messages, result: null, dryRun: true };
  }
  const result = await pushReports(reports, {
    env,
    fetchImpl,
    stateFile: null, // 铁律：模拟推送绝不写 data/reports/push_state.json
    now,
    suppressAiBrief: true,
    delayMs: 0,
  });
  for (const r of result.results) {
    log(`[模拟跟单] ${r.type} ${r.date}: ${r.pushed ? '已推送' : '未推送'}（${r.reason}）`);
  }
  log(`[模拟跟单] 完成：推 ${result.pushed} / 跳 ${result.skipped} · 通道 ${PUSH_CONSTS.WEBHOOK_ENV}${env?.[PUSH_CONSTS.WEBHOOK_ENV] ? '' : '（未配置 → 不发送）'} · 不写账户、不记去重指纹、不进 EOD。`);
  return { reports, messages, result, dryRun: false };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：node scripts/sim_signal_push.mjs [--dry-run] [--data <path>]');
  } else {
    const dryRun = argv.includes('--dry-run');
    const i = argv.indexOf('--data');
    const dataFile = (i >= 0 && argv[i + 1]) ? resolve(ROOT, argv[i + 1]) : DEFAULT_DATA;
    try {
      await runSimSignalPush({ dataFile, dryRun });
    } catch (e) {
      console.error(`[模拟跟单] 读档/生成失败：${e?.message || e}`);
      process.exitCode = 1;
    }
  }
}
