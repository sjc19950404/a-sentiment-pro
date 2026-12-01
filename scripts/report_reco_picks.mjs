// 实战化「可交易性」只读报告（2026-10-27 用户指令）
//   复用 src/picks.js 的 recommendPicks（已内置 applyTradabilityFilters：剔除买不进的票 +
//   买点预期标注 + 烂板弱转强偏好），把「今日系统选股建议 + 买点预期 + 剔除的买不进票」落盘为
//   data/reco_picks_latest.json，供终端(terminal.html)展示给主理人。
//
//   ⚠ 铁律：本脚本只读 dual_track_latest.json + ztpool_history.json，绝不调用 paper.js 任何
//   买卖接口、绝不修改模拟盘账户——它只是把 recommendPicks 的结论"翻译"成前端可读的 JSON。
//
//   与 scripts/report_etf_hedge.mjs 同构（只读计算 + 写 JSON，零交易）。

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { decodeArchive } from '../src/lhb_codec.js';
import { marketTierVersion } from '../src/tier_policy.js';   // 产物档位口径版本戳   // v5.3：席位码→席位名（seatCode 校验、seatName 匹配）
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recommendPicks } from '../src/picks.js';
import { featuresOf } from '../src/lhbfilter.js';
// V5.3 核心引擎调优（2026-10-28）：极寒分化惩罚 + 主线降权过滤的共享纯函数（只读报告侧消费结论）。
import {
  detectClusteringBubble, computeRedIndustryRatio, buildMainLineInput, selectMainLine, penaltyApplies,
} from '../src/mainline_guard.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 与 scripts/paper_daily.mjs 同源：读 data/archive.json（完整档案，day 含 hot/lhb/summary.zt_codes 候选），
// 而非 dual_track_latest.json（仅 track 精简快照，无候选）。这是生产 recommendPicks 真正使用的数据。
const ARCHIVE = resolve(ROOT, 'data/archive.json');
const ZTPOOL = resolve(ROOT, 'data/ztpool_history.json');
const AUCTION = resolve(ROOT, 'data/auction_score.json');
const OUT = resolve(ROOT, 'data/reco_picks_latest.json');
const TOP_N = 6;

/* ═══ 2026-12-02 增量披露（原字段一律保留，只新增 note / auction 两个键）═══
 * 铁律：一个数字都不写死——封单/换手/封板时间/竞价全部从落档字段动态插值；
 * 合力只写「有席位明细」的逐票真值，没有就如实写无数据，绝不猜。 */
const num2 = (v, d = 2) => (v == null || !Number.isFinite(+v) ? null : +(+v).toFixed(d));
const yi = (v, d = 2) => (v == null || !Number.isFinite(+v) ? null : +(+v / 1e8).toFixed(d));  // 元 → 亿
const hhmmss = (v) => {
  if (!Number.isFinite(+v)) return null;
  const s = String(Math.floor(+v)).padStart(6, '0');
  return s.slice(0, 2) + ':' + s.slice(2, 4) + ':' + s.slice(4, 6);
};

// 当日涨停池按 code 建索引（收盘档：封单 fund / 换手 hs / 首末封 fbt/lbt / 封板次数 zbc）
function ztIndex(ztpool) {
  const m = new Map();
  for (const p of (Array.isArray(ztpool) ? ztpool : [])) {
    if (p && p.c) m.set(String(p.c), p);
  }
  return m;
}

// 当日竞价打分档按 code 建索引（已落档字段：jjPrice/jjPct/jjVol/jjAmt/amtRatio/chgLevel/yizi）
// 只取与推荐档同一交易日的记录——竞价档历史与当日合并在同一数组，盲取末条会串日。
function auctionIndex(dateStr) {
  const j = readJsonSafe(AUCTION);
  const rows = Array.isArray(j) ? j : [];
  const key = String(dateStr || '').replace(/\D/g, '');
  const day = rows.find((r) => r && key && String(r.trade_date).replace(/\D/g, '') === key)
    || (rows.length === 1 ? rows[0] : null);
  const m = new Map();
  for (const it of ((day && day.items) || [])) {
    if (it && it.c) m.set(String(it.c), it);
  }
  return m;
}

