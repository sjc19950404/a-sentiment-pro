// 降仓退出规则实验：现状(转档即退=单日帽+平滑回补) vs 帽子延续 T=5 / T=10（2026-11-29 拍板）。
//
// 机制事实（src/backtest.js::positions 实证）：影子帽 maxPosByDay 只在 shift 当日给出，
//   T+1 生效绑定仓位；次日帽即消失，「持有期 ~5.2 天（19 次事件实测）」是 maxPosChg
//   平滑回补的涌现结果，不是设计参数。故「转档即退」就是现状本身（帽子与 shift 档
//   共存亡，绑定窗口已是最短），本实验的两个真变体是**拉长方向**：帽子在 shift 触发
//   起延续 T 个交易日（T=5 / T=10；重叠事件合并，与账本 biting 语义同源）。
//
// 角色（2026-11-29 拍板修订）：
//   · 现状   = 控制组：必须复现正式账本 C0.5 的 total/maxDd（克隆保真 1e-6），
//              复现不出 = 实验装置故障，全部结果作废；
//   · T=5    = 温和拉长；T=10 = 强拉长。判据只认 OOS 纯净窗（前 80%/后 20%，与
//              promote_params 同切分）：看相对现状的 OOS 超额差。⚠ OOS 段内无 shift
//              事件时该列是引擎路径状态残留（非真实对局），不作判据；此时结论只能
//              由 IS 全样本 total/maxDd/sharpe 三指标方向一致性给出（2026-11-29 修订）。
//   · n_eff（⌊天数/窗长⌋）只作自由度天花板披露，绝不冒充样本量（2026-11-29 n_eff 拍板）。
//
// ⚠ entry/hold 残差列（2026-11-29 拍板修订）：这是各变体**自有绑定日划分**下的残差项，
//   非 total 的加性分解、行间不可比、与其它口径的持有期拆分不可对账。控制组 hold≈0
//   来自恒等关系（T=0 无额外持有日），**不构成证据**，不能读作「现状降仓几乎不亏」。
//   结论绝不停在这两列上——只看 total/maxDd/sharpe 与克隆保真闸。
//
// 只读：本脚本不写任何文件、不碰正式账本与 T1 锚点 tripwires（paper_dual_track.mjs 零改动）。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import config from '../../src/config.js';
import { decodeArchive } from '../../src/lhb_codec.js';
import { classifySeries } from '../../src/regime.js';
import { BASE_PARAMS, scoreWith, positions, turnoverCost, metrics } from '../../src/backtest.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const TIER = 0.5;            // 影子档：0.5（与周报 shadow_note 同一档）
const VARIANTS = [5, 10];    // 帽子延续交易日数（现状 = 1 = 控制组，即 capsBase 本身）

// ── 输入重建（与 paper_dual_track.mjs 逐行同款） ──
const arch = decodeArchive(JSON.parse(readFileSync(join(ROOT, 'data', 'archive.json'), 'utf8')));
const days = (arch.all_days || []).filter((d) => d && d.trade_date && !(d.emotion && d.emotion._backfill));
if (days.length < 5) { console.error('[exit-exp] 样本不足'); process.exit(1); }
const dates = days.map((d) => d.trade_date);
const factorsByDay = days.map((d) => d.emotion?.factors || {});
const ASSETS = config.backtest.assets;
const retsByAsset = {};
for (const a of ASSETS) {
  retsByAsset[a] = days.map((d) => {
    const v = d.indexes?.[a];
    return Number.isFinite(v) ? v / 100 : 0;
  });
}
const TR = config.params.train;
const plainW = {};
for (const [wk, pk] of Object.entries(config.factorKeyMap)) plainW[pk] = TR.weights[wk];
const pV52 = { ...BASE_PARAMS, ...TR.thresholds, ...TR.stops, ...TR.costModel };
const scores = scoreWith(factorsByDay, plainW);
const n = scores.length;

const regimeDays = days.map((d) => ({
  trade_date: d.trade_date,
  value: d.emotion ? d.emotion.value : null,
  pct_rank: d.emotion ? d.emotion.pct_rank : null,
  seal_pct: d.summary ? d.summary.seal_pct : null,
}));
const regimeKeys = classifySeries(regimeDays).map((s) => s.key);
const shiftIdx = regimeKeys.map((k, i) => (k === 'shift' ? i : -1)).filter((i) => i >= 0);

// 池合成（与 paper_dual_track.poolRun 同款：等权、含成本、positions 为生产引擎唯一出处）
function poolRun(p) {
  const strat = new Array(n).fill(0);
  const pos = new Array(n).fill(0);
  let opens = 0;
  for (const a of ASSETS) {
    const pa = positions(scores, retsByAsset[a], p);
    const ca = turnoverCost(pa, pV52);
    for (let i = 0; i < n; i++) {
      strat[i] += (retsByAsset[a][i] * pa[i] - ca[i]) / ASSETS.length;
      pos[i] += pa[i] / ASSETS.length;
      if (pa[i] > 0 && (i === 0 || pa[i - 1] === 0)) opens++;
    }
  }
  return { strat, pos, perf: metrics(strat, pos, opens, 0) };
}

const A = poolRun(pV52);

