// ── AI 报告生成核心（S1 · 2026-10-06 六决议拍板版）────────────────────────
//
// 定位：DataSnapshot → 四类报告对象（盘前/盘中/盘后/周报）的**纯函数层**。
//   Node/浏览器双端共用（沿用 src/paper.js 模式）；只接收输入对象、只返回
//   新对象——不 import 页面层、不写文件、不发请求、不触碰任何现有模块状态。
//
// 铁律（docs/ai_report_module_design.md）：
//   1. 只搬运不重算：执行轨数字唯一出处 data/paper/dual_track_latest.json
//      （本模块不重算任何双轨口径，与 src/dual_track.js 同纪律）。
//   2. 缺失一律 null + missing_notes，绝不补 0、绝不猜（grid_triggers 等四类
//      系统性无源字段见 STRUCTURAL_NULL）。
//   3. 双轨（决议 1）：即时轨（浏览器 localStorage 账本）一等公民，归档轨
//      （CI data/*.json）兜底；mergeReports 按 generated_at 去重合并。
//   4. urgent 触发条件限定四类（决议 3）：熔断 / regime 切换 / 单日回撤超阈值
//      / 剧本命中——trigger 枚举锁死，越界即 throw。
//
// 接线：scripts/build_ai_report.mjs（CI 归档轨）与页面 S3（即时轨）调用同一
//   组生成函数；本模块自身零 IO，测试用内联夹具 + 真实档冒烟双轨覆盖。
import { accountStats, DEFAULT_SLIP, HARD_STOP_LOSS, exportAccount, boardOf } from './paper.js';
import { guardModuleFreshness } from './module_freshness.js';
import { stalePainReason } from './pain.js';
import { todayBeijing } from './util.js';
import { bjDate, bjTime, bjInstant } from './time.js';
import { validateExternal } from './validate_snapshot.js';
import { QUOTE_STATE } from './global.js';
import { reconcilePosition } from './position_policy.js';
import { TIER_MODE_FLAG, marketTierVersion } from './tier_policy.js';   // C终态：报告不输出仓位档
import { reviewTrades } from './paper_review.js';
// V5.3 核心引擎调优（2026-10-28）：极寒分化惩罚 / 主线降权过滤的共享纯函数。
//   浏览器/Node 双端安全（零 IO、不 import fs/backtest/paper），供报告层与选股引擎共用。
import { detectClusteringBubble, computeRedIndustryRatio, penaltyApplies } from './mainline_guard.js';
import { filterAdmissible } from './picks.js';

export const SCHEMA_VERSION = '1.0';
export const REPORT_TYPES = ['pre_market', 'intraday', 'post_market', 'weekly'];
export const TRIGGER_ENUM = ['schedule', 'event:circuit_breaker', 'event:trend_switch', 'event:drawdown_near', 'event:script_hit'];

export const AI_REPORT_DISCLAIMER = '本报告只描述系统状态与风险特征，不构成投资建议；缺失项标注未知而非补 0。';

// 回撤档位口径出处 src/paper.js::DD_TIERS（≥9%→仓位帽 70%、≥15%→40%）。
// 此处只读档位边界做"距离"披露，不做任何仓位决策（非目标铁律）。
export const DD_TIER_EDGES = [0.09, 0.15];

// 结构性缺失字段（双轨都无数据源）：恒 null，不参与 status 降级判定
// （其缺失已由 BASE_MISSING_NOTES 常驻披露，再降级等于双重惩罚）。
const STRUCTURAL_NULL = new Set([
  'grid_triggers', 'grid_trigger_detail', 'counter_trend_losses', 'counter_trend_loss_ratio',
  'key_levels', 'events_today', 'atr', 'suggested_step',
]);

// ── 常驻缺失披露（missing_notes 的固定底座）─────────────────────────────
const BASE_MISSING_NOTES = [
  { field: 'grid_triggers / grid_trigger_detail', reason: '系统无网格交易引擎（grid_parallel 是参数寻优并行器，非交易网格）', ref: 'src/grid_parallel.js' },
  { field: 'counter_trend_losses / counter_trend_loss_ratio', reason: '无逆势加仓/亏损记账；参考 divergence.posGap（保费敞口）', ref: 'data/paper/dual_track_latest.json' },
];
const LIVE_ONLY_NOTE = { field: 'max_drawdown_daily / fee_total / net_pnl / cost_ratio / slippage 实测', reason: '个人账本成交与日内 equity 仅存在于浏览器 localStorage（即时轨一等公民，决议 1）', ref: 'paper_ui.js __paperSnapshot' };
const PRE_MARKET_MISSING_NOTE = { field: 'key_levels / events_today / atr / suggested_step', reason: '指标服务未提供 ATR 与关键价位；事件日历无数据源', ref: 'docs/ai_report_module_design.md#2.3' };
const WEEKLY_WIN_RATE_NOTE = '口径 = 模拟盘平仓胜率（reviewTrades，来自 data/paper/account.json 的 trades；P3 起绑定真实成交）；0 笔平仓 → null（样本不足，不降级为日收益口径）。原「剧本命中率」数据源 airpt_sim_bindings 仍缺席。';

const CONCEPTS = {
  trend_switch: 'regime 状态机（src/regime.js）',
  circuit_breaker: 'DD_TIERS + HARD_STOP_LOSS + ops-alerts（src/paper.js / src/opsalerts.js）',
};

const SOURCE_REFS = {
  date: 'data/paper/dual_track_latest.json::day.date',
  pnl_daily: 'data/paper/dual_track_latest.json::day.dayReturns.A（即时轨覆盖为账本 nav 当日变化）',
  pnl_cumulative: 'data/paper/dual_track_latest.json::summary.trackA.total（即时轨覆盖为 accountStats.ret）',
  close_drawdown: 'live 实时账户当前回撤 accountStats.drawdown（决议 A：禁混双轨 trackA.maxDd）；空仓→null；归档轨回退 dual_track trackA.maxDd',
  max_drawdown_daily: '即时轨当日 equity 序列峰谷（S3-1 注入：opts.drawdownDaily ← window.__intradayLive.drawdownDaily ← src/intraday_live.js::dailyDrawdown）',
  trend_switch_hits: 'data/signals-latest.json::regime.turns',
  overseas: 'data/global.json::quotes（A50 + 费半；美股仅美东 16:30 后可信）',
  backtest_deviation: 'data/backtest.json::v52 vs dual_track summary.trackA',
  market_context: 'data/signals-latest.json::latest / breadth / pain / seats',
  circuit_breaker: 'data/ops-alerts-latest.json::events + src/paper.js::DD_TIERS',
  regime: 'data/paper/dual_track_latest.json::day.regime + signals.dailyReport（仓位区间）',
  slippage_avg: 'src/paper.js::DEFAULT_SLIP（归档轨假设常量）/ orders×trades 逐笔实测（即时轨）',
  cost_ratio: '即时轨当日 trades 费用合计 / 成交额合计；归档轨无成交明细 → null',
  win_rate: WEEKLY_WIN_RATE_NOTE, // P3：改为模拟盘平仓胜率（reviewTrades）
};

// ── 工具 ───────────────────────────────────────────────────────────────
const num = (v) => (Number.isFinite(v) ? v : null);
const pick = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);

function sourceHealth(v, dateField, expectDate) {
  if (v == null || typeof v !== 'object') return 'missing';
  if (expectDate && dateField) {
    const d = pick(v, dateField);
    if (typeof d === 'string' && d !== expectDate) return 'stale';
  }
  return 'fresh';
}

/**
 * 六源规范化：读档对象 → DataSnapshot（附 sources 健康标记与统一 tradeDate）。
 * 纯函数：只做存在性/新鲜度判定，不做任何数值计算。
 * @param {object} s { dualTrack, dualTrackDays, signals, global, backtest, opsAlerts, intraday, paperAccount }
 */
export function buildInput(s = {}) {
  // ★ 锚点反转（第二批事故真凶修复 · 2026-10-08 第三批）：signals.meta.tradeDate 优先。
  //   旧序 dualTrack.day.date 优先——账本滞后时把报告锚拖回旧日，曾生成
  //   「09-30 名 / 10-08 内容」的报告。账本只作为滞后披露项，绝不当日期锚。
  const tradeDate = pick(s, 'signals.meta.tradeDate') ?? pick(s, 'dualTrack.day.date') ?? null;
  // ② 离线模块新鲜度守卫（判据唯一出处 src/module_freshness.js，纯字符串比较）：
  //   账本/主线档日期落后于锚 → 旧值不进叙事，置 null 走 missing 中性披露
  //   （与 s_amt 缺失 → 中性 50 同一路径）；sources 标 stale 供报告披露「今日未刷新」。
  const gDt = guardModuleFreshness(pick(s, 'dualTrack.day.date'), tradeDate);
  const gBt = guardModuleFreshness(pick(s, 'backtest.meta.tradeDate'), tradeDate);
  const dualTrack = gDt.ok ? s.dualTrack : null;
  const backtest = gBt.ok ? s.backtest : null;
  const sources = {
    dual_track: gDt.ok ? sourceHealth(s.dualTrack, 'day.date', tradeDate) : 'stale',
    signals: sourceHealth(s.signals, 'meta.tradeDate', tradeDate),
    global: sourceHealth(s.global, 'meta.aShareTradeDate', tradeDate),
    backtest: gBt.ok ? sourceHealth(s.backtest, 'meta.tradeDate', tradeDate) : 'stale',
    ops_alerts: sourceHealth(s.opsAlerts, null, null),
    intraday: sourceHealth(s.intraday, 'tradeDate', tradeDate),
    paper_account: s.paperAccount && typeof s.paperAccount === 'object' ? 'live' : 'missing',
  };
  return { ...s, dualTrack, backtest, tradeDate, sources, live: sources.paper_account === 'live' };
}

function deriveStatus(input, payload) {
  if (input.sources.dual_track === 'missing') return 'missing';
  const variablyNull = Object.entries(payload)
    .filter(([k, v]) => v == null && !STRUCTURAL_NULL.has(k))
    .map(([k]) => k);
  return variablyNull.length ? 'degraded' : 'ok';
}

// 恒 null 字段 → 统一进 payload（缺失语义唯一出处，杜绝各生成器各自手写）
function structuralNulls() {
  return {
    grid_triggers: null,
    counter_trend_losses: null,
  };
}

function buildOverseas(global, ext) {
  if (!global || !Array.isArray(global.quotes)) return null;
  const gqOf = (key) => (Array.isArray(global.quotes) ? global.quotes : []).find((x) => x && x.key === key);
  const mk = (key) => {
    const gq = gqOf(key);
    // 富时A50：夜盘未收（抓取时刻早于北京 05:15）时绝不以盘中瞬时价冒充收盘
    // （2026-10-13 拍板）——global 行情态已是 night-open，直接透出 nightOpen 标记。
    if (key === 'a50' && gq && gq.state === QUOTE_STATE.NIGHT_OPEN) {
      return { key: 'a50', name: gq.name || '富时A50期货', chgPct: null, state: QUOTE_STATE.NIGHT_OPEN, nightOpen: true };
    }
    const r = ext?.results?.[key];
    if (!r) return null;
    return {
      key: r.key, name: r.name,
      // 单位换算（S3-5 逮住的 S1 既有 bug）：data/global.json 的 chgPct 是**百分数值**
      // （src/global.js::normalizeQuote 现算 chg/prevClose×100，如 0.4942 = +0.4942%），
      // 报告层约定小数（push_text pct() 再 ×100）——搬运边界必须 ÷100，否则虚报 100 倍。
      // action==='null'（陈旧≥阈值/单 quote 失败）→ 强制 null，渲染 —，杜绝旧值误读。
      chgPct: r.action === 'null' ? null : r.chgPct,
      state: r.state,
      // 陈旧但保留（当日抓取失败、<阈值）：cacheNote 强制标注，push_text 渲染时追加。
      stale: r.stale,
      cacheNote: r.note || null,
    };
  };
  const out = [mk('a50'), mk('sox')].filter(Boolean); // A50=夜盘代理；费半=与 A 股科技链同源度最高
  return out.length ? out : null;
}

/** global.quotes 里取一资产涨跌幅（buildOverseas 同款判定 + ÷100 单位换算，缺 → null）。
 *  ext 由 buildBase 注入：陈旧≥阈值 → 直接 null；当日失败保留值由调用方自行决定。
 *  ext 缺席时回落旧判定，保证健壮性。 */
function quoteOf(input, key, ext) {
  const r = ext?.results?.[key];
  if (r) return r.action === 'null' ? null : (r.chgPct != null ? r.chgPct : null);
  const q = (Array.isArray(input?.global?.quotes) ? input.global.quotes : []).find((x) => x && x.key === key);
  return q && q.ok && Number.isFinite(q.chgPct) ? q.chgPct / 100 : null;
}

function buildRegime(input) {
  const day = pick(input, 'dualTrack.day');
  if (!day) return null;
  const range = (pick(input, 'signals.dailyReport.sections') || [])
    .find((x) => x && x.id === 'regime' && x.position && x.position.range);
  // 展示层合并（2026-10-24）：cap 以日报权威 regime（signals.dailyReport.tag.key）为准，
  //   消除"研判简报读 dual_track.day.regime / 日报用 classifyRegime"两套源打架；
  //   基础仓位由情绪分翻译，最终执行以帽为准。纸面 A/B/C 剧本仍用 day.regime（执行轨纪律）。
  const capKey = pick(input, 'signals.dailyReport.tag.key') || day.regime?.key || null;
  /* 【C 终态】alert_only：帽/仓位区间属择时残留，不进任何报告产物。 */
  const ALERT_ONLY = TIER_MODE_FLAG.mode === 'alert_only';
  const posRec = ALERT_ONLY ? null : reconcilePosition({ score: day.score, regimeKey: capKey });
  // 展示层合并落地：长文版 regime 的 key/label/range 一律以「合并后的 cap（日报权威 regime）」为准，
  // 不再透出 dualTrack.day.regime 的裸 climax（高潮/60%~100%）——否则长文简报会与前端日报打架。
  const regime = {
    key: capKey ?? day.regime?.key ?? null,
    label: (posRec && posRec.cap && posRec.cap.label) || day.regime?.label || null,
    score: (day && Number.isFinite(day.score)) ? day.score : null, // 大盘情绪分（0-100，任务一·盘中温度计播报用）
    cap: ALERT_ONLY ? null : ((posRec && posRec.cap && Number.isFinite(posRec.cap.maxPos)) ? posRec.cap.maxPos : (Number.isFinite(day.regime?.cap) ? day.regime.cap : null)),
    position_range: ALERT_ONLY ? null : (posRec ? posRec.finalRange : (range ? range.position.range : null)),
    positionReconcile: ALERT_ONLY ? null : posRec,
    marketTierVersion: marketTierVersion(),
    alertOnly: ALERT_ONLY,
  };
  // 补丁一（V5.3·2026-10-28）：极寒分化惩罚的「报告侧」落地——只改写本函数当场新建的 regime 对象，
  //   绝不修改 day / 任何原始归档。引擎七态无「震荡」key，最接近等价的降级目标是 neutral(中性)。
  return applyClusteringBubbleOverride(regime, input);
}

