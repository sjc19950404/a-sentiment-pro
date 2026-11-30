#!/usr/bin/env node
/**
 * 纸面交易「最后一公里」（V5.3 P2）
 * ───────────────────────────────────────────────────────────────────────────
 * 每日收盘后（选股结果产出后）自动：
 *   ① 结算当日账户：盯市 + T+1 解冻 + 扫描 -8% 硬止损（settleDay 默认开启 scanStopLoss）
 *   ② 连板断板自动清仓：昨涨停、今未涨停且收跌的持仓，清掉可卖部分
 *   ③ 自动建仓：仅当「情绪档位允许新建」且「regime 非风控盖帽（shift/ebb/ice）」时，
 *      取 recommendPicks 前 N 只（默认 3，每只按总资产 10%）经 batchSubmit 建仓
 *      （batchSubmit 自带龙虎榜前置过滤 + 单票/总仓上限等风控闸，被拦会记 blocked）
 *   ④ 落盘 data/paper/account.json，并写 data/paper/review-latest.json（1/3/5 日胜率等）
 *
 * 设计纪律：缺档/失败均容错，绝不阻塞 EOD 主流程（pi_build 中本步骤即 step || true）。
 *   账户若尚未建立（data/paper/account.json 不存在）则初始化 100 万空账户。
 *
 * 环境变量（可选覆盖）：PAPER_AUTO_TOPN（默认 3）、PAPER_AUTO_PCT（默认 0.10）、
 *   PAPER_AUTO_RESPECT_REGIME（默认 1：受 regime 盖帽约束；置 0 仅看情绪档位）。
 *
 * 命令行参数：
 *   --force-trade  忽略情绪档位 / regime 双闸，强行按 topN @ pct 建仓。
 *     仅用于「过热顶部强行追高」的反向压力测试（Stress Test），非真实交易信号；
 *     被强制的建仓会在持仓上打 stress 标，复盘段可区分。正常 EOD 请勿带此参数。
 */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { atomicWriteJSON } from '../src/fsutil.js';
import { bandFor } from '../src/position_policy.js';

// 当日涨停池（可交易性过滤数据源）：ztpool_history 按日匹配 day.trade_date。
// fail-open：文件缺失/无当日条目 → 返回 null（recommendPicks 内过滤自动 no-op，零回归）。
function loadZtpoolForDay(dateStr) {
  try {
    const hist = JSON.parse(readFileSync('data/ztpool_history.json', 'utf8'));
    const key = String(dateStr == null ? '' : dateStr).replace(/\D/g, '');
    const hit = (Array.isArray(hist) ? hist : []).find((e) => e && String(e.date).replace(/\D/g, '') === key);
    return hit && Array.isArray(hit.pool) ? hit.pool : null;
  } catch { return null; }
}
/* 【2026-11-27 拍板 B】当日 9:25 竞价额（data/auction_score.json，sidecar 只读档）。
 * 按 trade_date 精确匹配；文件/当日缺失 → 返回空 Map（auctionSlip 自动降级到旧口径，零造数）。 */
function loadAuctionForDay(dateStr) {
  const out = new Map();
  try {
    const days = JSON.parse(readFileSync('data/auction_score.json', 'utf8'));
    const key = String(dateStr == null ? '' : dateStr);
    const hit = (Array.isArray(days) ? days : []).find((d) => d && String(d.trade_date) === key);
    for (const it of ((hit && hit.items) || [])) {
      if (it && it.c && Number.isFinite(+it.jjAmt) && +it.jjAmt > 0) out.set(String(it.c), +it.jjAmt);
    }
  } catch { /* 档缺失 → 空 Map */ }
  return out;
}
import { decodeArchive } from '../src/lhb_codec.js';
import {
  emptyAccount, importAccount, exportAccount, settleDay, batchSubmit, batchSell,
  accountStats, quotesFromDay, isLimitHit, normalizeExec,
} from '../src/paper.js';
import { recommendPicks, marketTier } from '../src/picks.js';
// V5.3 核心引擎调优（2026-10-28）：极寒分化惩罚 + 主线降权过滤的共享纯函数（Node 侧消费结论）。
import {
  detectClusteringBubble, computeRedIndustryRatio, buildMainLineInput, selectMainLine, penaltyApplies,
} from '../src/mainline_guard.js';
import { reviewAccount } from '../src/paper_review.js';
import { glmBuyGuard } from '../src/glm_guard.js';
import { pushReports, buildSignalSyncReports } from '../src/ai_report_push.js';
import config, { resolveAutoSinglePct } from '../src/config.js';