// 帽子序列：现状 = 仅 shift 当日（绑定 T+1）；变体 T = shift 触发日起延续 T 个交易日（重叠合并）
const capsBase = regimeKeys.map((k) => (k === 'shift' ? TIER : null));
const capsVariant = (T) => {
  const caps = new Array(n).fill(null);
  for (const j of shiftIdx) {
    for (let i = j; i < Math.min(n, j + T); i++) caps[i] = TIER;
  }
  return caps;
};

// 克隆保真闸：现状重放必须逐位复现正式账本 C0.5（否则装置故障，全部结果作废）
const clone = JSON.parse(readFileSync(join(ROOT, 'data', 'paper', 'dual_track_latest.json'), 'utf8'));
const refC = clone.summary?.trackC?.[String(TIER)];
const base = poolRun({ ...pV52, maxPosByDay: capsBase });
const CLONE_TOL = 1e-6;
const dTotal = Math.abs(base.perf.total - (refC?.total ?? NaN));
const dMaxDd = Math.abs(base.perf.maxDd - (refC?.maxDd ?? NaN));
console.log(`[exit-exp] 克隆保真（现状 C${TIER} ↔ 正式账本）: total Δ=${dTotal.toExponential(2)} maxDd Δ=${dMaxDd.toExponential(2)}`);
if (!(dTotal <= CLONE_TOL && dMaxDd <= CLONE_TOL)) {
  console.error(`[exit-exp] 装置故障：现状重放与正式账本不一致（容差 ${CLONE_TOL}）→ 全部结果作废，拒绝出结论`);
  process.exit(1);
}

// entry/hold 分解：绑定日 = 帽子首个生效日（shift 当日的 T+1，raw[i-1] 返回语义）
function decompose(caps, res) {
  const bindDays = new Set();
  for (let i = 0; i < n; i++) {
    if (caps[i] != null && (i === 0 || caps[i - 1] == null)) bindDays.add(i + 1);
  }
  let entry = 0, hold = 0, devDays = 0;
  for (let i = 0; i < n; i++) {
    const ex = res.strat[i] - A.strat[i];
    if (Math.abs(ex) < 1e-12) continue;
    devDays++;
    if (bindDays.has(i)) entry += ex;
    else hold += ex;
  }
  return { entry, hold, devDays };
}

// OOS 切分（与 promote_params 同款：最后 20% 为样本外）
const oosStart = Math.floor(n * 0.8);
function excessSum(res, lo, hi) {
  let s = 0;
  for (let i = lo; i < hi; i++) s += res.strat[i] - A.strat[i];
  return s;
}

console.log(`[exit-exp] 样本 ${n} 天（${dates[0]} → ${dates[n - 1]}），shift 触发 ${shiftIdx.length} 次，OOS 起点 ${dates[oosStart]}`);
console.log(`[exit-exp] n_eff 天花板：5 日窗 ⌊${n}/5⌋=${Math.floor(n / 5)}、10 日窗 ${Math.floor(n / 10)}（仅披露，不冒充样本量）`);
console.log('');

const rows = [
  { label: '现状(=转档即退,控制组)', caps: capsBase, res: base },
  ...VARIANTS.map((T) => ({ label: `帽子延续 T=${T}`, caps: capsVariant(T), res: poolRun({ ...pV52, maxPosByDay: capsVariant(T) }) })),
];

const pad = (s, w) => String(s).padEnd(w).slice(0, w);
const padL = (s, w) => String(s).padStart(w);
console.log(pad('变体', 24) + padL('total%', 9) + padL('vsA合计pp', 10) + padL('maxDd%', 9)
  + padL('sharpe', 9) + padL('entry残差pp*', 13) + padL('额外持有残差pp*', 16) + padL('OOS差pp†', 10));
for (const { label, caps, res } of rows) {
  const d = decompose(caps, res);
  const oosDiff = excessSum(res, oosStart, n) - excessSum(base, oosStart, n);
  console.log(pad(label, 24)
    + padL((res.perf.total * 100).toFixed(3), 9)
    + padL(((res.perf.total - A.perf.total) * 100).toFixed(3), 10)
    + padL((res.perf.maxDd * 100).toFixed(3), 9)
    + padL(res.perf.sharpe.toFixed(4), 9)
    + padL((d.entry * 100).toFixed(3), 13)
    + padL((d.hold * 100).toFixed(3), 16)
    + padL((oosDiff * 100).toFixed(3), 10));
}
console.log('');
console.log('  * entry/额外持有残差 = 各变体自有绑定日划分的残差项：非加性、行间不可比、'
  + '不构成证据（控制组≈0 系恒等关系）。');
console.log('  † OOS差pp 仅当 OOS 段内确有 shift 事件才可读；否则是路径状态残留，不作判据。');
console.log('');
console.log(`A 执行轨(基准): total ${(A.perf.total * 100).toFixed(3)}%  maxDd ${(A.perf.maxDd * 100).toFixed(3)}%  sharpe ${A.perf.sharpe.toFixed(4)}`);
console.log('');
console.log('[exit-exp] 判读指引：① 控制组克隆保真已强制（不合规即拒出结论）；'
  + '② 结论判据 = IS 全样本 total/maxDd/sharpe 三指标方向一致性 + 「缩短方向物理不存在」'
  + '（绑定窗已最短、现状持有期为 maxPosChg 回补的涌现结果）；'
  + '③ OOS差pp 在 OOS 段无 shift 事件时不可作判据；entry/额外持有残差两列任何情况下不作判据。');