/**
 * 补丁一（V5.3）：极寒分化惩罚——仅作用于传入的 regime 对象（必须是新建体，非 day 引用），不改归档。
 *   触发（detectClusteringBubble）：上涨家数 < 1500 且 红盘行业占比 < 0.10 → 抱团分化泡沫。
 *   若原判定为 recover(回暖) / climax(高潮)，强制覆盖为 neutral(中性，即用户语义的「震荡」) 并标注降级原因；
 *   情绪分扣除 SENTIMENT_PENALTY 透出（score_adjusted）。该标记仅影响当日报告/仓位建议，不写历史。
 *   两输入任一缺失 → 保守不降级（未知即不判）。
 */
function applyClusteringBubbleOverride(regime, input) {
  const day = pick(input, 'dualTrack.day') || {};
  const signals = input?.signals || {};
  // 上涨家数：优先 day.summary.up_count（归档完整日），回退 signals.latest.up_count（宽度口径）
  const upCount = Number.isFinite(day?.summary?.up_count)
    ? day.summary.up_count
    : (Number.isFinite(pick(signals, 'latest.up_count')) ? pick(signals, 'latest.up_count') : null);
  // 红盘行业占比：由 day.industry 实时计算（精简快照无行业明细 → null → 保守不判）
  const redIndustryRatio = computeRedIndustryRatio(day?.industry);
  const { isClusteringBubble, penalty } = detectClusteringBubble({ upCount, redIndustryRatio });
  regime.clustering_bubble = isClusteringBubble;
  // 收紧调参（2026-10-28·第二种方案）：仅在「原周期已是 recover(回暖)/climax(高潮)」且触发极寒分化时，
  //   才扣分 + 强制降级；neutral/ebb/ice 本就保守，不额外攻击（避免缩头乌龟，也不重复降级）。
  const applyPenalty = penaltyApplies(isClusteringBubble, regime.key);
  regime.sentiment_penalty = applyPenalty ? penalty : 0;
  if (regime.score != null) regime.score_adjusted = applyPenalty ? regime.score - penalty : regime.score;
  const ratioTxt = redIndustryRatio != null ? `${(redIndustryRatio * 100).toFixed(1)}%` : '?';
  if (applyPenalty) {
    // 强制锁死情绪周期：取消回暖/高潮判定，降级为中性（震荡），避免妖股抱团假回暖误导仓位。
    const fromLabel = regime.label || regime.key;
    regime.key = 'neutral';
    regime.label = '中性(抱团分化)';
    regime.clustering_bubble_downgraded = true;
    regime.clustering_bubble_note = `标记：抱团分化，取消${fromLabel}判定（上涨家数 ${upCount ?? '?'} < 1500 且 红盘行业占比 ${ratioTxt} < 10%）`;
  } else if (isClusteringBubble) {
    regime.clustering_bubble_note = `抱团分化泡沫（上涨家数 ${upCount ?? '?'} < 1500 且 红盘行业占比 ${ratioTxt} < 10%）；原周期非回暖/高潮（本就保守），不额外降级`;
  }
  return regime;
}

function turnsIn(input, from, to) {
  const turns = pick(input, 'signals.regime.turns');
  if (!Array.isArray(turns)) return [];
  return turns.filter((t) => t && typeof t.date === 'string' && t.date >= from && t.date <= to);
}

function buildCircuitBreaker(input, opts = {}) {
  const events = Array.isArray(pick(input, 'opsAlerts.events')) ? input.opsAlerts.events : null;
  const riskEvents = events ? events.length : null;
  if (!input.live) {
    return {
      dd_tier: null,
      hard_stop_triggered: null,
      risk_events: riskEvents,
      note: '归档轨无账户日内回撤与止损记录，档位未知；ops-alerts 事件计数如上',
    };
  }
  const stats = opts.stats;
  const ddNow = Math.abs(Number.isFinite(stats?.drawdown) ? stats.drawdown : 0);
  const ddTier = ddNow >= DD_TIER_EDGES[1] ? 2 : ddNow >= DD_TIER_EDGES[0] ? 1 : 0;
  const logs = Array.isArray(input.paperAccount?.logs) ? input.paperAccount.logs : [];
  const stopHit = logs.some((l) => l && l.date === input.tradeDate && (l.stage === 'stop' || l.stage === 'risk') && l.result === 'rejected');
  return {
    dd_tier: ddTier,
    hard_stop_triggered: stopHit,
    risk_events: riskEvents,
    note: `即时轨：运行回撤 ${(ddNow * 100).toFixed(2)}%，距档位边界见 drawdown_vs_threshold；单笔止损/风控拦截当日 ${stopHit ? '有' : '无'}`,
  };
}

function buildMarketContext(signals) {
  const latest = pick(signals, 'latest');
  if (!latest) return null;
  const verdict = (p, k) => pick(signals, `${p}.verdict.${k}`) ?? null;
  const breadthDetail = pick(signals, 'breadth.snapshot.verdict.detail') ?? pick(signals, 'breadth.snapshot.verdict.label');
  return {
    emotion: num(pick(signals, 'signals.latestEmotion.value')),
    pct_rank: num(latest.pct_rank),
    indexes: latest.indexes && typeof latest.indexes === 'object' ? latest.indexes : null,
    up_down: Number.isFinite(latest.up_count) ? `${latest.up_count}/${latest.down_count}/${latest.flat_count}` : null,
    amount_yi: num(latest.amount_yi),
    zt_dt: Number.isFinite(latest.zt_count) ? `${latest.zt_count}/${latest.dt_count}` : null,
    breadth: breadthDetail ?? null,
    pain: verdict('pain', 'label') ?? verdict('pain', 'reason'),
    seats: verdict('seats', 'label'),
  };
}

// ───────────── 盘中实时涨跌家数新鲜度闸门（2026-10-28 紧急修复） ─────────────
// 老板反馈 14:05 盘中推送显示 594/4653（昨收 EOD 陈旧值），而盘中已逼空 3940/1437。
// 根因：buildMarketContext 的涨跌家数取自 signals.latest（仅 18:30/21:00 盘后刷新），盘中全天陈旧。
// 本闸门只认「当日实时 intraday 快照」的 breadth/pools：跨交易日 / 缺失 / 采集过久 / 源失败 → 返回 null，
//   强制调用方隐藏陈旧值（push_text 显式输出“暂不可用（数据滞后）”）。宁可不报也不糊弄老板。
const INTRADAY_MARKET_FRESH_MS = 25 * 60 * 1000; // 采集距推送 ≤25 分钟才算实时（30 分 tick + 调度余量）

export function freshIntradayMarket(snapshot, nowISO) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const now = nowISO ? new Date(nowISO) : new Date();
  const today = bjDate(now);
  if (snapshot.tradeDate !== today) return null;            // 跨交易日 → 陈旧
  if (!snapshot.breadth || !Number.isFinite(snapshot.breadth.up)) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(snapshot.capturedAtBJ || '');
  if (!m) return null;
  const capMs = bjInstant(m[1], m[2]);
  const nowMs = bjInstant(today, bjTime(now));
  if (!Number.isFinite(capMs) || !Number.isFinite(nowMs)) return null;
  if (capMs > nowMs || nowMs - capMs > INTRADAY_MARKET_FRESH_MS) return null; // 未来 or 过久
  const failed = Array.isArray(snapshot.sourcesFailed) ? snapshot.sourcesFailed : [];
  if (failed.some((e) => /breadth|快照|snapshot|snapshotSource/i.test(String(e)))) return null; // 源失败（限流等）
  return { breadth: snapshot.breadth, pools: snapshot.pools || null };
}

// ── data_completeness（决议 5）：字段级来源与可信度 ─────────────────────
const FIELD_SOURCE_DEFAULTS = {
  date: 'derived', status: 'derived',
  pnl_daily: 'archived', pnl_cumulative: 'archived',
  max_drawdown_daily: 'live',
  grid_triggers: 'missing', counter_trend_losses: 'missing',
  trend_switch_hits: 'archived',
  cost_ratio: 'live',
  slippage_avg: 'assumed', slippage_source: 'derived',
  regime: 'archived', circuit_breaker: 'archived', overseas: 'archived',
  prev_nav: 'derived', positions: 'archived', overnight_exposure: 'archived',
  key_levels: 'missing', events_today: 'missing', atr: 'missing', suggested_step: 'missing',
  nav_realtime: 'live', approx: 'derived', drawdown_vs_threshold: 'derived',
  fee_total: 'live', slippage_total: 'live', net_pnl: 'live',
  grid_trigger_detail: 'missing', counter_trend_loss_ratio: 'missing',
  max_drawdown_intraday: 'live', close_drawdown: 'archived',
  backtest_deviation: 'derived', market_context: 'archived',
  ma20_degraded: 'derived',
  week_return: 'derived', nav_series: 'archived', max_drawdown_week: 'derived',
  win_rate: 'live', win_rate_note: 'derived', profit_trade_ratio: 'live', cost_ratio_week: 'live',
  trend_switch_effect: 'archived', param_suggestions: 'archived',
};

const CONFIDENCE_BY_SOURCE = { assumed: 'assumed', missing: 'missing' };

/**
 * payload → 逐字段 {source, confidence}。
 * @param {object} payload 报告 payload
 * @param {object} [overrides] 生成器传入的轨道覆盖（如即时轨 pnl_daily:'live'）
 */
export function buildDataCompleteness(payload, overrides = {}) {
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v == null) { out[k] = { source: 'missing', confidence: 'missing' }; continue; }
    const source = overrides[k] ?? FIELD_SOURCE_DEFAULTS[k] ?? 'derived';
    out[k] = { source, confidence: CONFIDENCE_BY_SOURCE[source] ?? 'measured' };
  }
  return out;
}

// ── 信封 ───────────────────────────────────────────────────────────────
function envelope({ type, trigger, date, generatedAt, generatedBy, payload, input, extraNotes = [], sourceOverrides = {}, simulationStock = null }) {
  if (!REPORT_TYPES.includes(type)) throw new Error(`非法 report_type: ${type}`);
  if (!TRIGGER_ENUM.includes(trigger)) throw new Error(`非法 trigger: ${trigger}（urgent 触发条件限定四类，决议 3）`);
  const status = deriveStatus(input, payload);
  payload.simulation_stock = simulationStock ?? null; // 模拟选股段（S1.5）：注入式，四类报告均可携带
  // MA20 降级标志（2026-10-08 推送前校验 ①）：s_amt 因子 null = 当日成交额缺或
  // 量能 MA20 历史不足（<10 个有值交易日）→ 因子中性 50——这是量能降级唯一的
  // 管道判据（src/sentiment.js:143），比 smoke 旁路样本量更权威。bool 恒有值，
  // 不进 deriveStatus 的 variably-null 判定（status 语义保持）；推送侧据此打
  // 红警行，报告 JSON 同步留字段供页面/核查用（老档无此键 → falsy，兼容）。
  payload.ma20_degraded = pick(input, 'signals.latest.factors.s_amt') == null;
  const base = BASE_MISSING_NOTES;
  const notes = [...base, ...extraNotes];
  if (!input.live) notes.push(LIVE_ONLY_NOTE);
  return {
    schema_version: SCHEMA_VERSION,
    report_type: type,
    trigger,
    urgent: trigger !== 'schedule',
    date,
    generated_at: generatedAt,
    generated_by: generatedBy === 'browser' ? 'browser' : 'ci',
    status,
    track: 'A',
    data_health: { sources: input.sources },
    data_completeness: buildDataCompleteness(payload, sourceOverrides),
    payload: { ...payload, status },
    missing_notes: notes,
    concepts: CONCEPTS,
    sources: SOURCE_REFS,
    disclaimer: AI_REPORT_DISCLAIMER,
  };
}