const ACCOUNT_FILE = new URL('../data/paper/account.json', import.meta.url);
const REVIEW_FILE = new URL('../data/paper/review-latest.json', import.meta.url);
const TOP_N = Math.max(1, Math.floor(Number(process.env.PAPER_AUTO_TOPN) || 3));
// 单票目标仓位（2026-11-09 修复）：原实现读 config.backtest.maxPos（=1，回测满仓语义），
// 导致每笔按 ~100% 净值下单（实测 999,645.58 元 = 99.98%），全被 riskGuard 的
// 「单日仓位变动 >20%」硬拒 → 决策层绿勾、执行层全 blocked、13 个交易日零成交。
// 现走 resolveAutoSinglePct()：env PAPER_AUTO_PCT > config.paper.autoSinglePct > 0.10。
const PER_POS_PCT = resolveAutoSinglePct();
const RESPECT_REGIME = (process.env.PAPER_AUTO_RESPECT_REGIME ?? '1') !== '0';
const RESTRICTIVE_REGIME = new Set(['shift', 'ebb', 'ice']);
const FORCE_TRADE = process.argv.includes('--force-trade');
const r2 = (x) => (Number.isFinite(+x) ? Math.round(+x * 100) / 100 : null);
const ts = () => new Date().toTimeString().slice(0, 8);
const step = (m) => console.log(`── ${ts()} ${m} ──`);

// 实盘跟单推送（Signal Sync）：把系统算出的买卖信号，单独成条、极简推企微（复用 OPS_WEBHOOK 通道）。
//   默认开（PAPER_SIGNAL_SYNC=0 关闭）；不改动交易核心，仅在编排层收集信号后独立推送。
const SIGNAL_SYNC = process.env.PAPER_SIGNAL_SYNC !== '0';
const signalBuys = [];   // 本日系统计算的买入信号（步骤5收集）
const signalSells = [];  // 本日系统触发的卖出信号（步骤3/4收集）
const fetchWithTimeout = (ms) => (url, opts = {}) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(t));
};

// Step 1/4 执行层现实开关（默认 ideal / 关闭，不改变线上账户既有行为）：
//   PAPER_EXEC=strict          → 启用悲观滑点(±1%) + 涨停打板概率成交（打板 30% 撤单率 + 容量门）
//   PAPER_SECTOR_LIMIT=0.3     → 启用板块暴露限制（单板块占净值 ≤30%，超出强拒买入）
//   也可一次性用 JSON：PAPER_EXEC='{"mode":"strict","sectorLimitRatio":0.3}'
const EXEC_ENV = process.env.PAPER_EXEC || '';
let EXEC_CFG = {};
try { EXEC_CFG = EXEC_ENV.trim().startsWith('{') ? JSON.parse(EXEC_ENV) : (EXEC_ENV ? { mode: EXEC_ENV } : {}); } catch { EXEC_CFG = {}; }
if (process.env.PAPER_SECTOR_LIMIT) EXEC_CFG.sectorLimitRatio = Number(process.env.PAPER_SECTOR_LIMIT) || 0;
/* 竞价额动态滑点 v2 正式启用（2026-11-30 用户拍板「接线，实施 v2」；此前拍板 B
 * 已实现但默认关）。容量项分母改用 9:25 真实竞价额（r0=0.25，7 天/1125 样本敏感性
 * 对照选定）。impactSlip 仅在 slipModel='profile' 下调用，故默认同时启用 profile；
 * PAPER_AUCTION_SLIP=0 可显式回退 flat 基线（旧线上行为零变动）。竞价额缺失的标的
 * impactSlip 自动降级旧线性口径，绝不造数。 */