// 备注栏：逐维度拼真实数据；缺失就写「无档」，不填估算值。
function noteOf(code, p, ztMap, featMap, mainTheme) {
  const z = ztMap.get(String(code)) || null;
  const f = featMap.get(String(code)) || null;
  const parts = [];
  if (z) {
    const fund = yi(z.fund);
    const hs = num2(z.hs);
    parts.push('封单 ' + (fund == null ? '无档' : fund + ' 亿'));
    parts.push('换手 ' + (hs == null ? '无档' : hs + '%'));
    const fbt = hhmmss(z.fbt);
    if (fbt) parts.push('首封 ' + fbt);
    const lbt = hhmmss(z.lbt);
    if (lbt && lbt !== fbt) parts.push('末封 ' + lbt);
    // 缩量硬板：复用 picks.js 的实测判据（换手 <5% 或封单/流通市值 >5%），不另立口径
    const sealRatio = (z.ltsz > 0 && z.fund > 0) ? +(z.fund / z.ltsz * 100).toFixed(1) : null;
    const shrink = hs != null && hs < 5;
    const locked = sealRatio != null && sealRatio > 5;
    parts.push(shrink || locked
      ? '缩量硬板（' + [shrink && '换手 ' + hs + '%<5%', locked && '封单 ' + sealRatio + '%>5%'].filter(Boolean).join('、') + '）'
      : '非缩量硬板');
    if (Number.isFinite(+z.zbc) && +z.zbc > 0) parts.push('炸板 ' + Math.floor(+z.zbc) + ' 次');
  } else {
    parts.push('当日涨停池无档（非涨停或未落档）');
  }
  // 合力：仅当日龙虎榜有席位明细的票有真值；无席位就明确写无数据。
  if (f && f.onLhb && (f.buyByType || f.sellByType)) {
    const b = f.buyByType || {}, s = f.sellByType || {};
    const fmt = (k) => (b[k] == null ? '—' : b[k]) + '/' + (s[k] == null ? '—' : s[k]);
    parts.push('合力（买/卖·万）机构 ' + fmt('inst') + ' 北向 ' + fmt('north') + ' 游资 ' + fmt('hot'));
    if (f.instNetWan != null || f.northNetWan != null || f.hotNetWan != null) {
      parts.push('净买（万）机构 ' + (f.instNetWan ?? '—') + ' 北向 ' + (f.northNetWan ?? '—') + ' 游资 ' + (f.hotNetWan ?? '—'));
    }
  } else {
    parts.push('合力：当日无龙虎榜席位明细（不猜机构/北向/游资）');
  }
  // 龙头/主线：gateTags 是现成标签；主线名取当日 summary.main_theme；「前排支线」无口径不编。
  const tags = Array.isArray(p.gateTags) ? p.gateTags : [];
  if (tags.length) parts.push('标签 ' + tags.join('、'));
  if (mainTheme) parts.push('当日主线 ' + mainTheme);
  if (!tags.length && !mainTheme) parts.push('无主线/龙头标签');
  return parts.join('；');
}

function auctionOf(code, auctionMap) {
  const a = auctionMap.get(String(code));
  if (!a) return null;   // 无竞价档就是 null，前端如实显示「无竞价数据」
  return {
    jjPrice: num2(a.jjPrice), jjPct: num2(a.jjPct),
    jjVol: num2(a.jjVol), jjAmt: num2(a.jjAmt),
    amtRatio: num2(a.amtRatio), chgLevel: a.chgLevel || null,
    yizi: a.yizi || null,
    caliber: '9:25 竞价档；amtRatio=竞价额/昨日全天额（非量比）',
  };
}