// ── base payload（四类共用骨架）────────────────────────────────────────
function buildBase(input, opts = {}) {
  const day = pick(input, 'dualTrack.day');
  const summary = pick(input, 'dualTrack.summary');
  // 外围采集兜底（2026-10-12 用户指令）：global.quotes 陈旧 / 抓取失败时按混合策略处置。
  //   ext.results[key] = { action:'keep'|'keep_tag'|'null', chgPct, state, stale, note }；
  //   ext.alerts = 快照 meta 告警（陈旧≥STALE_DAYS 天→置空；当日抓取失败且<STALE_DAYS→保留+标记）。
  const ext = validateExternal(input.global, { today: todayBeijing() });
  const payload = {
    date: input.tradeDate,
    ...structuralNulls(),
    pnl_daily: num(pick(day, 'dayReturns.A')),
    pnl_cumulative: num(pick(summary, 'trackA.total')),
    max_drawdown_daily: null, // 恒 null 底座：盘中报告由 generateIntraday 注入（opts.drawdownDaily，S3-1），其余类型无日内语义不造数
    trend_switch_hits: input.tradeDate ? turnsIn(input, input.tradeDate, input.tradeDate).length : null,
    cost_ratio: null,
    slippage_avg: DEFAULT_SLIP, // 归档轨假设常量（口径唯一出处 src/paper.js）
    slippage_source: 'assumed_constant',
    regime: buildRegime(input),
    circuit_breaker: null,
    overseas: buildOverseas(input.global, ext),
    externalStale: ext.alerts, // 恒为数组（可能空），不入 status 降级判定
  };
  const overrides = {};
  if (input.live) {
    const acct = input.paperAccount;
    const stats = accountStats(acct);
    opts.stats = stats;
    const nav = Array.isArray(acct.nav) ? acct.nav.filter((n) => n && Number.isFinite(n.equity)) : [];
    const last = nav[nav.length - 1];
    if (nav.length >= 2 && last && last.date === input.tradeDate) {
      const prev = nav[nav.length - 2];
      payload.pnl_daily = (last.equity - prev.equity) / prev.equity;
      overrides.pnl_daily = 'live';
      payload.pnl_cumulative = Number.isFinite(stats.ret) ? stats.ret : payload.pnl_cumulative;
      overrides.pnl_cumulative = 'live';
      const tradesToday = (Array.isArray(acct.trades) ? acct.trades : []).filter((t) => t && t.date === input.tradeDate);
      const fee = tradesToday.reduce((a, t) => a + (Number.isFinite(t.fee) ? t.fee : 0), 0);
      const gross = tradesToday.reduce((a, t) => a + Math.abs(Number.isFinite(t.gross) ? t.gross : 0), 0);
      if (tradesToday.length) {
        payload.cost_ratio = gross > 0 ? fee / gross : null;
        overrides.cost_ratio = 'live';
        payload.fee_total = fee;
        overrides.fee_total = 'live';
        payload.net_pnl = last.equity - prev.equity;
        overrides.net_pnl = 'live';
      }
      // 滑点实测：orders(estPrice) × trades(px) 逐笔配对（配不上 = 未测，不冒充）
      const filled = (Array.isArray(acct.orders) ? acct.orders : [])
        .filter((o) => o && o.status === 'filled' && o.settleDate === input.tradeDate && Number.isFinite(o.estPrice));
      const byCode = new Map(tradesToday.filter((t) => t.code).map((t) => [t.code, t]));
      const slips = filled
        .map((o) => { const t = byCode.get(o.code); return t && Number.isFinite(t.px) ? Math.abs(t.px - o.estPrice) / o.estPrice : null; })
        .filter((v) => v != null);
      if (slips.length) {
        payload.slippage_avg = slips.reduce((a, b) => a + b, 0) / slips.length;
        payload.slippage_source = 'measured';
        overrides.slippage_avg = 'live';
      }
    }
    payload.nav_realtime = Number.isFinite(stats.total) ? stats.total : null;
    overrides.nav_realtime = 'live';
  }
  payload.circuit_breaker = buildCircuitBreaker(input, { stats: opts.stats });
  return { payload, overrides, ext };
}

// ── 四类生成器 ─────────────────────────────────────────────────────────

/** 盘前报告（交易日 09:15）：前日净值、持仓结构、隔夜敞口、剧本位（结构性 null）。 */
export function generatePreMarket(input, opts = {}) {
  const { payload, overrides, ext } = buildBase(input);
  const day = pick(input, 'dualTrack.day');
  const summary = pick(input, 'dualTrack.summary');
  const ret = num(pick(day, 'dayReturns.A'));
  const cum = num(pick(summary, 'trackA.total'));
  payload.prev_nav = ret != null && cum != null ? (1 + cum) / (1 + ret) : null;
  payload.positions = day?.trackA ? { targetPos: day.trackA.targetPos ?? null, poolPos: num(day.trackA.poolPos), executed: day.trackA.executed ?? null } : null;
  payload.overnight_exposure = {
    a50_chgPct: num((payload.overseas || []).find((q) => q.key === 'a50')?.chgPct),
    a50NightOpen: !!(payload.overseas || []).find((q) => q.key === 'a50')?.nightOpen,
    posGap: num(pick(day, 'divergence.posGap')),
    // S3-5 盘前推送增强：隔夜外围全景（数据源 data/global.json，04:30 美股收盘档
    // cron 专抓、usReadiness ≥16:30 ET 才采信收盘态）。ok:false / chgPct 缺失 → null
    // （与 buildOverseas 同款判定，不冒充）。渲染端聚合一行展示（push_text.js）。
    us_close: { dji: quoteOf(input, 'dji', ext), spx: quoteOf(input, 'spx', ext), ixic: quoteOf(input, 'ixic', ext) },
    cn_overnight: { hxc: quoteOf(input, 'hxc', ext), fxi: quoteOf(input, 'fxi', ext) },
    cnh_chgPct: quoteOf(input, 'cnh', ext),
    // ★ 美股收盘态守卫（2026-10-13 拍板）：global.json 抓取时刻是否美东已收盘。
    //   非收盘态时报告不得显示陈旧/空值冒充——渲染端改显「美股未收盘·不取盘中」。
    usReady: !!(input && input.global && input.global.meta && input.global.meta.usReadiness
      && input.global.meta.usReadiness.ready),
    usReason: (input && input.global && input.global.meta && input.global.meta.usReadiness
      && input.global.meta.usReadiness.reason) || null,
    // C2（2026-11-09 审计）：盘前时段（usReady=false）若标记 prevSessionClose，
    //   说明数值是「上一交易日收盘」而非盘中价——渲染端据此展示并标注，不再一律改显
    //   「美股未收盘·不取盘中」（那会让 A 股盘后报告的外围恒为空白）。
    usPrevSessionClose: !!(input && input.global && input.global.meta && input.global.meta.usReadiness
      && input.global.meta.usReadiness.prevSessionClose),
  };
  payload.key_levels = null;
  payload.events_today = null;
  payload.atr = null;
  payload.suggested_step = null;
  // 任务一（2026-10-09 拆分）：今日观察清单——昨收口径只呈现事实，不含操作建议。
  //   与任务二（盘中候选池）数据源物理隔离：只读昨收档，不碰 intraday 实时源。
  payload.watchlist = opts.watchlist ?? null;
  return envelope({
    type: 'pre_market',
    trigger: opts.trigger || 'schedule',
    // ★ 2026-10-13 拍板：盘前信封日期 = 生成当日日历日（bjDate），与正文数据口径解耦——
    //   头部显示"今日"（预览的是当日 session），payload.date 仍 = signals.meta.tradeDate
    //   （上一交易日收盘），正文"数据截至 X 收盘"据此点破，规避历史 10-08 同类日期错位事故。
    date: bjDate(),
    generatedAt: opts.generatedAt || new Date().toISOString(),
    generatedBy: opts.generatedBy,
    payload,
    input,
    extraNotes: [PRE_MARKET_MISSING_NOTE],
    sourceOverrides: overrides,
    simulationStock: opts.simulationStock ?? null,
  });
}

/** 盘中报告（每 30 分钟 / 四类 urgent 事件即时）。 */
export function generateIntraday(input, opts = {}) {
  const { payload, overrides, ext } = buildBase(input);
  // ①（2026-10-27）：盘中报告始终携带盘面快照（涨跌家数/涨停跌停/最高连板），
  // 即使候选池缺席也不空窗——配合 push_text 防御提示给盘面温度。
  // 仅当 buildBase（双轨回填）未提供时才从 signals 合成；绝不覆盖已有值。
  if (payload.market_context == null) payload.market_context = buildMarketContext(input.signals);
  if (payload.market_context) payload.market_context.highest_chain = num(pick(input, 'signals.pain.advance.maxLb'));
  if (!input.live) payload.nav_realtime = null; // 归档轨无指数点位合成源（intraday.json 无指数），S1 诚实置 null
  // S3-1 注入（取数+赋值一行）：当日 equity 序列峰谷回撤。数据链 = 浏览器采样器
  // window.__intradayLive.drawdownDaily（src/intraday_live.js::dailyDrawdown）→ 装配方
  // opts 传入。opts 缺/序列不足两点 → null（不冒充，data_completeness 呈 missing）。
  payload.max_drawdown_daily = input.live ? num(opts.drawdownDaily) : null;
  const extraNotes = [];
  // 2026-10-28 紧急修复：盘中「涨跌家数 / 涨停跌停」必须取推送那一刻的实时 intraday 快照，
  //   绝不用 signals.latest 的 EOD 陈旧值（老板 14:05 实录：显示昨收 594/4653，盘中已逼空 3940/1437）。
  //   快照缺失/跨交易日/采集过久/源失败 → 判滞后，up_down/zt_dt 置 null → push_text 显式“暂不可用（数据滞后）”。
  const intraFresh = freshIntradayMarket(input.intraday, opts.generatedAt || new Date().toISOString());
  if (payload.market_context) {
    if (intraFresh) {
      payload.market_context.up_down = `${intraFresh.breadth.up}/${intraFresh.breadth.down}/${intraFresh.breadth.flat}`;
      payload.market_context.zt_dt = (intraFresh.pools && Number.isFinite(intraFresh.pools.zt) && Number.isFinite(intraFresh.pools.dt))
        ? `${intraFresh.pools.zt}/${intraFresh.pools.dt}` : payload.market_context.zt_dt;
      payload.market_context.breadth_stale = false;
    } else {
      payload.market_context.up_down = null;
      payload.market_context.zt_dt = null;
      payload.market_context.breadth_stale = true;
      extraNotes.push({
        field: 'market_context.up_down',
        reason: '盘中实时涨跌家数快照缺失/跨交易日/采集滞后/源失败——已隐藏陈旧 EOD 值，宁可不报也不糊弄',
        ref: 'src/ai_report.js::generateIntraday',
      });
    }
  }
  // 2026-10-29 兜底源披露：快照经 snapshot_intraday 兜底（hot/screener/pools/breadth 由上次成功
  //   快照补全）时，把 fallbackUsed 与兜底源时间透出，供 push_text 显式标注「盘面数据：兜底自 HH:MM 快照」。
  //   宁缺毋假不破——兜底源本身也是真实抓取值，仅标注其来源，绝不冒充实时。
  const fbUsed = input.intraday?.dataHealth?.fallbackUsed;
  if (Array.isArray(fbUsed) && fbUsed.length && payload.market_context) {
    payload.market_context.fallbackUsed = fbUsed;
    payload.market_context.fallbackFromAt = input.intraday?.capturedAt ?? null; // 兜底后 snapshot.capturedAt = 兜底源 capturedAt
  }
  if (input.live && payload.max_drawdown_daily == null) {
    extraNotes.push({ field: 'max_drawdown_daily', reason: '即时轨当日权益序列不足两点（采样刚启动/实时行情降级），无日内回撤语义', ref: 'src/intraday_live.js::dailyDrawdown' });
  }
  payload.approx = false;
  const stats = opts.stats ?? (input.live ? accountStats(input.paperAccount) : null);
  const ddNow = input.live && Number.isFinite(stats?.drawdown)
    ? Math.abs(stats.drawdown)
    : num(pick(input, 'dualTrack.summary.trackA.maxDd'));
  const nearest = DD_TIER_EDGES.find((e) => e >= (ddNow ?? 0)) ?? DD_TIER_EDGES[DD_TIER_EDGES.length - 1];
  payload.drawdown_vs_threshold = {
    dd_now: ddNow,
    tier_edges: DD_TIER_EDGES,
    distance_pp: ddNow != null ? Math.round(((nearest - ddNow) * 100 + Number.EPSILON) * 100) / 100 : null,
    // 全中文（2026-10-10 用户指令）：字段名 trackA.maxDd 不进推送文案——运行回撤语义不变
    basis: input.live ? '即时轨·运行回撤' : '归档轨·运行回撤（非当日）',
  };
  // ── 盘中身份日期修复（2026-10-08 实录：盘中推送标「09-30」）────────────
  // 设计语义（test/intraday_live.test.mjs §4 注释 / build_ai_report.mjs
  // intradayHot 注入门同款）：盘中报告的**身份日期 = 快照交易日（当日）**。
  // buildInput 的统一 tradeDate 锚定盘后主档（盘中时点恒为昨日），此前直接
  // 拿它当信封 date 造成四层错位：
  //   ① 推送文案标昨日（push_text.js 盘中行首）；
  //   ② 文件名逐日错位——盘中报告永远落「昨日名」，假期主档滞后时直接
  //     覆盖同名旧档（10-08 实录：当日 6 拍连续踩坏 09-30 首屏示例档）；
  //   ③ 指纹含 date（fingerprintOf）→ 去重台账日期失真；
  //   ④ data_health.sources.intraday 误标 stale——「当日快照 vs 昨日主档」
  //     必不相等，最新鲜的源反被判过期。
  // 修法：身份日期取快照 tradeDate，缺席兜底主档日期（防御性，不炸）；
  //   payload.date 保持主档口径（盘中盈亏恒为昨收口径，推送文案已点破）；
  //   intraday 源健康改为在场性判定——陈旧快照在写入侧已被三重保险拒绝
  //   （snapshot_intraday：非 live 相位/交易日不符/三源全败均不落盘），
  //   「在场即当日」，与盘后主档比对对盘中源必错位，纯误报。
  const intraDate = pick(input, 'intraday.tradeDate') ?? null;
  return envelope({
    type: 'intraday',
    trigger: opts.trigger || 'schedule',
    date: intraDate ?? input.tradeDate,
    generatedAt: opts.generatedAt || new Date().toISOString(),
    generatedBy: opts.generatedBy,
    payload,
    input: { ...input, sources: { ...input.sources, intraday: sourceHealth(input.intraday, null, null) } },
    extraNotes,
    sourceOverrides: overrides,
    simulationStock: opts.simulationStock ?? null,
  });
}