if (process.env.PAPER_AUCTION_SLIP !== '0') {
  if (!EXEC_CFG.slipModel) EXEC_CFG.slipModel = 'profile';
  EXEC_CFG.auctionSlip = true;
}
const exec = normalizeExec(EXEC_CFG);
if (exec.auctionSlip) console.log(`[paper-daily] 竞价额滑点 v2 启用（slipModel=${exec.slipModel}, r0=0.25；PAPER_AUCTION_SLIP=0 可回退 flat 基线）`);
// 实盘跟单「建议买入价」的含滑点缓冲：strict 模式用其悲观滑点，否则用固定万五（万5）作保守挂单参考
const BUY_SLIP = exec.mode === 'strict' ? exec.slipNonLimit : 0.0005;
// 出场纪律 v1 开关（默认关闭；PAPER_EXIT=strict_v1 启用「隔日强制了结(连板)+移动止盈+硬止损-5%+亏损不过三」）
const EXIT_MODE = process.env.PAPER_EXIT || '';
if (exec.mode === 'strict' || exec.sectorLimitRatio > 0) {
  console.log(`[paper-daily] 执行层现实假设：mode=${exec.mode} 滑点±${(exec.slipNonLimit * 100).toFixed(0)}% 打板撤单${(exec.limitCancelRate * 100).toFixed(0)}% 板块暴露上限${(exec.sectorLimitRatio * 100).toFixed(0)}%`);
}

// ── 1. 读档案最新交易日 ──
let arch;
try { arch = decodeArchive(JSON.parse(readFileSync('data/archive.json', 'utf8'))); }
catch (e) { console.error(`[paper-daily] 档案读取失败：${e.message}`); process.exit(1); }
const days = (arch.all_days || []).filter((d) => d && d.trade_date);
if (!days.length) { console.error('[paper-daily] 档案无交易日'); process.exit(1); }
const day = days[days.length - 1];
const date = day.trade_date;
const emotionScore = day.emotion?.value ?? null;
console.log(`[paper-daily] 交易日 ${date}｜情绪分 ${emotionScore ?? '缺失'}`);

// 补丁一（V5.3·2026-10-28 收紧调参·第二种方案）：极寒分化惩罚——读取完整日的上涨家数与红盘行业占比，判定是否处于
//   妖股抱团假回暖结构。该标记仅用于「当日实时推演」（降低情绪分 + 联动选股风控），不写归档。
//   收紧：仅当「原 regime 已是 recover(回暖)/climax(高潮)」且触发极寒分化时，才扣分 + 降级；
//   neutral/ebb/ice 本就保守，不额外攻击（避免缩头乌龟）。regime 取自 signals-latest（与 step5 盖帽同口径）。
const _upCount = Number.isFinite(day?.summary?.up_count) ? day.summary.up_count : null;
const _redIndustryRatio = computeRedIndustryRatio(day?.industry);
const { isClusteringBubble, penalty } = detectClusteringBubble({ upCount: _upCount, redIndustryRatio: _redIndustryRatio });
let regimeKey = null;
try { regimeKey = JSON.parse(readFileSync('data/signals-latest.json', 'utf8'))?.dailyReport?.tag?.key || null; }
catch { console.warn('[paper-daily] 读 signals 失败，补丁一降级按保守处理（不扣分）'); }
const _applyPenalty = penaltyApplies(isClusteringBubble, regimeKey);
// 补丁三依赖：从权威主线（day.summary.main_theme）构造主线对象（含 longHuNet），经 selectMainLine 克隆打标。
const _mainLineInput = buildMainLineInput(day, day?.summary?.main_theme);
const mainLine = selectMainLine(_mainLineInput ? [_mainLineInput] : []);
// 情绪分扣分（仅作用于本次推演；原始 day.emotion 不动）：仅在 applyPenalty 时压低档位 → 缩小/不新建仓。
const effEmotionScore = emotionScore != null ? emotionScore - (_applyPenalty ? penalty : 0) : emotionScore;
if (isClusteringBubble) {
  console.log(`[paper-daily] ⚠ 极寒分化气泡：上涨家数 ${_upCount ?? '?'} < 1500 且 红盘行业占比 ${(_redIndustryRatio != null ? (_redIndustryRatio * 100).toFixed(1) : '?')}% < 10%`
    + `；regime=${regimeKey || '无'} → ${_applyPenalty ? `情绪分扣 ${penalty}（${emotionScore}→${effEmotionScore}）` : '本就保守，不额外扣分'}`
    + (mainLine ? `；主线「${mainLine.theme}」isValidMain=${mainLine.isValidMain}（龙虎榜净额 ${mainLine.longHuNet} 万）` : '；主线缺失'));
}