/* ═══ 2026-12-02 隔夜委托竞价自动判定（用户定义）═══
 * 正面条件：缩量硬板 + 封单大 + 换手少 + 早封盘 + 合力足 + 龙头主线/前排支线。
 * 判据全部复用 src/picks.js 同源规则，**不新拍阈值**：
 *   封板晚  fbt >= LATE_SEAL_TIME(100000, picks.js:620)
 *   封单弱  fund/ltsz <= 5%（lockedSeal 5%, picks.js:647 的反向）
 *   换手高  hs >= 5%（shrinkBoard 5%, picks.js:646 的反向）
 *   烂板    zbc > 0（盘中开板, picks.js:661）
 *   合力足  机构/北向/游资逐票净买合计 > 0（有席位明细才算，无则如实标注不猜）
 *   龙头    gateTags 含「核心龙头」；「前排支线」全库无落档口径，不编造。
 * 铁律：label 中所有实测数字从落档字段动态插值，不写死。
 */
const OVERNIGHT_CFG = Object.freeze({
  lateSeal: 100000,   // 与 picks.js LATE_SEAL_TIME 同源
  sealPct: 5,         // 与 picks.js lockedSeal 5% 同源
  turnPct: 5,         // 与 picks.js shrinkBoard 5% 同源
});

function overnightOf(code, p, ztMap, featMap) {
  const z = ztMap.get(String(code)) || null;
  const f = featMap.get(String(code)) || null;
  const reasons = [];
  let fund = null, hs = null, fbt = null, zbc = null, sealRatio = null;
  if (!z) {
    reasons.push('当日涨停池无档（非涨停或未落档）');
  } else {
    fund = yi(z.fund);
    hs = num2(z.hs);
    fbt = hhmmss(z.fbt);
    zbc = Number.isFinite(+z.zbc) ? Math.floor(+z.zbc) : null;
    sealRatio = (z.ltsz > 0 && z.fund > 0) ? +(+z.fund / +z.ltsz * 100).toFixed(2) : 0;
    if (zbc && zbc > 0) reasons.push('烂板（炸板 ' + zbc + ' 次）');
    if (Number.isFinite(+z.fbt) && +z.fbt >= OVERNIGHT_CFG.lateSeal) {
      reasons.push('封板晚（首封 ' + fbt + ' ≥ 10:00）');
    }
    if (sealRatio <= OVERNIGHT_CFG.sealPct) {
      reasons.push('封单弱（' + (fund == null ? '无档' : fund + ' 亿') + '，占流通市值 ' + sealRatio + '% ≤ ' + OVERNIGHT_CFG.sealPct + '%）');
    }
    if (hs == null || hs >= OVERNIGHT_CFG.turnPct) {
      reasons.push('换手高（' + (hs == null ? '无档' : hs + '%') + ' ≥ ' + OVERNIGHT_CFG.turnPct + '%）');
    }
  }
  // 合力足：逐票三类净买合计 > 0；无当日席位明细就明说不足，不用市场级数据冒充个股合力。
  const nets = f && [f.instNetWan, f.northNetWan, f.hotNetWan].filter((v) => v != null);
  let forceNetWan = null;
  if (!f || !f.onLhb || !nets || nets.length < 3) {
    reasons.push('合力不足（无当日龙虎榜逐票席位明细，不猜机构/北向/游资）');
  } else {
    forceNetWan = +nets.reduce((a, b) => a + b, 0).toFixed(2);
    if (!(forceNetWan > 0)) reasons.push('合力不足（机构/北向/游资净买合计 ' + forceNetWan + ' 万 ≤ 0）');
  }
  const tags = Array.isArray(p.gateTags) ? p.gateTags : [];
  const leaderTag = tags.includes('核心龙头');
  if (!leaderTag) reasons.push('无核心龙头落档标签（前排支线无落档口径，不猜）');

  const verdict = reasons.length ? '❌禁止隔夜' : '✅可隔夜候选';
  return {
    verdict,
    // 用户要的直接结论格式：通过只给 ✅；不通过括号里逐条列真实原因，不用人工翻备注
    label: verdict === '✅可隔夜候选' ? verdict : verdict + '（' + reasons.join(' / ') + '）',
    reasons,
    checks: {
      ztInPool: !!z, firstSeal: fbt, breakCount: zbc,
      sealFundYi: fund, sealRatioPct: sealRatio, turnoverPct: hs,
      forceNetWan, leaderTag,
    },
    caliber: '判据复用 picks.js：封板晚≥10:00(LATE_SEAL_TIME)；封单占流通≤5%(lockedSeal反向)；'
      + '换手≥5%(shrinkBoard反向)；炸板>0=烂板；合力=机构/北向/游资逐票净买合计>0；'
      + '龙头=gateTags含核心龙头（前排支线无落档口径，不猜）。仅为盘面结构判定，不构成投资建议。',
  };
}