/** 盘后报告（15:05 即时轨 / 18:35 归档轨）。 */
export function generatePostMarket(input, opts = {}) {
  const { payload, overrides, ext } = buildBase(input);
  const summary = pick(input, 'dualTrack.summary');
  // 收盘回撤（用户 2026-10-27 决议 A）：严格锁定为实时账户当前回撤（dd_now），
  //   禁止混入双轨 trackA.maxDd —— trackA 是 V5.2 策略基准模拟（archive 情绪因子跑
  //   positions()），与实时账户非同源，其"历史最大回撤"会误导播报（如 10-26 显示 15.86%
  //   而实时实际 0%）。空仓（无持仓）→ null（渲染 —），不冒充回撤；归档轨（非 live）
  //   无实时账户 → 回退 trackA.maxDd 保历史档可读。
  if (input.live) {
    const liveStats = accountStats(input.paperAccount);
    const livePos = Object.values(input.paperAccount?.positions || {}).filter((p) => p && Number(p.qty) > 0);
    const liveDd = Number.isFinite(liveStats?.drawdown) ? Math.abs(liveStats.drawdown) : null;
    payload.close_drawdown = (livePos.length > 0 && liveDd != null) ? liveDd : null;
  } else {
    payload.close_drawdown = num(pick(summary, 'trackA.maxDd'));
  }
  payload.max_drawdown_intraday = null; // 同 max_drawdown_daily：日内 equity 采样未接入
  payload.grid_trigger_detail = null;
  payload.counter_trend_loss_ratio = null;
  const cum = num(pick(summary, 'trackA.total'));
  const bt = num(pick(input, 'backtest.v52.total'));
  payload.backtest_deviation = cum != null && bt != null
    ? { live_cum: cum, backtest_v52: bt, delta: Math.round((cum - bt) * 1e6) / 1e6, note: '执行轨 vs 回测 v52 锚点（零偏差为设计约束）' }
    : null;
  payload.market_context = buildMarketContext(input.signals);
  if (!input.live) { payload.fee_total = null; payload.slippage_total = null; payload.net_pnl = null; }
  else { payload.slippage_total = null; } // 金额口径需 order.qty 配对（S3 录入 qty 后开放），不造数
  return envelope({
    type: 'post_market',
    trigger: opts.trigger || 'schedule',
    date: input.tradeDate,
    generatedAt: opts.generatedAt || new Date().toISOString(),
    generatedBy: opts.generatedBy,
    payload,
    input,
    extraNotes: [{ field: 'counter_trend_loss_ratio', reason: '旁注：当日分歧 posGap（保费敞口）见 overnight/pre 段', ref: 'data/paper/dual_track_latest.json' }],
    sourceOverrides: overrides,
    simulationStock: opts.simulationStock ?? null,
  });
}

// ── 翻档质量台账（2026-11-29 拍板，降级版）：只记不判 ────────────────────────
// 背景：一整轮「影子线晋升」误读的根因是呈现层把不同源概念焊成一行。本台账避免
// 重挖同一个坑：样本密度约 1.4 次/月（翻档档位平均停留仅 ~1.3 天，3.8 次/周是全史
// 常态而非单周异常——2026-11-29 n_eff 复核实证），绝大多数周 n=1~3——带小 n 的
// 「翻档后 k 日超额」若渲染成固定结论字段，就是第二个假精确字段。故：只落台账 +
// 状态行，且**归属门槛按 n_eff（独立观测上界 ⌊天数/窗长⌋）判定**，事件计数不冒充
// 自由度；样本够门槛自动升级（无需二次立项）。
// 口径：翻档 = dualTrack 账本日 regime 档位变化（账本口径，自包含于 dualTrackDays，
// 零新数据文件、零管线改动）；超额 = 翻档日 T 的后续 k 日（T+1..T+k，仓位 T+1 才
// 生效，与影子轨 T→T+1 语义同款）Σ(dayReturns.A − dayReturns.B)——B=披露口径
// 参考线，与账本 premiumCum（navA−navB）同一基准；窗口未走完或 B 缺失 → 如实 null。
const LEDGER_WINDOWS = [3, 5, 10];
const LEDGER_GATE = 10;
function buildTurnLedger(allDays, weekStart, weekEnd) {
  const days = (Array.isArray(allDays) ? allDays : [])
    .filter((d) => d && d.date && (d.regime || {}).key && d.dayReturns);
  const turns = [];
  for (let i = 1; i < days.length; i++) {
    const from = days[i - 1].regime.key;
    const to = days[i].regime.key;
    if (from === to) continue;
    const rec = { date: days[i].date, from, to };
    for (const k of LEDGER_WINDOWS) {
      const seg = days.slice(i + 1, i + 1 + k);
      const ok = seg.length === k && seg.every((d) => Number.isFinite(num(d.dayReturns.A)) && Number.isFinite(num(d.dayReturns.B)));
      rec[`fwd${k}`] = ok
        ? Math.round(seg.reduce((s, d) => s + num(d.dayReturns.A) - num(d.dayReturns.B), 0) * 1e6) / 1e6
        : null; // 窗口未走完 / 口径缺 B：如实 null，不补假数
    }
    turns.push(rec);
  }
  const complete = (k) => turns.filter((t) => t[`fwd${k}`] != null).length;
  const c5 = complete(5);
  // 2026-11-29 n_eff 修正（拍板）：翻档事件窗高度重叠，事件计数 ≠ 样本量——
  // 275 天账本里 211 笔翻档的 5 日窗独立观测上界只有 ⌊275/5⌋=55（10 日窗 27）。
  // 归属门槛一律按 n_eff（⌊账本天数/窗长⌋）判定，绝不拿 206 这种事件数冒充自由度
  // ——那是拆掉 shadow_note 焊接想避免的假精确换个字段重演。
  const span = days.length;
  const nEff = (k) => (span > 0 ? Math.floor(span / k) : 0);
  const n5 = nEff(5);
  const weekTurns = (weekStart && weekEnd)
    ? turns.filter((t) => t.date >= weekStart && t.date <= weekEnd).length
    : null;
  const byRegimeMap = new Map();
  for (const t of turns) {
    if (t.fwd5 == null) continue;
    const m = byRegimeMap.get(t.to) || { to: t.to, n: 0, sum: 0 };
    m.n += 1;
    m.sum += t.fwd5;
    byRegimeMap.set(t.to, m);
  }
  const byRegime = [...byRegimeMap.values()]
    .map((m) => ({ to: m.to, n: m.n, avg_fwd5: Math.round((m.sum / m.n) * 1e6) / 1e6 }))
    .sort((a, b) => b.n - a.n);
  const line = n5 >= LEDGER_GATE
    ? `翻档台账 ${turns.length} 笔 · 5 日窗独立样本上界 n_eff ${n5}≥${LEDGER_GATE} · 归属结论按 regime 分段（自由度按 n_eff 折算）见页面完整版`
    : `翻档台账 ${turns.length} 笔 · 5 日窗独立样本上界 n_eff ${n5}/${LEDGER_GATE} · 样本不足，不出归属结论`;
  return {
    week_turns: weekTurns,
    total: turns.length,
    complete_windows: { 3: complete(3), 5: c5, 10: complete(10) },
    n_eff_windows: { 3: nEff(3), 5: n5, 10: nEff(10) },
    gate: LEDGER_GATE,
    by_regime: byRegime,
    recent: turns.slice(-5),
    line,
    note: '翻档质量台账（降级版 2026-11-29，n_eff 修正同日）：只记不判；翻档事件窗高度重叠，事件计数≠样本量，'
      + '归属结论一律按 n_eff（⌊账本天数/窗长⌋）折算自由度，样本够门槛才出结论并自动升级',
  };
}

/** 周报（本周最后交易日）：周净值、回撤、剧本口径胜率（决议 4）、参数建议。 */
export function generateWeekly(input, opts = {}) {
  const tradeDate = input.tradeDate;
  const days = (Array.isArray(input.dualTrackDays) ? input.dualTrackDays : [])
    .filter((d) => d && d.date >= (opts.weekStart || '0000') && d.date <= (tradeDate || '9999'));
  const { payload, overrides, ext } = buildBase(input);
  let cum = 1;
  let missingDays = 0;
  const navSeries = days.map((d) => {
    const r = num(pick(d, 'dayReturns.A'));
    if (r == null) missingDays += 1;
    else cum *= 1 + r;
    return { date: d.date, day_return: r, score: num(d.score), regime: pick(d, 'regime.key') ?? null };
  });
  payload.nav_series = navSeries;
  payload.week_return = days.length ? cum - 1 : null;
  let peak = 1; let maxDd = 0;
  let v = 1;
  for (const d of days) {
    const r = num(pick(d, 'dayReturns.A')) ?? 0;
    v *= 1 + r;
    peak = Math.max(peak, v);
    maxDd = Math.max(maxDd, (peak - v) / peak);
  }
  payload.max_drawdown_week = days.length ? maxDd : null;
  const acct4wr = input.paperAccount;
  const rt4wr = acct4wr && Array.isArray(acct4wr.trades) ? reviewTrades(acct4wr.trades, { initCash: acct4wr.initCash }) : null;
  payload.win_rate = rt4wr && rt4wr.winRate != null ? rt4wr.winRate : null; // P3：模拟盘平仓胜率；0 笔→null
  payload.win_rate_note = WEEKLY_WIN_RATE_NOTE + (rt4wr ? `（已平仓 ${rt4wr.judged} 笔）` : '（无 trades 字段）');
  const ups = navSeries.filter((d) => (d.day_return ?? 0) > 0).length;
  payload.profit_trade_ratio = navSeries.length ? ups / navSeries.length : null; // 辅助指标（日线口径；回合配对 S3）
  payload.cost_ratio_week = null;
  payload.trend_switch_hits = days.length && tradeDate ? turnsIn(input, days[0].date, tradeDate).length : null;
  const turns = tradeDate && days.length ? turnsIn(input, days[0].date, tradeDate) : [];
  const tc05 = num(input.dualTrack?.summary?.trackC?.['0.5']?.total); // key '0.5' 含点，不能用 pick 路径（split('.') 会断）
  const cumA = num(pick(input, 'dualTrack.summary.trackA.total'));
  const episodes = num(input.dualTrack?.summary?.trackC?.['0.5']?.episodes);
  // 2026-11-29 拆字段防呆：原 shadow_note 把三个不同源的概念焊成一行
  // （重放 episodes / P2 实盘门禁 / promote_params），读者必误读成「只差走流程」。
  // 现拆为三个独立事实，各自标注自己的门槛与状态。P2 触发节奏按历史均值给下限
  // （shift 档回归时点不可知，当前沉寂月数动态计算——不写死任何日期）。
  const dt = input.dualTrack || {};
  const p2Epi = num(dt.gates?.p2Episodes?.['0.5']) ?? num(dt.summary?.p2BitingEpisodes);
  const p2Start = dt.p2Start ?? null;
  const dtDaysAll = Array.isArray(input.dualTrackDays) ? input.dualTrackDays : [];
  const shiftDays = dtDaysAll.filter((d) => d && (d.regime || {}).key === 'shift');
  const lastShift = shiftDays.length ? shiftDays[shiftDays.length - 1].date : null;
  let paceNote = null;
  if (shiftDays.length >= 2 && dtDaysAll.length >= 2 && tradeDate) {
    const spanMs = Date.parse(tradeDate) - Date.parse(dtDaysAll[0].date);
    const months = spanMs / (1000 * 86400 * 30.44);
    if (months > 0) paceNote = `历史触发节奏约 ${(10 / (shiftDays.length / months)).toFixed(1)} 个月攒满 ${10} 个生效日`;
  }
  let dormantNote = null;
  if (lastShift && tradeDate) {
    const dorm = (Date.parse(tradeDate) - Date.parse(lastShift)) / (1000 * 86400 * 30.44);
    dormantNote = dorm >= 1 ? `已沉寂约 ${Math.floor(dorm)} 个月` : `未沉寂`;
  }
  // 2026-11-29 中途检查点机制化（docs/experiment_registry.md 拍板）：P2 生效日累计 ≥3 时，
  // 本行自动长出中途评估提示——否则 3/10 每周滚过去，到点也无人会停。被动触发必须可见：
  // 判据唯一出处是台账（生效日累计达 3 → 只读快照对账 + 是否等满 10），此处只提示不判。
  const P2_MID_GATE = 3;
  const checkpointNote = (p2Epi ?? 0) >= P2_MID_GATE
    ? `，⚠ 已达中途评估点（生效日 ≥${P2_MID_GATE}）：需出只读快照对账（docs/experiment_registry.md），不改任何参数`
    : '';
  payload.trend_switch_effect = {
    turns,
    shadow_note: tc05 != null && cumA != null
      ? `影子线（trackC 0.5 档）重放累计 ${tc05} vs 执行轨 ${cumA}（T1 窗生效日 ${episodes ?? '[未知]'}，克隆保真锚点，非晋升门禁）`
        + ` · P2 实盘影子生效日 ${p2Epi ?? 0}/10${p2Start ? `（基期 ${p2Start}）` : ''}${paceNote ? `，${paceNote}` : ''}${dormantNote ? `，${dormantNote}` : ''}，以 regime 转档为前提${checkpointNote}`
        + ` · 参数晋升走 promote_params（params.train→live OOS 门禁），与本行无关联`
      : null,
  };
  // 翻档质量台账（降级版）：只记不判，周报只出一行状态（渲染端取 .line）
  payload.shift_ledger = buildTurnLedger(input.dualTrackDays, days[0]?.date, tradeDate);
  const div = pick(input, 'dualTrack.summary.divergence');
  payload.param_suggestions = div && Number.isFinite(div.daysGt02)
    ? [{ topic: 'posGap 阈值', fact: `分歧 >0.02 达 ${div.daysGt02}/${pick(input, 'dualTrack.sample.days') ?? '?'} 天，0.02/0.03 告警阈值仍是 [待确认] 状态`, action: '提议进入确认流程，非本模块职责' }]
    : [];
  // 2026-11-09 因子健康度仪表并入周报（外部拍板：做完仪表后直接并入周报模板）
  //   数据来自 data/factor_health_history.json（调用方读档注入 input.factorHealth）；
  //   缺档时如实缺席（不补假数据）。仪表只读只报警——此处纯展示，无任何自动调参路径。
  const fhIn = input.factorHealth;
  if (fhIn && Array.isArray(fhIn.weeks) && fhIn.weeks.length) {
    const lw = fhIn.weeks[fhIn.weeks.length - 1];
    payload.factor_health = {
      status: fhIn.status || null,
      headline: fhIn.headline || null,
      week_alpha: num(lw.alpha),
      alpha_win_rate_8w: num(fhIn.metrics && fhIn.metrics.alphaWinRate8),
      sharpe8_display: num(fhIn.metrics && fhIn.metrics.sharpe8),
      seat_alpha: num(lw.seatAlpha),
      diverg_rate: num(lw.divergRate),
      regime_check: (Array.isArray(fhIn.regimeCheck) ? fhIn.regimeCheck : []).map((r) => ({
        regime: r.regime, label: r.label, weeks: r.weeks, avg_alpha: r.avgAlpha, win_rate: r.winRate,
      })),
      discipline: '仪表只读只报警；系统禁止自动改规则，重大调整人工评估后上线（docs/factor_health_gauge.md）',
    };
  }
  const extra = [];
  if (missingDays) extra.push({ field: 'week_return / max_drawdown_week', reason: `本周 ${missingDays} 个交易日 dayReturns.A 缺失，按 0 跳过（缺失不补 0，但复利口径如实披露跳过日数）`, ref: 'data/paper/dual_track.json::days' });
  return envelope({
    type: 'weekly',
    trigger: opts.trigger || 'schedule',
    date: tradeDate,
    generatedAt: opts.generatedAt || new Date().toISOString(),
    generatedBy: opts.generatedBy,
    payload,
    input,
    extraNotes: extra,
    sourceOverrides: overrides,
    simulationStock: opts.simulationStock ?? null,
  });
}