// ── 2. 载入 / 初始化账户 ──
let acct;
if (existsSync(fileURLToPath(ACCOUNT_FILE))) {
  try {
    const imp = importAccount(readFileSync(fileURLToPath(ACCOUNT_FILE), 'utf8'));
    if (!imp.ok) throw new Error(imp.error || '账户校验失败');
    acct = imp.account;
  }
  catch (e) { console.error(`[paper-daily] 账户读档失败，重建空账户：${e.message}`); acct = emptyAccount(1000000, date); }
} else {
  acct = emptyAccount(1000000, date);
  console.log('[paper-daily] 新建纸面账户（初始本金 100 万）');
}

// ── 3. 每日结算：盯市 + T+1 解冻 + 扫描 -8% 硬止损 ──
step(`结算 ${date}`);
const quotes = quotesFromDay(day);
if (exec.auctionSlip) {
  const auctionMap = loadAuctionForDay(date);   // 按当日 9:25 快照注入；缺失票不造数
  let n = 0;
  for (const [code, q] of Object.entries(quotes)) {
    if (auctionMap.has(code)) { q.jjAmt = auctionMap.get(code); n++; }
  }
  console.log(`[paper-daily] 竞价额滑点 v2 开启（r0=0.25）：注入 ${n}/${Object.keys(quotes).length} 只竞价额快照`);
}
const sd = settleDay(acct, date, quotes, { exec, trailingStopPct: config.backtest?.trailingStopPct ?? 0.025, trailingTriggerPct: config.backtest?.trailingTriggerPct ?? 0.06, ...(EXIT_MODE ? { exitMode: EXIT_MODE } : {}) });
acct = sd.account;
{ // 实盘跟单：收集本日系统触发的卖出信号（v1 出场纪律 + 跌停逃生 + 断板清仓）
  const escapeCodes = new Set();
  for (const f of (sd.fills || [])) {
    if (f.side === 'sell' && f.reason && /逃生/.test(f.reason)) {
      signalSells.push({ code: String(f.code), name: f.name || f.code, reason: '跌停逃生(排队成交)', urgent: true });
      escapeCodes.add(String(f.code));
    }
  }
  // 出场委托（v1 隔日了结/移动止盈/硬止损/亏损不过三 stage='exit'；legacy -8% 止损 stage='stop'）落在账户持久 logs
  for (const l of (sd.account?.logs || [])) {
    if (l.date === date && (l.stage === 'exit' || l.stage === 'stop') && l.side === 'sell'
      && l.result === 'submitted' && !escapeCodes.has(String(l.code))) {
      signalSells.push({ code: String(l.code), name: l.name || l.code, reason: l.reason || '系统触发卖出', urgent: false });
    }
  }
}
{
  const s = accountStats(acct);
  console.log(`  净值 ${r2(s.total)} 元（现金 ${r2(s.cash)}，市值 ${r2(s.marketValue)}），持仓 ${Object.keys(acct.positions || {}).length} 只`);
}