// 当日涨停池：ztpool_history 按日匹配 day.trade_date（归一化去非数字）
function loadZtpoolForDay(dateStr) {
  try {
    const hist = JSON.parse(readFileSync(ZTPOOL, 'utf8'));
    const key = String(dateStr == null ? '' : dateStr).replace(/\D/g, '');
    const hit = (Array.isArray(hist) ? hist : []).find((e) => e && String(e.date).replace(/\D/g, '') === key);
    return hit && Array.isArray(hit.pool) ? hit.pool : null;
  } catch { return null; }
}

function readJsonSafe(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

// 取档案最新交易日（与 paper_daily.mjs 一致：days = all_days 过滤 trade_date，取末日）
function latestDay() {
  const arch = readJsonSafe(ARCHIVE);
  if (!arch) return null;
  /* 【2026-11-24 v5.3】档案落盘时 lhb_codec 把席位名压成 meta.seatCodes 下标（数字）。
   * 游资挂件按名称匹配——数字码永不命中（因子从上线起在 Pi 侧从未生效）。读档侧
   * decodeArchive 还原 seatName；seatCode 只在 codec 内做校验/去重，不参与匹配。 */
  const decoded = decodeArchive(arch);
  const days = (decoded.all_days || []).filter((d) => d && d.trade_date);
  return days.length ? days[days.length - 1] : null;
}

function main() {
  const day = latestDay();
  if (!day) { console.error('[reco-picks] 读取 archive.json 失败或无可交易日 → 跳过'); process.exit(0); }
  const date = day.trade_date || null;
  const emotionScore = Number.isFinite(+(day.emotion && day.emotion.value)) ? +(day.emotion.value) : (Number.isFinite(+day.score) ? +day.score : null);
  const ztpool = loadZtpoolForDay(date);

  // 补丁一（V5.3·2026-10-28 收紧调参·第二种方案）：极寒分化惩罚——读取完整日的上涨家数与红盘行业占比。
  //   仅作用于本次只读报告的推演结论（不写归档）。收紧：仅当「原 regime 已是 recover/climax」且触发极寒分化才扣分降级。
  const _upCount = Number.isFinite(day?.summary?.up_count) ? day.summary.up_count : null;
  const _redIndustryRatio = computeRedIndustryRatio(day?.industry);
  const { isClusteringBubble, penalty } = detectClusteringBubble({ upCount: _upCount, redIndustryRatio: _redIndustryRatio });
  // 当日 regime（与 paper_daily 同口径，取自 signals-latest；缺失 → null → 保守不扣分）
  let regimeKey = null;
  try { regimeKey = JSON.parse(readFileSync('data/signals-latest.json', 'utf8'))?.dailyReport?.tag?.key || null; }
  catch { regimeKey = null; }
  const _applyPenalty = penaltyApplies(isClusteringBubble, regimeKey);
  // 补丁三依赖：权威主线（day.summary.main_theme）构造主线对象 + 克隆打标。
  const _mainLineInput = buildMainLineInput(day, day?.summary?.main_theme);
  const mainLine = selectMainLine(_mainLineInput ? [_mainLineInput] : []);
  // 情绪分扣分（仅本次推演；原始 day 不动）：仅 applyPenalty 时扣分
  const effEmotionScore = emotionScore != null ? emotionScore - (_applyPenalty ? penalty : 0) : emotionScore;

  /* v5.3：挂件复活——显式传标准化前的席位明细（picks.js 内部 seat_norm 标准化后匹配），
   * 加分固定 +5 上限（旧版 ×2 是主导因子，九阳 47→65 的失控来源之一）。 */
  const seatsDetail = (day.summary && day.summary.seats && day.summary.seats.detail) || null;
  const res = recommendPicks(day, { topN: TOP_N, emotionScore: effEmotionScore, ztpool, isClusteringBubble, mainLine, fullBelow: true, seatsDetail });

  // 增量披露索引（原字段一个不改）：涨停池封单/换手/封板时间、竞价档、席位合力
  const ztMap = ztIndex(ztpool);
  const auctionMap = auctionIndex(date);
  const featMap = new Map();
  for (const c of (res.picks || []).concat(res.belowAll || res.belowThreshold || [])) {
    if (c && c.code) featMap.set(String(c.code), featuresOf(String(c.code), day));
  }
  const mainThemeName = (day.summary && day.summary.main_theme && day.summary.main_theme.name)
    || null;

  const picks = (res.picks || []).map((p) => ({
    code: String(p.code),
    name: p.name || null,
    buyPoint: p.buyPoint || null,
    weakToStrong: !!p.weakToStrong,
    probText: p.probText || null,
    probScore: (p.prob && Number.isFinite(+p.prob.score)) ? Math.round(+p.prob.score) : null,
    changePct: Number.isFinite(+p.changePct) ? +p.changePct : null,
    streakText: p.streakText || null,
    streakTop: !!p.streakTop,
    gateTags: p.gateTags || null,
    suggestWeight: p.suggestWeight != null ? p.suggestWeight : null,
    // ↓ 2026-12-02 增量字段（原字段全部保留）：备注 + 竞价关联 + 隔夜判定
    note: noteOf(p.code, p, ztMap, featMap, mainThemeName),
    auction: auctionOf(p.code, auctionMap),
    overnight: overnightOf(p.code, p, ztMap, featMap),
  }));

  /* 【2026-11-24 拍板二：前端只渲染不自算】此前前端 mountReco 用 archive-recent.json
   * 自己重跑 recommendPicks（参数不同：无 isClusteringBubble/mainLine/情绪扣分）——
   * 同日两套结论（实测 11-23：前端 118/14/推荐3 vs 本档 117/13/推荐0），口径漂移源头。
   * 本档新增 observe（观察档=kept 里 suggestWeight=0 或未过买入门槛的票）与 stats
   * （候选池/剔除/未达门槛计数），前端改为直读本档渲染，不再自算。 */
  /* 观察档 = kept 里未获仓位（suggestWeight=0，如狂热/冰点帽）+ belowThreshold（未过
   * 买入门槛 57 的次品格）——同参数同数据源，只换门槛（拍板原文）。
   * 【2026-11-24 observe 选取规则扩充（B3 验收线）】below 全量 ~104 只只取前 8 时，
   * "当日涨停但引擎不推"的次品格（最有盘面信息量的观察对象，如 11-23 九阳/风华/通化，
   * 分数 47/51 排 #89/#9/#11）会被高分非涨停票挤出——切档后三票从卡上消失=用户明令
   * 的失败形态。改为：kept 无仓位 + below 里「当日涨停」的全部（上限 12，按分降序）
   * + below 非涨停的前 4——涨停观察票优先展示。 */
  const toObserve = (p, tier) => ({
    code: String(p.code),
    name: p.name || null,
    changePct: Number.isFinite(+p.changePct) ? +p.changePct : null,
    probScore: (p.prob && Number.isFinite(+p.prob.score)) ? Math.round(+p.prob.score) : null,
    streakText: p.streakText || null,
    gateTags: p.gateTags || null,
    isZt: !!p.isZt,
    suggestWeight: p.suggestWeight != null ? p.suggestWeight : 0,
    observeTier: tier,
    // ↓ 2026-12-02 增量字段（原字段全部保留）
    note: noteOf(p.code, p, ztMap, featMap, mainThemeName),
    auction: auctionOf(p.code, auctionMap),
    overnight: overnightOf(p.code, p, ztMap, featMap),
  });
  const keptNoWeight = (res.picks || []).filter((p) => !(p.suggestWeight > 0)).map((p) => toObserve(p, 'kept_no_weight'));
  const belowAll = (res.belowAll || res.belowThreshold || []);
  const belowZt = belowAll.filter((p) => p && p.isZt).slice(0, 12).map((p) => toObserve(p, 'below_zt'));
  const belowOther = belowAll.filter((p) => p && !p.isZt).slice(0, 4).map((p) => toObserve(p, 'below_threshold'));
  const observe = keptNoWeight.concat(belowZt, belowOther);

  const out = {
    date,
    marketTierVersion: marketTierVersion(),
    generated_at: new Date().toISOString(),
    emotionScore,
    ztpoolLoaded: !!ztpool,
    picks,
    observe,
    stats: {
      universe: Number.isFinite(+res.pool) ? +res.pool : null,
      removed: (res.rejected || []).length,
      kept: (res.pred && Number.isFinite(+res.pred.kept)) ? +res.pred.kept : (res.picks || []).length,
      below: (res.pred && Number.isFinite(+res.pred.below)) ? +res.pred.below : null,
      minProb: (res.pred && Number.isFinite(+res.pred.minProb)) ? +res.pred.minProb : null,
      observeCount: null,  // 落档后回填
      // 汇总型过滤（极寒分化/高开急拉）只有 reason+count+note、无个股 code——
      // 混进 rejected 会显示成一条无名「大概率亏」。单独披露，个股列表保持一一对应。
      filterNotes: (res.rejected || []).filter((r) => !r.code && (r.note || r.reason))
        .map((r) => ({ reason: r.reason, count: r.count ?? null, note: r.note || null })),
    },
    // 只留有 code 的个股剔除；每条 reasons 必须是非空真实依据，不再兜底空数组。
    rejected: (res.rejected || []).filter((r) => r && r.code).map((r) => ({
      code: String(r.code),
      name: r.name || null,
      // 三类来源字段并存：可交易性剔除用 reasons[]，预测引擎用 reason+why，
      // 汇总过滤用 note。此前只读 [reason,why] 把可交易性的 reasons[] 整个丢了
      // → 前端兜底「大概率亏」（中嘉博创 11-30 空理由实证）。
      reasons: [...(Array.isArray(r.reasons) ? r.reasons : []), r.reason, r.why, r.note].filter(Boolean),
    })),
    note: res.note || null,
  };
  out.stats.observeCount = out.observe.length;

  writeFileSync(OUT, JSON.stringify(out, null, 2));
  const untradable = (res.rejected || []).filter((r) => (r.reasons || []).some((x) => /买不进/.test(x))).length;
  console.log(`[reco-picks] date=${date} 涨停池=${ztpool ? ztpool.length + '只' : '缺失(no-op)'} ` +
    `推荐=${picks.length} 只（弱转强 ${picks.filter((p) => p.weakToStrong).length} 只） ` +
    `剔除=${res.rejected.length} 只（其中买不进 ${untradable} 只）`);
}

main();