// ── 双轨合并（决议 1：generated_at 去重，即时轨一等公民，null 回填）──────
/**
 * 同 report_type+date 的两轨报告合并：
 *   · 基座 = generated_at 较新者；同刻即时轨（browser）优先；
 *   · 基座 null 字段从较旧轨回填（data_completeness 标注回填来源）；
 *   · missing_notes 按 field 去重合并；data_health.sources 就宽合并。
 * 纯函数：不改输入对象。
 */
export function mergeReports(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const newer = (x, y) => {
    if (x.generated_at !== y.generated_at) return x.generated_at > y.generated_at ? x : y;
    return x.generated_by === 'browser' ? x : y; // 同刻即时轨优先（一等公民）
  };
  const base = newer(a, b);
  const older = base === a ? b : a;
  const mergedPayload = { ...older.payload };
  const backfilled = [];
  for (const [k, v] of Object.entries(base.payload)) {
    // close_drawdown 是 live-only 字段（决议 A：实时账户当前回撤 dd_now），禁止从 archived
    //   （双轨 trackA.maxDd）回填——否则会把"策略基准历史最大回撤"跨源混入播报，正是要杜绝的。
    if (v == null && older.payload && older.payload[k] != null && k !== 'close_drawdown') {
      mergedPayload[k] = older.payload[k];
      backfilled.push(k);
    } else mergedPayload[k] = v;
  }
  const noteFields = new Set((base.missing_notes || []).map((n) => n.field));
  const missingNotes = [...(base.missing_notes || []), ...(older.missing_notes || []).filter((n) => !noteFields.has(n.field))];
  const sources = { ...(older.data_health?.sources || {}), ...(base.data_health?.sources || {}) };
  const overrides = {};
  for (const k of backfilled) overrides[k] = older.generated_by === 'browser' ? 'live' : 'archived';
  return {
    ...base,
    data_health: { sources },
    data_completeness: buildDataCompleteness(mergedPayload, overrides),
    payload: mergedPayload,
    missing_notes: missingNotes,
    merged_from: [base.generated_by, older.generated_by],
    backfilled_fields: backfilled,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 模拟选股层（S1.5 · 2026-10-06 决议 7/8 + 用户 S1.5 指令）
//
// 定位：只输出候选池、情绪判断、资金旁注、交易剧本与绑定记录，
//   不自动下单、不替代实盘决策、不保证候选上涨（非目标铁律）。
//   剧本是本模块的**生成物**（模板，script_source: 'template'），非信号。
//
// 判据矛盾裁决（显式披露）：S1.5 指令正文写"分位 <50 且 up 为启动"，但同指令
//   的示例要求 09-30（recover·分位 44.1·up）为**发酵期**——两者互斥。按已拍板
//   决议 7 的 v1.1 判据（<30 为启动）实现，与示例一致；阈值提取为
//   STARTUP_PCT_RANK_MAX 常量，一行可改。
// ═══════════════════════════════════════════════════════════════════════

/** ISO 周周一（纯日期运算，浏览器安全；S2 周报 week-start 推导）：'2026-09-30' → '2026-09-28'。 */
export function isoWeekStart(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // 回退到周一（0=周日 → 6 天）
  return d.toISOString().slice(0, 10);
}

// 五期英文枚举 → 中文标签（phase 保持英文枚举不动、phase_label 承载中文——
// 2026-10-06 用户拍板：契约稳定性优先；regime_raw 保留七态原始值供复盘追溯——决议 7）
export const PHASE_LABELS = { startup: '启动期', fermentation: '发酵期', climax: '高潮期', decline: '退潮期', freezing: '冰点期' };
export const PHASE_ENUM = Object.keys(PHASE_LABELS);
export const STARTUP_PCT_RANK_MAX = 30; // recover 细分阈值（矛盾裁决见上）
export const POSITION_SUGGESTION_ENUM = ['aggressive', 'neutral', 'defensive', 'wait'];
export const BINDINGS_KEY = 'airpt_sim_bindings_v1'; // 独立 localStorage key，不动现有账本 key

// 剧本模板参数（唯一出处；除前两个复用系统常量外均为模板结构参数，非风控规则）
export const SIM_SCRIPT_CONSTS = {
  hard_stop_loss: HARD_STOP_LOSS,        // -0.08（src/paper.js 系统常量，复用）
  take_profit_a_multiple: 2,             // A 剧本止盈 = 2×|止损|（指令指定）
  script_c_stop_loss: -0.05,             // C 剧本止损 -5%（S1.5 指令指定；剧本模板参数，非系统风控常量）
  b_position_factor: 0.5,                // B 剧本 = cap×0.5（半仓试探）
  c_position_factor: 0.2,                // C 剧本 = cap×0.2（轻仓反核）
  pool_max: 10,                          // 候选池上限（5-10 只，指令口径）
  pool_min: 5,
};

/**
 * 五期映射（决议 7 · 翻译层，判据唯一出处）。
 *   recover + pct_rank<30 + up → startup；其余 recover → fermentation；
 *   climax→climax、ebb→decline、ice→freezing；
 *   shift/unknown/其他 → phase 原样透出系统 key、phase_label=null（不硬塞五期，
 *   由调用侧进 warning_signals）。
 * @param {string} regime 七态 key（dualTrack.day.regime.key / signals.regime.latest.key）
 * @param {{pct_rank:number|null, dir:string|null}} substate 分位与方向（signals.regime.latest）
 * @returns {{phase:string, phase_label:string|null, regime_raw:string}}
 *   phase 英文枚举（契约稳定键）+ phase_label 中文（展示）+ regime_raw 七态原值（追溯）。
 *   四字段自洽不变式（单测锁定）：phase∈PHASE_ENUM ⇔ phase_label===PHASE_LABELS[phase]，
 *   且 regime_raw 恒等于入参原值（翻译层不丢信息）。
 */
export function mapPhase(regime, substate = {}) {
  const raw = regime ?? 'unknown';
  const pct = Number.isFinite(substate?.pct_rank) ? substate.pct_rank : null;
  const dir = substate?.dir ?? null;
  const out = (phase) => ({ phase, phase_label: PHASE_LABELS[phase] ?? null, regime_raw: raw });
  if (raw === 'recover') {
    const startup = pct != null && pct < STARTUP_PCT_RANK_MAX && dir === 'up';
    return out(startup ? 'startup' : 'fermentation');
  }
  const direct = { climax: 'climax', ebb: 'decline', ice: 'freezing' }[raw];
  if (direct) return out(direct);
  return { phase: raw, phase_label: null, regime_raw: raw }; // shift / unknown / 未识别 → 原样透出，无五期标签
}

/** 仓位建议映射（regime cap 的翻译，非新增风控规则；§9.2）。 */
export function mapPositionSuggestion(cap, phase) {
  if (!Number.isFinite(cap)) return 'wait';
  if (cap >= 0.7) return 'aggressive';
  if (cap >= 0.5) return 'neutral';
  if (cap >= 0.3) return 'defensive';
  return 'wait'; // cap≤0.2；映射外 phase 由调用方在 warning_signals 披露，仓位仍按帽
}

/**
 * A/B/C 三剧本模板（唯一出处；阈值全部来自 SIM_SCRIPT_CONSTS，不引入散落魔数）。
 *   A 顺势：高开/放量突破 → cap 仓位，止损 HARD_STOP_LOSS，止盈 2×止损；
 *   B 分歧：平开震荡 → 半仓试探，止损为条件位（破 5 日线，数字不可预知 → null，条件写进文本）；
 *   C 核按钮：低开/竞价弱 → 轻仓反核或观望，止损 -5%（指令指定）。
 * B/C 止盈指令未给数值 → null（条件文本描述），不造数。
 * @param {{code:string}} stock 候选股（code 仅用于剧本文本定位）
 * @param {{regimeCap:number}} ctx cap（dualTrack.day.regime.cap）
 */
export function buildScripts(stock, ctx = {}) {
  const cap = Number.isFinite(ctx.regimeCap) ? ctx.regimeCap : 0;
  const c = SIM_SCRIPT_CONSTS;
  const mk = (name, trigger_condition, position_ratio, stop_loss, take_profit, invalid_condition) => ({
    name, trigger_condition, position_ratio: Math.round(position_ratio * 1000) / 1000,
    stop_loss, take_profit, invalid_condition, script_source: 'template',
  });
  return [
    mk('A', `高开 >2% 或放量突破昨收上沿（${stock.code}，即时轨实时价判定）`,
      cap, c.hard_stop_loss, Math.abs(c.hard_stop_loss) * c.take_profit_a_multiple,
      '低开 >3% 或午前跌破昨收 -2%'),
    mk('B', '平开震荡：回踩 5 日线缩量企稳（即时轨实时价判定）',
      cap * c.b_position_factor, null, null, '放量跌破 5 日线（止损为条件位，非固定百分比，故 stop_loss=null 不造数）'),
    mk('C', '低开/竞价弱：观望或轻仓反核（情绪冰点逆势位）',
      cap * c.c_position_factor, c.script_c_stop_loss, null, '断板次日翻绿或 seats 转机构撤离'),
  ];
}

/** 基本面八字段 null 占位（决议 8：键常驻，后续接数据源直接填充，不改 schema）。 */
export function emptyFundamentals() {
  return {
    roe: null, revenue_growth: null, net_profit_growth: null,
    pe: null, pb: null, peg: null, market_cap: null, moat_note: null,
  };
}

// ── 任务一/任务二拆分（2026-10-09 用户指令）──────────────────────────────────
//   任务一 = 盘前观察清单（buildWatchlist）：昨收口径、只呈现事实、不含操作建议，
//            数据源只读昨收档（pain 连板梯队 + 既有外围档）。
//   任务二 = 盘中候选池（buildIntradayPool）：实时口径、每轮全量重算不沿用上轮，
//            数据源只认 data/intraday.json 当日快照。
//   两者的数据源 / 调度时间 / 输出标题物理隔离（daily.yml 各自独立 job + cron）。

/**
 * 盘前观察清单（任务一）：昨收口径只呈现事实，不含操作建议（不产 position_suggestion）。
 *   · ladder：pain.advance.detail（昨收连板梯队）按连板数降序 Top 10——代码/名称/
 *     连板数/晋级结果/当日涨幅/近期上榜次数，全部真实字段；
 *   · 封板质量：个股级封单额无档案（pools 落档仅计数）→ 以晋级结果+上榜频次代理，
 *     basis 如实标注，不造数；
 *   · overnight_sectors：隔夜消息面→热点板块映射——系统无资讯数据源，恒 null
 *     （missing_notes 披露），接源后填充不改 schema；
 *   · 外围影响不在此装（payload.overseas / overnight_exposure 既有真实档，渲染端同报）。
 * @param {object} input buildInput 产物（signals/global 等昨收档）
 * @param {{nameMap?:object}} opts paper_universe.symbols 注入（code→{name,appearances}）
 */
export function buildWatchlist(input, opts = {}) {
  // P0-2 陈旧闸（2026-10-10，与 buildSimulationStock 同一判据 stalePainReason）：
  //   pain 口径日 ≠ signals 档案锚 → 昨收连板梯队缺席（空 ladder + basis 报因），
  //   不拿旧梯队冒充（10-08 事故：观察清单连板数全取自 9-29 口径）。
  const painStale = stalePainReason(
    pick(input, 'signals.pain') ?? null,
    pick(input, 'signals.meta.tradeDate') ?? null,
  );
  const detail = !painStale && Array.isArray(input?.signals?.pain?.advance?.detail) ? input.signals.pain.advance.detail : [];
  const rows = [...detail].sort((a, b) => (b.lb ?? 0) - (a.lb ?? 0)).slice(0, 10);
  const zt = num(pick(input, 'signals.latest.zt_count'));
  const zb = num(pick(input, 'signals.latest.zb_count'));
  return {
    basis: painStale
      ? `昨收连板梯队缺席：pain ${painStale}——宁缺毋假，不用旧连板数冒充昨收梯队（2026-10-10 P0-2）`
      : 'pain.advance.detail 昨收口径连板梯队（封板质量以晋级结果+近期上榜频次代理，个股级封单额无档案）；不含操作建议',
    ladder: rows.map((r) => {
      const meta = opts.nameMap?.[r.code] ?? null;
      return {
        code: String(r.code),
        name: meta?.name ?? null,
        lb: r.lb != null && Number.isFinite(+r.lb) ? +r.lb : null,
        kept: typeof r.kept === 'boolean' ? r.kept : null,
        chg: r.chg != null && Number.isFinite(+r.chg) ? +r.chg : null,
        appearances: meta?.appearances != null && Number.isFinite(+meta.appearances) ? +meta.appearances : null,
      };
    }),
    overnight_sectors: null, // 无隔夜资讯数据源（missing_notes 披露），接源后填充
    max_lb: painStale ? null : num(pick(input, 'signals.pain.advance.maxLb')),
    broken_limit_ratio: Number.isFinite(zt) && Number.isFinite(zb) && zt + zb > 0 ? zb / (zt + zb) : null,
  };
}

// 2026-10-30 收拢到 config（#18）：盘中池过滤器阈值从 config.params.live.poolFilters 读取（含兜底，避免 config 缺失时行为漂移）。
import config from './config.js';
const _poolFilters = (config?.params?.live?.poolFilters) || {};
export const INTRADAY_POOL_FILTERS = _poolFilters.intraday || { chg_min: 3, chg_max: 7, liangbi_min: 2.0, top: 10 };

/** 连板池独立筛选规则（2026-10-10 P0 边界写死，用户指令「另行配置、只是不再复用趋势池涨幅过滤」）：
 *  · 连板计数：zt_lb 连板数 ≥ min_lb（2）——首板涨停属趋势池语义（被「未涨停」正常剔除），
 *    连板股不套涨幅带/未涨停（连板本就意味着当日已涨停）；
 *  · 量比 > liangbi_min（2.0）· 主力净流入 > main_net_min（0，为正）· 上限 top（10）；
 *  · 断板判定：最新快照 zt_lb 无此股或连板数 < min_lb → 剔除（连板身份消失/疑似炸板）；
 *  · 封单/换手：盘中快照无此二字段，不设判据（宁缺毋假——不发明数据源，数据源升级再扩）。
 *  ⚠ 与趋势池 INTRADAY_POOL_FILTERS 完全解耦——数值巧合相同（量比 2.0/Top 10）也各自独立演进，
 *    改一处绝不隐式影响另一处（这正是 10-09 事故的教训：判据复用 = 错配温床）。 */
export const STREAK_POOL_FILTERS = _poolFilters.streak || { min_lb: 2, liangbi_min: 2.0, main_net_min: 0, top: 10 };
export const STREAK_POOL_MIN_LB = STREAK_POOL_FILTERS.min_lb; // 兼容别名（历史引用/测试沿用）

/** A 股连续竞价收盘（北京 15:00）——收盘倒计时闸的唯一出处。 */
export const MARKET_CLOSE_BJ = '15:00';

/**
 * 距收盘剩余分钟数（纯函数，盘中语义）。14:30 为「不足 30 分钟」降级线的边界外沿：
 * 14:30:00 整 = 剩 30 分钟（不满"<30"）；14:31 = 29 分钟（触发降级）。
 * @param {string|null} timeBJ 'HH:mm' 或 'HH:mm:ss'（bjTime / capturedAtBJ 时间段）；非法 → null
 * @returns {number|null} 剩余分钟（向上取整到分钟粒度）；已过收盘 → 负数
 */
export function minutesToCloseBJ(timeBJ) {
  if (typeof timeBJ !== 'string') return null;
  const m = timeBJ.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const hh = +m[1], mm = +m[2], ss = m[3] ? +m[3] : 0;
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const nowMin = hh * 60 + mm + (ss > 0 ? 1 : 0); // 有秒即进位（14:30:01 → 已不足 30 分）
  const [ch, cm] = MARKET_CLOSE_BJ.split(':').map(Number);
  return (ch * 60 + cm) - nowMin;
}

/** is_valid 数值硬闸（2026-10-09 用户指令）：null / undefined / 空串 / 非有限数一律不放行。
 *  缺失就是缺失——核验字段缺失 = 剔除（unverifiable），展示字段缺失 = null 渲染 —，
 *  严禁默认值、推算或「+null===0」冒充（0 是真实行情值，负 PE 同理是真实值，保真不保齐）。 */
const isValidNum = (v) => v != null && v !== '' && Number.isFinite(+v);

/** is_valid 文本硬闸：null / 空白串 → null（渲染 —），不脑补名称。 */
const isValidText = (v) => (v == null || String(v).trim() === '') ? null : String(v).trim();

/**
 * 盘中候选池（任务二）：实时口径，每轮全量重算（不沿用上轮）。
 * 数据源只认 intraday 快照（hot.rows 实时榜 + pools.zt_codes 涨停名单）——与任务一
 * （昨收档）物理隔离；快照缺席/陈旧时**不回落昨收口径**，返回空池并如实报因。
 * 筛选（全部条件可核验才入选；核验不了 = 剔除并计数——宁缺毋假）：
 *   ① 涨幅 3%-7%（未涨停的启动带）② 量比 > 2.0（放量确认）
 *   ③ 未涨停（pools.zt_codes 权威 + 涨幅兜底）④ 主力净流入为正（东财 push2 f62）
 * 综合得分（权重内缺席重归一；有效分量 <2 → null 不硬算）：
 *   涨幅位置 0.3（带内 5% 中枢，1-|chg-5|/2）+ 量比 0.3（min(liangbi,5)/5）
 *   + 主力净流入 0.2（池内最大值为 1 的相对值）+ 板块热度 0.2（题材标签在强势榜家数占比）
 * 估值 PE-TTM/PB 与量比来自腾讯行情快照字段，缺失 → null（渲染 —）。
 * is_valid 硬闸（2026-10-09 用户指令）：全部字段先过闸——核验字段不过 = 剔除、展示字段
 *   不过 = null 渲染 —；题材无标签就空着、估值缺失就 —，严禁默认值/推算/脑补填充。
 *   筛后 0 只 → basis 首句显式报「今日无符合条件标的」，不凑数塞垃圾。
 * @param {object|null} intraday data/intraday.json（当日快照；null/陈旧 = 空池）
 * @param {{regimeCap?:number, tradeDate?:string, nowBJ?:string}} opts regimeCap（剧本模板）；
 *   tradeDate 北京当日（陈旧校验）；nowBJ 'HH:mm[:ss]'（收盘倒计时闸——缺省取快照
 *   capturedAtBJ 时段：池的降级判定跟着**数据时点**走，不跟构建机器的钟）
 * @returns {{pool:Array, basis:string, streak_pool:Array, streak_basis:string,
 *   trend_pool_mode:'trend'|'tomorrow_watch', minutes_to_close:number|null}}
 *   pool = 趋势池（四条件不变；距收盘<30分钟降级为「明日观察池」语义）；streak_pool =
 *   连板池（连板≥2 · 量比>2 · 主力净流入为正，不套涨幅带/未涨停——2026-10-10 用户指令）。
 */
export function buildIntradayPool(intraday, opts = {}) {
  const F = INTRADAY_POOL_FILTERS;
  const SF = STREAK_POOL_FILTERS; // 连板池独立判据（解耦于 F——见常量注释「边界写死」）
  const stale = intraday && opts.tradeDate && intraday.tradeDate !== opts.tradeDate;
  // 收盘倒计时降级（2026-10-10 用户指令）：距收盘不足 30 分钟 → 趋势池自动降级为
  //   「明日观察池」（观察语义，不作当日买入依据）。连板池不受影响——连板股当日
  //   已封板，不存在「买入窗口将关闭」的问题。
  const nowBJ = typeof opts.nowBJ === 'string' && opts.nowBJ
    ? opts.nowBJ
    : (typeof intraday?.capturedAtBJ === 'string' ? (intraday.capturedAtBJ.split(' ')[1] ?? null) : null);
  const minsToClose = minutesToCloseBJ(nowBJ);
  // 2026-11-09 C9 修复（用户拍板）：降级条件补上「已收盘」（minsToClose ≤ 0）——
  //   原判定 >0 把盘后（负数）漏在 'trend' 档，盘后仍按「当日趋势池」输出可买清单，
  //   直接误导盘后观察。收盘后与收盘前 30 分钟内一律降级为「明日观察池」（观察语义）。
  const tomorrowWatch = minsToClose != null && minsToClose < 30;
  // 扫描宇宙（任务二）：全市场筛选榜优先（screener——主力净流入降序前 100，带齐
  //   量比/PE/PB/行业），缺席才回落 hot 强势榜（≈涨停集中营，3-7% 启动带几乎恒空，
  //   仅作降级底座）。两个宇宙字段名同构，筛选/得分代码共用。
  const screenRows = !stale && Array.isArray(intraday?.screener?.rows) ? intraday.screener.rows : null;
  const boardRows = !stale && Array.isArray(intraday?.hot?.rows) ? intraday.hot.rows : [];
  const useScreen = !!(screenRows && screenRows.length);
  const universe = useScreen ? screenRows : boardRows;
  const universeName = useScreen
    ? `全市场筛选榜（东财 clist 主力净流入降序前 ${screenRows.length}）`
    : (boardRows.length ? 'hot 强势榜（全市场筛选榜缺席的降级底座；≈涨停集中营，3-7% 带几乎恒空）' : '无底座');
  const ztCodes = new Set(Array.isArray(intraday?.pools?.zt_codes) ? intraday.pools.zt_codes.map(String) : []);
  // 昨日涨停黑名单（v4 · 2026-10-10 P0 双池物理拆分）：趋势池「昨日涨停」过滤唯一源。
  //   快照落盘时从 ztpool_history 只读提取（16:00 入库流程零改动）；缺席（旧快照/
  //   历史未建）→ null：不可核验即不剔，basis 报因不冒充已过滤（宁缺毋假）。
  const prevZtCodes = !stale && Array.isArray(intraday?.pools?.prev_zt_codes)
    ? new Set(intraday.pools.prev_zt_codes.map(String)) : null;
  // 涨停池明细（v4）：fbt（首次封板 HHMMSS——一字判定）/fund（封单资金，元——
  //   连板池「封单质量」唯一真实源）。v3 旧快照无 fbt/fund → 无法判一字/无封单，
  //   streak_basis 报因，宁缺毋假。
  const ztDetailArr = !stale && Array.isArray(intraday?.pools?.zt_detail) ? intraday.pools.zt_detail : null;
  const ztDetailMap = ztDetailArr ? new Map(ztDetailArr.map((d) => [String(d?.c), d])) : null;
  // 连板身份（2026-10-10 双池拆分）：pools.zt_lb（东财 getTopicZTPool lbc，code→连板数）是
  //   唯一权威源——reason 标签猜连板 = 造数。旧快照（v2 无此字段）→ null，连板池报因不猜测。
  const ztLb = !stale && intraday?.pools?.zt_lb && typeof intraday.pools.zt_lb === 'object'
    ? intraday.pools.zt_lb : null;
  const ztLbTotal = ztLb
    ? Object.values(ztLb).filter((v) => Number.isFinite(+v) && Math.trunc(+v) >= SF.min_lb).length : 0;
  if (!universe.length) {
    // 契约补齐（2026-10-10 数据层迁移实测暴露）：早退分支必须与正常返回同构
    //   （pool/streak_pool/basis/streak_basis/mode/minutes 全齐）——此前缺
    //   streak_pool/streak_basis，宇宙为空（hot/screener 双缺席）时调用方
    //   读 built.streak_pool.length 直接 TypeError，属「空数据 → 崩溃」同类。
    return {
      pool: [],
      streak_pool: [],
      basis: stale
        ? `当日盘中快照缺席/陈旧（tradeDate ${intraday?.tradeDate ?? '无'} ≠ ${opts.tradeDate ?? '?'}），本轮不出候选池——不回落昨收口径（任务一/二数据源物理隔离）`
        : '盘中快照 hot.rows/screener 均缺席，本轮不出候选池（不回落昨收口径，数据源物理隔离）',
      streak_basis: stale
        ? `连板池无底座：快照缺席/陈旧（tradeDate ${intraday?.tradeDate ?? '无'} ≠ ${opts.tradeDate ?? '?'}）`
        : '连板池无底座：hot.rows/screener 均缺席，本轮空池（宁缺毋假）',
      trend_pool_mode: tomorrowWatch ? 'tomorrow_watch' : 'trend',
      minutes_to_close: minsToClose,
    };
  }
  // 题材维度按宇宙取：screener = 行业(f100，东财行业分类)；hot = reason '+' 拆标签
  //   （同花顺题材）。全宇宙计数 = 板块热度（同题材/同行业在榜家数）。
  const tagsOf = useScreen
    ? (r) => (r.industry ? [String(r.industry)] : [])
    : (r) => String(r?.reason || '').split('+').map((s) => s.trim()).filter(Boolean);
  const tagCount = {};
  for (const r of universe) for (const t of tagsOf(r)) tagCount[t] = (tagCount[t] || 0) + 1;
  const maxTag = Math.max(1, ...Object.values(tagCount));
  const rejected = { chg_band: 0, liangbi: 0, zt: 0, dt: 0, prev_zt: 0, main_net: 0, unverifiable: 0 };
  const streakRejected = { yizi: 0, liangbi: 0, main_net: 0, unverifiable: 0 }; // 连板池轨剔除台账
  const cands = [];
  const streakCands = [];
  for (const r of universe) {
    if (!r?.code) continue;
    // is_valid 硬闸：核验字段任一不过闸 → 剔除计数（宁缺毋假）。
    //   ⚠ +null === 0 的变体防线：''/null/undefined 全被 isValidNum 拦下，0 只能是真实 0。
    const chg = isValidNum(r.change_pct) ? +r.change_pct : null;
    const lb = isValidNum(r.liangbi) ? +r.liangbi : null;
    const mn = isValidNum(r.main_net) ? +r.main_net : null;
    const tags = tagsOf(r);
    // ── 连板池轨（白名单：昨日涨停 且 今日非一字；2026-10-10 P0 边界写死）──────────
    //   连板身份可核验（zt_lb ≥ SF.min_lb）即先行分流：lbc≥2 本身蕴含「昨日涨停且今日
    //   仍涨停」（白名单语义），不套涨幅带、不剔已涨停——用趋势池的「涨幅 3-7% · 未
    //   涨停」筛连板股会全数误剔（10-09 事故）。今日非一字（fbt<=092500 集合竞价封死
    //   = 无买入窗口无观察意义）：fbt 缺席（v3 旧快照）→ 不可判即不剔，报因不冒充。
    //   量比/主力净流入照旧把关；chg 降级为展示字段。
    const lbc = ztLb && isValidNum(ztLb[String(r.code)]) ? Math.trunc(+ztLb[String(r.code)]) : null;
    if (lbc != null && lbc >= SF.min_lb) {
      const ztd = ztDetailMap ? ztDetailMap.get(String(r.code)) : null;
      // fbt 规范化（2026-10-10 P0 修复）：历史档/旧快照 fbt 是数字（一字 092500 落成 92500，
      //   String 后 "92500">"092500" 判据失效——10-09 三只一字板漏池根因）。padStart 统一
      //   成 6 位 HHMMSS 字符串，数字档/字符串档同判。
      const fbt = ztd?.fbt != null ? String(ztd.fbt).padStart(6, '0') : null;
      if (fbt && fbt <= '092500') { streakRejected.yizi++; continue; }
      if (lb == null) { streakRejected.unverifiable++; continue; }
      if (lb <= SF.liangbi_min) { streakRejected.liangbi++; continue; }
      if (mn != null && mn <= SF.main_net_min) { streakRejected.main_net++; continue; }
      streakCands.push({ r, chg, lb, mn, lbc, fund: ztd?.fund != null ? ztd.fund : null, tags });
      continue;
    }
    // ── 趋势池轨（四条件 + 黑名单：昨日涨停/今日涨停/一字板）────────────────────
    if (chg == null || lb == null) { rejected.unverifiable++; continue; }
    // 今日涨停判定先于带外：~10% 的涨停股同时也在 3-7 带外，先归类「已涨停」台账更有
    //   信息量（zt_codes 是权威名单；chg≥9.9 是名单缺席时的兜底——正常涨停涨幅恒 >7）。
    //   一字板是今日涨停的子集（集合竞价封死），此闸一并覆盖「未涨停未一字」。
    if (ztCodes.has(String(r.code)) || chg >= 9.9) { rejected.zt++; continue; }
    // 跌停硬剔（2026-10-10 P0 用户指令「isLimitDown 直接剔除」）：不再依赖涨幅带兜底——
    //   台账显式归类（雪龙式断板跌停此前混在「带外」桶，归因不清）；-9.9 与校验层
    //   同款主板口径（ST 跌停 -5% 仍由涨幅带自然拦下，不另设分档）。
    if (chg <= -9.9) { rejected.dt++; continue; }
    // 昨日涨停黑名单（2026-10-10 P0 用户指令）：断板股（昨日涨停今日回落/跌停）当日
    //   若落进 3-7% 带即交叉污染趋势池（10-09 事故：雪龙 4 连板 -9.98% 跌停在池）。
    //   prev_zt_codes 缺席 → 不可核验即不剔（宁缺毋假，basis 报因）。
    if (prevZtCodes && prevZtCodes.has(String(r.code))) { rejected.prev_zt++; continue; }
    if (chg < F.chg_min || chg > F.chg_max) { rejected.chg_band++; continue; }
    if (lb <= F.liangbi_min) { rejected.liangbi++; continue; }
    if (mn != null && mn <= 0) { rejected.main_net++; continue; }
    cands.push({ r, chg, lb, mn, tags });
  }
  const maxMn = cands.length ? Math.max(...cands.map((c) => c.mn)) : 0;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const scored = cands.map((c) => {
    const parts = [
      [0.3, 1 - Math.abs(c.chg - 5) / 2],
      [0.3, Math.min(c.lb, 5) / 5],
      [0.2, maxMn > 0 ? c.mn / maxMn : 0],
      [0.2, c.tags.length ? Math.max(...c.tags.map((t) => (tagCount[t] || 1) / maxTag)) : null],
    ].filter(([, v]) => v != null && Number.isFinite(v));
    const wsum = parts.reduce((s, [w]) => s + w, 0);
    const score = parts.length >= 2 && wsum > 0
      ? Math.round((parts.reduce((s, [w, v]) => s + w * clamp01(v), 0) / wsum) * 100) / 100
      : null;
    return { ...c, score };
  }).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.mn ?? -Infinity) - (a.mn ?? -Infinity)).slice(0, F.top); // C8配套：mn 缺失排序兜底（防 NaN 比较）
  const pool = scored.map(({ r, chg, lb, mn, tags, score }) => {
    const bo = boardOf(String(r.code)); // 板块识别（含 创业板/科创板 标签）
    const pe = isValidNum(r.pe_ttm) ? +r.pe_ttm : null;
    const pb = isValidNum(r.pb) ? +r.pb : null;
    // 数据完整度（2026-10-09 用户指令）：题材/估值/资金三要素逐项清点，缺啥标啥——
    //   决不让「部分数据」冒充「完整画像」，推送行尾 ✅/⚠️ 一眼可辨。
    const missing = [
      ...(tags.length ? [] : ['题材']),
      ...(pe == null && pb == null ? ['估值'] : []),
      ...(mn == null ? ['资金'] : []), // 筛选硬条件下恒在场，仍按实况清点、不假设
    ];
    return {
      code: String(r.code),
      name: isValidText(r.name), // 空名 → null 渲染 —，不脑补
      board: bo.board,        // 板块键：main/gem/star/bj/fund/...（创业=gem，科创=star）
      boardLabel: bo.label,   // 板块标签：创业板/科创板/沪市主板/...（创业/科创个股在此显式打标签）
      score,
      themes: tags.length ? tags : null, // 题材：接口无标签 = null（渲染 —），不猜行业
      selection_reason: `量比 ${lb}`, // 推送行紧凑（口径在标题行；主力净流入在 fund_flow_note，页面完整版可见）
      intraday_chg: chg,
      fundamentals: {
        ...emptyFundamentals(),
        // 估值（PE-TTM/PB）：is_valid 过闸才放行；亏损股负 PE 是真实值保留，缺失 = null 渲染 —
        pe,
        pb,
      },
      data_completeness: { level: missing.length ? 'partial' : 'full', missing },
      fund_flow_note: `主力净流入 ${mn == null ? '未知' : '+' + Math.round(mn / 1e4) + ' 万'}（东财 push2 盘中实时）`,
      scripts: buildScripts({ code: String(r.code) }, { regimeCap: opts.regimeCap ?? 0 }),
      risks: ['盘中快照口径（抓取时点实时值，未定盘），涨停/炸板状态随时变化',
        chg >= 6.5 ? '贴近带内上沿（≥6.5%），追高风险放大' : null].filter(Boolean),
    };
  });
  const basis = (pool.length ? '' : '今日无符合条件标的（宁缺毋假，不凑数填充）；')
    + `${universeName} 实时现算（每轮全量重算，不沿用上轮）：涨幅 ${F.chg_min}-${F.chg_max}% · 量比 >${F.liangbi_min} · 未涨停未一字（pools.zt_codes）· 主力净流入为正（缺失视为通过）`
    + (prevZtCodes ? ` · 已滤昨日涨停 ${prevZtCodes.size} 只黑名单` : ' · ⚠ 昨日涨停黑名单缺席（旧快照无 prev_zt_codes）——断板股可能漏进趋势池')
    + `；扫 ${universe.length} 只，剔除——带外 ${rejected.chg_band} / 量比不足 ${rejected.liangbi} / 已涨停 ${rejected.zt} / 跌停 ${rejected.dt} / 昨日涨停 ${rejected.prev_zt} / 净流出或无源 ${rejected.main_net} / 字段缺失 ${rejected.unverifiable}；`
    + `得分=涨幅位置0.3+量比0.3+主力0.2+板块热度0.2（缺席重归一）`
    + (tomorrowWatch
      ? (minsToClose > 0
        ? `；距收盘 ${minsToClose} 分钟（<30）→ 趋势池自动降级为「明日观察池」（观察语义，不作当日买入依据——2026-10-10 用户指令）`
        : `；已收盘（${Math.abs(minsToClose)} 分钟前）→ 趋势池自动降级为「明日观察池」（盘后仅复盘，不输出可买清单——2026-11-09 C9 修复）`)
      : '');
  // ── 连板池装配（2026-10-10 双池拆分；P0 梯队评分）─────────────────────────────
  //   梯队评分（用户指令「连板池使用连板梯队/晋级率评分逻辑」——与趋势池的量价/资金流
  //   评分物理独立）：连板高度 0.6（lbc/池内最高——梯队归一）+ 主力净流入 0.4（池内
  //   最大值为 1 的相对值）；分量缺席重归一（同趋势池范式）。晋级率需全天收盘数据，
  //   盘中不可得 → 不发明（宁缺毋假）；封单质量以 seal_amount（东财 fund 真实额）展示。
  //   排序 = 梯队分降序 → 连板数降序 → 主力净流入降序；score（趋势池综合分）恒 null。
  const maxLbc = streakCands.length ? Math.max(...streakCands.map((c) => c.lbc)) : 0;
  const maxStreakMn = streakCands.length ? Math.max(...streakCands.map((c) => c.mn)) : 0;
  const streakScored = [...streakCands].map((c) => {
    const parts = [
      [0.6, maxLbc > 0 ? c.lbc / maxLbc : null],
      [0.4, maxStreakMn > 0 ? c.mn / maxStreakMn : null],
    ].filter(([, v]) => v != null && Number.isFinite(v));
    const wsum = parts.reduce((s, [w]) => s + w, 0);
    const streak_score = parts.length && wsum > 0
      ? Math.round((parts.reduce((s, [w, v]) => s + w * clamp01(v), 0) / wsum) * 100) / 100 : null;
    return { ...c, streak_score };
  }).sort((a, b) => (b.streak_score ?? -1) - (a.streak_score ?? -1) || b.lbc - a.lbc || b.mn - a.mn).slice(0, SF.top);
  const streak_pool = streakScored.map(({ r, chg, lb, mn, lbc, fund, streak_score, tags }) => {
    const bo = boardOf(String(r.code)); // 板块识别（含 创业板/科创板 标签）
    const pe = isValidNum(r.pe_ttm) ? +r.pe_ttm : null;
    const pb = isValidNum(r.pb) ? +r.pb : null;
    const missing = [
      ...(tags.length ? [] : ['题材']),
      ...(pe == null && pb == null ? ['估值'] : []),
      ...(mn == null ? ['资金'] : []),
      ...(fund == null ? ['封单'] : []),
    ];
    return {
      code: String(r.code),
      name: isValidText(r.name), // 空名 → null 渲染 —，不脑补
      board: bo.board,        // 板块键：main/gem/star/bj/fund/...（创业=gem，科创=star）
      boardLabel: bo.label,   // 板块标签：创业板/科创板/沪市主板/...（创业/科创个股在此显式打标签）
      score: null, // 趋势池综合分（量价/资金流）不套连板池——拆分即互不复用（10-09 事故根因）
      streak_score, // 连板池独立梯队分（连板高度 0.6 + 主力 0.4，缺席重归一）
      seal_amount: fund, // 封单资金（元，东财涨停池 fund 原值）——「封单质量」唯一真实源；缺席 null 渲染 —
      themes: tags.length ? tags : null,
      selection_reason: `${lbc} 连板`, // 连板高度即入选理由（复盘归因用，真实字段）
      intraday_chg: chg, // 连板池的 chg 是展示字段：缺失 → null 渲染 —（不作核验）
      fundamentals: {
        ...emptyFundamentals(),
        pe,
        pb,
      },
      data_completeness: { level: missing.length ? 'partial' : 'full', missing },
      fund_flow_note: `主力净流入 ${mn == null ? '未知' : '+' + Math.round(mn / 1e4) + ' 万'}（东财 push2 盘中实时）`,
      scripts: buildScripts({ code: String(r.code) }, { regimeCap: opts.regimeCap ?? 0 }),
      risks: ['连板池盘中口径（封板/炸板状态随时变化，抓取时点实时值）',
        '连板高度越高，晋级失败风险越大（断板负反馈）'],
    };
  });
  const streakSeen = streakCands.length + streakRejected.yizi + streakRejected.liangbi + streakRejected.main_net + streakRejected.unverifiable;
  const streak_basis = !ztLb
    ? '连板池：快照缺连板数字段（pools.zt_lb，旧版快照 v2），本轮连板池缺席——不猜测、不降级（宁缺毋假）'
    : (streak_pool.length ? '' : '连板池：今日无符合条件标的（宁缺毋假，不凑数填充）；')
      + `连板池实时现算（${universeName} ∩ zt_lb 连板≥${SF.min_lb}，白名单=昨日涨停且今日非一字）：连板≥${SF.min_lb}（昨日涨停蕴含）· 今日非一字（fbt>09:25）· 量比 >${SF.liangbi_min} · 主力净流入为正——不套涨幅带、不剔已涨停（连板池语义，2026-10-10 用户指令）；`
      + `zt_lb 连板≥${SF.min_lb} 共 ${ztLbTotal} 只，宇宙在榜 ${streakSeen} 只，剔除——一字 ${streakRejected.yizi} / 量比不足 ${streakRejected.liangbi} / 净流出或无源 ${streakRejected.main_net} / 字段缺失 ${streakRejected.unverifiable}`
      + (ztDetailMap ? '' : '；⚠ 快照缺 fbt/fund（v3 旧档）——一字不可判、封单缺席，宁缺毋假')
      + `；梯队分=连板高度0.6+主力净流入0.4（缺席重归一，与趋势池量价评分物理独立）；封单质量=seal_amount（东财 fund）`;
  return {
    pool, basis, streak_pool, streak_basis,
    trend_pool_mode: tomorrowWatch ? 'tomorrow_watch' : 'trend',
    minutes_to_close: minsToClose,
  };
}