// ── 4. 连板断板自动清仓：昨涨停 + 今未涨停且收跌 → 清可卖部分 ──
step('断板清仓扫描');
const prev = days[days.length - 2];
const prevLimitUp = prev
  ? new Set((prev.hot || []).filter((h) => isLimitHit(h.change_pct, h.code, h.name)).map((h) => String(h.code)))
  : new Set();
const broken = [];
for (const [code, p] of Object.entries(acct.positions || {})) {
  if (!p || p.qty <= 0) continue;
  if (!prevLimitUp.has(String(code))) continue;
  const q = quotes[String(code)];
  if (!q || q.changePct == null) continue; // 今日无行情（不在热点/龙虎榜）→ 无法判定断板，跳过
  const stillLimit = isLimitHit(q.changePct, String(code), p.name);
  if (!stillLimit && q.changePct < 0) broken.push({ code: String(code), name: p.name || code, changePct: q.changePct });
}
if (broken.length) {
  const res = batchSell(acct, broken.map((b) => ({ code: b.code, pct: 1, reason: `连板断板自动清仓（昨涨停今收跌 ${b.changePct}%）` })), day, { date });
  acct = res.next;
  for (const o of (res.submitted || [])) signalSells.push({ code: String(o.code), name: o.name || o.code, reason: '连板断板自动清仓', urgent: false });
  console.log(`  断板清仓 ${res.submitted.length} 笔：${broken.map((b) => b.code).join(',') || '无'}`);
} else {
  console.log('  无断板持仓');
}