/**
 * 候选池现算（决议 8 口径）：pain.advance.detail（连板活跃明细）按连板数降序取 5-10 只。
 *   · selection_reason 必填（连板数+当日涨跌+晋级结果，全部真实字段，复盘归因用）；
 *   · themes/fundamentals null 占位；name 经 opts.nameMap（paper_universe.symbols）注入，缺则 null；
 *   · 资金流向仅席位级真实数据作 fund_flow_note，个股级主力资金 null；
 *   · risks 只填系统可验证项（晋级失败率/大面/席位属性），解禁减持业绩雷不编造；
 *   · opts.intradayHot（S2）：{code: 盘中涨幅%} 映射（intraday.json::hot.rows 的 change_pct），
 *     注入则逐股填 intraday_chg——**不在强势榜 = null（不是 0）**，缺席与不涨严格区分。
 * @param {object} signals signals-latest.json
 * @param {{nameMap?:object, regimeCap?:number, seatNote?:string, advanceFailRate?:number, intradayHot?:object}} opts
 */
export function buildCandidatePool(signals, opts = {}) {
  const detail = Array.isArray(signals?.pain?.advance?.detail) ? signals.pain.advance.detail : [];
  const rows = [...detail].sort((a, b) => (b.lb ?? 0) - (a.lb ?? 0)).slice(0, SIM_SCRIPT_CONSTS.pool_max);
  if (!rows.length) return [];
  const failRate = Number.isFinite(opts.advanceFailRate) ? opts.advanceFailRate : Number.isFinite(signals?.pain?.advance?.failRate) ? signals.pain.advance.failRate : null;
  const seatNote = opts.seatNote ?? (signals?.seats?.verdict ? `${signals.seats.verdict.label}（席位级：instNet/northNet/hotNet 真值；个股级主力净流入系统无数据）` : null);
  const pool = rows.map((r) => {
    const meta = opts.nameMap?.[r.code] ?? null;
    const kept = r.kept ? '晋级成功' : '晋级失败';
    const hot = opts.intradayHot ? opts.intradayHot[r.code] : undefined;
    return {
      code: r.code,
      name: meta?.name ?? null,
      themes: null, // 题材标签无个股级数据源（momentum.fresh 只有题材名无成分股）
      selection_reason: `${r.lb} 连板（当日 ${r.chg}%，${kept}${meta?.appearances ? `，近期上榜 ${meta.appearances} 次` : ''}）`,
      intraday_chg: hot === undefined ? null : Number.isFinite(hot) ? hot : null, // S2：不在强势榜 = null ≠ 0
      fundamentals: emptyFundamentals(),
      fund_flow_note: seatNote,
      scripts: buildScripts({ code: r.code }, { regimeCap: opts.regimeCap ?? 0 }),
      risks: [
        r.kept ? `${r.lb} 板高位，连板晋级失败率 ${failRate != null ? `${Math.round(failRate * 100)}%` : '未知'}` : `昨日 ${r.lb} 板已晋级失败（chg ${r.chg}%），反核属逆势剧本`,
      ],
    };
  });
  return pool;
}