// ── 5. 自动建仓：情绪档位允许新建 且 未触发 regime 盖帽（--force-trade 可绕过双闸）──
// 纯情绪软警示收集（方向 C 不再硬拦，但需落到复盘报告/委托记录，做到「知情放行」）。
const glmWarns = [];
step(`自动建仓（主线选股 top${TOP_N} @ ${Math.round(PER_POS_PCT * 100)}%）${FORCE_TRADE ? '  [强制测试模式]' : ''}`);
// 注：regimeKey 已在「补丁一极寒分化」块提前读取（同口径 signals-latest.dailyReport.tag.key），此处直接复用。
const tier = marketTier(emotionScore);
const regimeBlocked = RESPECT_REGIME && regimeKey && RESTRICTIVE_REGIME.has(regimeKey);
// 挂件一（2026-10-30·进攻）：冰点期允许极小仓位试错「首板烂板弱转强」，对了吃连板、错了-8%铁血止损。
//   仅限 regimeKey==='ice' 且非强制测试；退潮/假繁荣仍严格不建仓（与系统纪律一致）。
const iceTrialMode = regimeKey === 'ice' && !FORCE_TRADE;
if (!tier) {
  console.log('  情绪分缺失 → 跳过自动建仓');
} else if ((!tier.allowNew || regimeBlocked) && !iceTrialMode && !FORCE_TRADE) {
  if (!tier.allowNew) console.log(`  情绪档位不允新建（${tier.label}）→ 跳过自动建仓`);
  else console.log(`  regime=${regimeKey} 风控盖帽（假繁荣/退潮）→ 跳过自动建仓（与系统纪律一致）`);
} else if (iceTrialMode) {
  console.log(`  ❄ 冰点试错仓模式：仅试错「首板烂板弱转强」，总仓不超过 ${(+config.params.live.stops.iceTrialPos * 100).toFixed(0)}%`);
} else {
  const bypassed = FORCE_TRADE && (!tier.allowNew || regimeBlocked);
  if (bypassed) {
    console.log(`  ⚠ 强制测试模式（--force-trade）：忽略熔断（情绪档=${tier.label}/regime=${regimeKey || '无'}），强行建仓——仅反向压力测试，非真实信号`);
  }
  const ztpool = loadZtpoolForDay(day.trade_date);
  console.log(`  可交易性过滤数据源：当日涨停池 ${ztpool ? ztpool.length + ' 只' : '缺失（no-op）'}`);
  const ICE_TRIAL_TOPN = 3;   // 冰点试错仓最多试错几只（极小仓位，控制总暴露）
  // 幂等：已持仓 + 当日已提交的 pending 买单都不重复下单（委托 T+1 撮合，当日仅进 pending，
  //   手工重跑/当晚 EOD 再处理同一交易日时若不排除 pending 会产生双份委托）。
  const heldOrPending = new Set([
    ...Object.keys(acct.positions || {}),
    ...(acct.pending || []).filter((x) => x && x.side === 'buy').map((x) => String(x.code)),
  ]);
  const rawPicks = (recommendPicks(day, { topN: TOP_N, emotionScore: effEmotionScore, ztpool, isClusteringBubble, mainLine, openGapFilterPct: config.backtest?.openGapFilterPct, seatsDetail: day.summary?.seats?.detail, hotmoney: config.params?.live?.hotmoney }).picks || [])
    .filter((p) => p && p.code && quotes[String(p.code)] && !heldOrPending.has(String(p.code))); // 有当日行情且未持仓/未挂单；否则 batchSubmit 会 NO_QUOTE 拦截
  // 挂件一：冰点试错仓——只取「首板烂板弱转强」标的，数量上限 ICE_TRIAL_TOPN，总仓不超 iceTrialPos。
  const picks = iceTrialMode ? rawPicks.filter((p) => p.weakToStrong && (p.streak || 0) >= 1).slice(0, ICE_TRIAL_TOPN) : rawPicks;
  if (iceTrialMode) console.log(`  试错候选（首板烂板弱转强）${picks.length} 只：${picks.map((p) => p.code).join(',') || '无（冰点期无合格弱转强首板）'}`);
  const icePct = iceTrialMode ? (+config.params.live.stops.iceTrialPos) / Math.max(1, picks.length) : PER_POS_PCT;
  const items = picks.slice(0, iceTrialMode ? ICE_TRIAL_TOPN : TOP_N).map((p) => ({
    code: String(p.code), pct: icePct, hybk: p.hybk || null,
    sector: p.hybk || p.theme || null,
    tag: (p.isZt || (p.streak || 0) >= 2) ? 'zt' : null,   // 连板/打板标签 → 出场纪律 v1 据此隔日强制了结
    iceTrial: iceTrialMode || undefined,
    antiNuke: iceTrialMode ? (config.params.live.stops.antiNuke !== false) : undefined,   // 挂件三：冰点试错仓可反核（放宽硬止损至跌停才砍）
    reason: (iceTrialMode ? '【冰点试错仓·首板烂板弱转强】' : (bypassed ? '【压力测试·熔断绕过】' : '')) + `自动建仓（主线选股候选 ${p.name || p.code}）`,
  }));
  // 场景三 GLM 附加过滤守卫（买前三合一闸门）：方向 A 排雷黑名单 + 方向 C 妖股逻辑 + 方向 B 板块情绪。
  //   三档均为独立落盘的 side-car（军规#1：绝不改 emotion/regime），此处由代码采纳。
  //   方向 A/B（排雷黑名单 / 板块情绪利空）为真实风险 → 硬拦；方向 C（纯情绪炒作）改为软警示不拦，带标注放行。
  //   全部 fail-open：档缺失/空/degraded/asOfDate 不符 → 不拦（绝不误伤正常候选）；
  //   即便 --force-trade 压力测试也不绕过（与 regime 熔断是两回事，属真实风险过滤）。
  const blocked = [];
  const warned = [];
  const safeItems = [];
  for (const it of items) {
    const g = glmBuyGuard(it.code, { hybk: it.hybk, asOfDate: date });
    // 方向 A/B（排雷黑名单 / 板块情绪利空）为真实风险 → 硬拦；pass 只由这两者决定。
    if (!g.pass) { blocked.push({ code: it.code, reasons: g.reasons }); continue; }
    // 方向 C 妖股逻辑（纯情绪炒作）→ 软警示不拦：带「纯情绪」标注（UI/报告可见），
    // 策略仍可交易其目标画像的涨停接力票（与手动路径分工一致：自动也知情放行）。
    if (g.warns.length) {
      it.glmWarn = g.warns.join('；');
      // 标注写进委托 reason → 随 submitOrder 落到账户 orders/logs（模拟交易台可见）
      it.reason = `⚠【纯情绪软警示·知情放行】${it.reason || ''}（${it.glmWarn}）`;
      glmWarns.push({ code: it.code, warn: it.glmWarn });
      warned.push({ code: it.code, reasons: g.warns });
    }
    safeItems.push(it);
  }
  if (blocked.length) {
    console.log(`  ⛔ GLM 附加过滤拦截 ${blocked.length} 只（不建仓）：${blocked.map((b) => `${b.code}(${b.reasons.join('/')})`).join('、')}`);
  }
  if (warned.length) {
    console.log(`  ⚠ 纯情绪软警示(不拦截) ${warned.length} 只：${warned.map((w) => `${w.code}(${w.reasons.join('/')})`).join('、')}`);
  }
  if (!safeItems.length) {
    console.log('  无合格选股（候选均缺行情/不推荐或命中排雷黑名单）');
  } else {
    // 2026-10-30 强制接入 regime 仓位帽（#3）：无论历史回撤多少，账户总仓位绝不允许超过 regime 帽。
    //   从 regimeKey 经 bandFor 求 cap（冰点 0.20 / 退潮 0.35 / 发酵 0.90 / 修复 1.0 ……）；
    //   缺失/不匹配 → fail-open 退化为 1.0（不额外限仓），不阻塞建仓。
    // 冰点试错仓：强制把总仓帽压到 iceTrialPos（极小仓位），与「绝不超 10%」一致；其余档用 regime 帽。
    const regimeCap = iceTrialMode ? (+config.params.live.stops.iceTrialPos || 0.10) : ((regimeKey && bandFor(regimeKey)?.cap != null) ? bandFor(regimeKey).cap : 1);
    // 2026-11-23 预算接线（拍板 A）：系统信号链传 config.paper.budgetSlots——buy 先过
    // allocateBudget 分发（riskGuard ①p 执行）。手动台（paper_ui）不传 → 手动单不受
    // 子策略预算约束（预算=子策略分发语义；手动属自由裁量，仍受全局风控闸）。
    const res = batchSubmit(acct, safeItems, day, { date, exec, regimeCap, budgetSlots: config.paper && config.paper.budgetSlots });
    acct = res.next;
    if (bypassed) {
      for (const s of res.submitted) { const pos = acct.positions && acct.positions[String(s.code)]; if (pos) pos.stress = true; }
    }
    console.log(`  提交 ${res.submitted.length} 笔 / 拦截 ${res.blocked.length} 笔：${res.submitted.map((x) => x.code).join(',') || '无'}${bypassed ? '（含压力测试仓）' : ''}`);
    res.blocked.forEach((b) => console.log(`    拦截 ${b.code}：${b.reason}`));
    // 实盘跟单：收集本日买入信号（压力测试仓 stress 非真实信号，不推送）
    if (!bypassed) {
      const buyPct = new Map(safeItems.map((it) => [String(it.code), it.pct]));
      for (const o of res.submitted) {
        if (o.side !== 'buy') continue;
        // 2026-11-09 修：result row 上没有 submitPrice（在 o.order.submitPrice，paper.js:789），
        // 原写法恒 0 → 跟单推送显示「买价：≈0」。价格缺失时置 null 由渲染层兜底。
        const _sp = (o.order && Number.isFinite(+o.order.submitPrice)) ? +o.order.submitPrice : null;
        signalBuys.push({ code: String(o.code), name: o.name || o.code, price: _sp != null ? r2(_sp * (1 + BUY_SLIP)) : null, pct: buyPct.get(String(o.code)) || PER_POS_PCT });
      }
    }
  }
}

// ── 6. 落盘账户 + 复盘 ──
atomicWriteJSON(fileURLToPath(ACCOUNT_FILE), exportAccount(acct));
const stats = accountStats(acct);
step('复盘');
const review = reviewAccount(acct, stats, { asOf: date });
const tr = review.tradeReview || {};
const out = {
  asOf: date,
  nav: r2(stats.total), cash: r2(stats.cash), marketValue: r2(stats.marketValue),
  positionCount: Object.keys(acct.positions || {}).length,
  // 方向 C 纯情绪软警示（不拦截，仅知情标注）：本日被放行的纯情绪标的，供报告/前端展示
  glmWarns,
  tradeReview: {
    closedCount: tr.closedCount ?? null,
    winRate: tr.winRate ?? null,
    byHold: tr.byHold ?? null,            // 1/3/5 日持仓胜率
    plRatio: tr.plRatio ?? null,
    profitFactor: tr.profitFactor ?? null,
    maxLossStreak: tr.maxLossStreak ?? null,
  },
};
atomicWriteJSON(fileURLToPath(REVIEW_FILE), JSON.stringify(out, null, 1));
console.log(`  净值 ${out.nav} 元｜持仓 ${out.positionCount} 只｜平仓 ${out.tradeReview.closedCount} 笔`
  + `｜总胜率 ${out.tradeReview.winRate == null ? '—' : (out.tradeReview.winRate * 100).toFixed(1) + '%'}`
  + `｜1/3/5日胜率 ${fmtByHold(out.tradeReview.byHold)}`);