/**
 * 模拟选股段组装（sentiment_cycle + 仓位建议 + 候选池 + 模拟持仓 + 复盘占位）。
 *   即时轨（input.live）才填 simulation_positions（paperAccount.positions）；
 *   review 首期 null（复盘归因 S3 录入后才有数据，不造数）。
 * @param {object} input buildInput 产物
 * @param {{nameMap?:object, bindings?:Array}} opts paper_universe.symbols 注入（CI 侧读取）；
 *   bindings = loadBindings 读出的绑定记录（当日 code→script_name 联查填持仓跟踪，读取由调用方完成）
 */
export function buildSimulationStock(input, opts = {}) {
  const regimeKey = pick(input, 'dualTrack.day.regime.key') ?? pick(input, 'signals.regime.latest.key');
  const sub = pick(input, 'signals.regime.latest') ?? {};
  const { phase, phase_label, regime_raw } = mapPhase(regimeKey, { pct_rank: sub.pct_rank, dir: sub.dir });
  const cap = pick(input, 'dualTrack.day.regime.cap');
  const zt = pick(input, 'signals.latest.zt_count');
  const zb = pick(input, 'signals.latest.zb_count');
  const brokenRatio = Number.isFinite(zt) && Number.isFinite(zb) && zt + zb > 0 ? zb / (zt + zb) : null;
  const warnings = [];
  const painReason = pick(input, 'signals.pain.verdict.reason');
  if (painReason) warnings.push(painReason);
  const bigLoss = pick(input, 'signals.pain.bigLoss.list');
  if (Array.isArray(bigLoss) && bigLoss.length) warnings.push(`大面 ${bigLoss.length} 只：${bigLoss.map((b) => `${b.name} ${b.chg}%`).join('、')}`);
  const breadthDetail = pick(input, 'signals.breadth.snapshot.verdict.detail');
  if (breadthDetail) warnings.push(`宽度收窄（${breadthDetail}）`);
  if (phase === regime_raw && phase_label == null) warnings.push(`情绪周期映射外状态 ${regime_raw} 原样透出（不硬塞五期，决议 7）`);
  // P0-2 消费端保底（2026-10-10）：pain 口径日 ≠ signals 档案锚 → 候选池/最高板
  //   拒收旧连板梯队（判据与 signals 注入层同一出处 stalePainReason）。注入层闸
  //   在 CI 重组装时已拦截；此处兜底「signals-latest 本身是断供期间的旧档」——
  //   10-08 事故实录：候选池连板数全取自 9-29 口径（真实 10-08 收盘 8 板）。
  const painStaleReason = stalePainReason(
    pick(input, 'signals.pain') ?? null,
    pick(input, 'signals.meta.tradeDate') ?? null,
  );
  if (painStaleReason && pick(input, 'signals.pain')) warnings.push(`连板梯队口径陈旧已拒收（pain ${painStaleReason}）`);
  const sentiment_cycle = {
    phase,
    phase_label,
    regime_raw,
    phase_source: `regime=${regimeKey} · 分位 ${Number.isFinite(sub.pct_rank) ? sub.pct_rank : '未知'} · 方向 ${sub.dir ?? '未知'}${regimeKey === 'recover' ? `（recover 细分阈值 <${STARTUP_PCT_RANK_MAX} 为启动期）` : ''}`,
    limit_up_count: num(zt),
    // P0-2 消费端保底（2026-10-10）：signals-latest 若是陈旧档（pain.curDate ≠
    //   meta.tradeDate，注入层闸未及重组装时），最高板/昨涨停表现宁缺毋假置 null
    //   ——不拿旧连板高度冒充当日（10-08 事故：highest_chain=6，真实 8 板）。
    highest_chain: painStaleReason ? null : num(pick(input, 'signals.pain.advance.maxLb')),
    broken_limit_ratio: brokenRatio,
    yesterday_chain_performance: painStaleReason ? null : num(pick(input, 'signals.pain.perf.avg')),
    warning_signals: warnings,
  };
  // 候选池口径（2026-10-09 任务拆分；2026-10-10 双池拆分）：盘中报告用实时双池——
  //   candidate_pool = 趋势池（四条件）、streak_pool = 连板池（连板≥2，不套涨幅带/
  //   未涨停）；其余类型沿用 pain 连板口径（决议 8，streak_pool 恒 null）。
  //   opts.poolMode==='realtime' 但当日快照缺席/陈旧 → 空池如实报因，
  //   **不回落昨收口径**（数据源物理隔离）。
  let pool, poolBasis, streakPool = null, streakBasis = null, trendPoolMode = 'trend';
  // 实时情绪（2026-10-10 用户指令「情绪标签不能只输出 recover/发酵期」）：盘中报告的
  //   sentiment_cycle 读的是昨收口径 regime（日内不更新 → 长期 recover→发酵期）；滚动
  //   快照 rolling.emotion 是**当日涨停池明细现算**的六状态（冰点/退潮/高潮/主升/复苏/
  //   震荡，emotion_cycle 判据唯一出处），推送优先渲染实时值、缺席回落昨收口径。
  let liveEmotion = null;
  if (opts.poolMode === 'realtime') {
    const built = buildIntradayPool(opts.intradaySnapshot ?? null, { regimeCap: cap, tradeDate: opts.tradeDate });
    pool = built.pool; poolBasis = built.basis;
    streakPool = built.streak_pool; streakBasis = built.streak_basis;
    trendPoolMode = built.trend_pool_mode ?? 'trend';
    liveEmotion = opts.intradaySnapshot?.rolling?.emotion ?? null;
  } else {
    // P0-2 保底（接上 painStaleReason）：pain 陈旧 → 候选池缺席如实报因，
    //   绝不拿旧连板梯队冒充今日候选（10-08 事故现场：6 连板系 9-29 口径）。
    pool = painStaleReason
      ? []
      : buildCandidatePool(input.signals, { nameMap: opts.nameMap, regimeCap: cap, intradayHot: opts.intradayHot });
    poolBasis = painStaleReason
      ? `连板梯队缺席：pain ${painStaleReason}——宁缺毋假，不用旧连板数冒充今日梯队（2026-10-10 P0-2）`
      : 'pain.advance.detail 连板活跃明细按连板数降序（情绪面规则现算，决议 8：人工输入模式的辅助建议，可一键采纳不自动生效）';
  }
  // 实盘准入过滤（2026-10-29·老板实盘权限）：推送候选池/连板池也剔除无权限板块（北交所/创业板/科创板/ST/次新），
  //   与 recommendPicks 选股引擎口径一致（仅观察/推荐主板 00/60 标的）。模拟持仓(simulation_positions)是真实已有仓位，
  //   不在此列——权限只约束"新推荐/新观察"，不篡改历史持仓展示。
  pool = filterAdmissible(pool);
  if (streakPool) streakPool = filterAdmissible(streakPool);
  let simulation_positions = null;
  if (input.live && input.paperAccount?.positions) {
    // 绑定联查（读写职责边界）：绑定写入由 S3 前端 UI 在用户确认剧本时触发
    // （saveBindings 仅为 UI 复用的工具函数，本模块生成流程只读不写）；
    // 此处用调用方注入的 bindings（loadBindings 产物）按当日 code 联查，
    // 同日同股多条绑定取首条（UI 一次只确认一个剧本）。
    const bindings = Array.isArray(opts.bindings) ? opts.bindings : [];
    simulation_positions = Object.values(input.paperAccount.positions).map((p) => ({
      code: p.code, name: p.name ?? null, cost_price: num(p.avgCost), current_price: num(p.last),
      volume: num(p.qty), unrealized_pnl: num((p.last - p.avgCost) * p.qty), holding_days: num(p.days),
      script_name: bindings.find((b) => b && b.date === input.tradeDate && b.code === p.code)?.script_name ?? null,
      stop_loss_triggered: null, take_profit_triggered: null, // 触发回放依赖盘中实时价采样（S3 接线），首期 null 不造数
    }));
  }
  return {
    sentiment_cycle,
    position_suggestion: mapPositionSuggestion(cap, phase),
    pool_basis: poolBasis,
    candidate_pool: pool,
    // 连板池（2026-10-10 双池拆分）：仅盘中实时报告在场；盘后 pain 口径恒 null。
    //   streak_pool_basis 是「标题与标的一致」的口径唯一出处（推送标题逐字取自此处的筛选面）。
    streak_pool: streakPool,
    streak_pool_basis: streakBasis,
    // 收盘倒计时降级（2026-10-10）：'trend' | 'tomorrow_watch'（距收盘<30分钟）；
    //   盘后 pain 口径恒 'trend'（无当日买入窗口概念）。
    trend_pool_mode: trendPoolMode,
    // 构建所用快照拍（2026-10-10 推送前校验）：推送前校验只对**同拍**快照应用剔除——
    // 跨拍（补推旧档案/dispatch 延迟重跑）底座已换血，「掉出底座」是时点差不是违规，
    // 剔了会改写历史档案（周六本地冒烟实录：跨拍误剔 10/10）。跨拍仅审计不剔除。
    snapshotAtBJ: opts.poolMode === 'realtime' ? (opts.intradaySnapshot?.capturedAtBJ ?? null) : null,
    // 实时情绪（2026-10-10）：{date, emotion, score, metrics} 或 null（rolling 缺席 →
    //   推送回落昨收口径五期标签，不冒充）。
    live_emotion: liveEmotion,
    simulation_positions,
    review: null, // 复盘归因 S3 录入后才有数据；win_rate 口径 = 剧本命中/总执行（决议 4），缺席恒 null
  };
}