console.log(`  review 已写 ${fileURLToPath(REVIEW_FILE)}`);

// ── 7. 实盘跟单推送（Signal Sync）：把系统算出的买卖信号单独成条推企微 ──
//   独立于常规日报；极简每条 <100 字；复用 OPS_WEBHOOK 通道 + 内容指纹去重（同日重跑不刷屏）。
//   fail-open：未配置 webhook / 推送失败均只记日志，绝不阻断 EOD 主流程。
if (SIGNAL_SYNC && !FORCE_TRADE && (signalBuys.length || signalSells.length)) {
  step('实盘跟单推送');
  // 卖出按 code 去重（断板清仓与 v1 出场可能同票；逃生的 urgent 优先保留）
  const sellByCode = new Map();
  for (const s of signalSells) {
    const prev = sellByCode.get(s.code);
    if (!prev || (s.urgent && !prev.urgent)) sellByCode.set(s.code, s);
  }
  const sells = [...sellByCode.values()];
  const reports = buildSignalSyncReports({ date, buys: signalBuys, sells, stopLabel: EXIT_MODE === 'strict_v1' ? '-5%' : '-8%' });
  console.log(`  指令 ${reports.length} 条（买入 ${signalBuys.length} / 卖出 ${sells.length}）`);
  try {
    const stateFile = fileURLToPath(new URL('../data/paper/signal-sync-push-state.json', import.meta.url));
    const r = await Promise.race([
      pushReports(reports, { stateFile, fetchImpl: fetchWithTimeout(8000) }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('推送超时')), 9000)),
    ]);
    console.log(`  推送成功 ${r.pushed} 条 / 跳过 ${r.skipped} 条（去重命中或未配置则跳过）`);
  } catch (e) { console.error(`  [signal-sync] 推送异常（不阻断主流程）: ${e?.message || e}`); }
}

function fmtByHold(bh) {
  if (!bh) return '—';
  const f = (b) => (b && b.winRate != null ? `${(b.winRate * 100).toFixed(0)}%(${b.n})` : '—');
  return `${f(bh.d1)}/${f(bh.d3)}/${f(bh.d5)}`;
}