// ── 绑定记录（决议 6：人工输入 + 系统记录；独立 key，不动现有账本）────────
/**
 * 构造一条绑定记录（纯函数，不碰 storage）。
 * @returns {{date:string, code:string, script_name:string, note:string, bound_at:string}}
 */
export function makeBinding({ date, code, script_name, note = '', boundAt = new Date().toISOString() }) {
  if (!date || !code || !script_name) throw new Error('绑定记录必须含 date/code/script_name（人工输入三要素）');
  return { date, code, script_name, note, bound_at: boundAt };
}

/**
 * 绑定列表合并（幂等：同 date+code+script_name 不重复追加，返回新数组）。
 * @param {Array} list 现有绑定（可 null）
 * @param {object} binding makeBinding 产物
 */
export function mergeBindings(list, binding) {
  const arr = Array.isArray(list) ? list : [];
  const dup = arr.some((b) => b && b.date === binding.date && b.code === binding.code && b.script_name === binding.script_name);
  return dup ? arr : [...arr, binding];
}

/** 读绑定（storage 注入：浏览器传 localStorage，Node 测试传 mock；坏 JSON → 空表，不 throw）。 */
export function loadBindings(storage) {
  try {
    const raw = storage?.getItem?.(BINDINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

/**
 * 写绑定（storage 注入，同上）。职责边界（2026-10-06 拍板）：写入时机由 S3 前端
 * UI 在用户确认剧本时触发调用；本模块的报告生成流程只读（loadBindings）不写，
 * makeBinding/mergeBindings/saveBindings 仅为 UI 层复用的纯函数工具。
 */
export function saveBindings(storage, bindings) {
  storage?.setItem?.(BINDINGS_KEY, JSON.stringify(bindings));
  return bindings;
}

/**
 * 模拟导出（复用 exportAccount 机制，指令第 4 条）：账户导出串 + 绑定记录合并为一份 JSON。
 * @param {object} acct 模拟账户（src/paper.js 账本）
 * @param {Array} bindings 绑定记录列表
 * @returns {string} JSON（{ account: <exportAccount 反解>, bindings, exported_at }）
 */
export function exportSimulation(acct, bindings) {
  let account = null;
  try { account = JSON.parse(exportAccount(acct)); } catch (e) { account = { error: `账户导出失败：${e.message}` }; }
  return JSON.stringify({ account, bindings: Array.isArray(bindings) ? bindings : [], exported_at: new Date().toISOString() });
}
