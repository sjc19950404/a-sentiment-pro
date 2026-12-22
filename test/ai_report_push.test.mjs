// ═══ S2：AI 报告推送与调度闸门（src/ai_report_push.js）══════════════════
//
// 覆盖：① 指纹稳定性与敏感性（generated_at 剔除 / payload 变化感知）；
//   ② 防风暴：30 天同内容去重、TTL 过期放行、urgent（event:*）免防风暴直达；
//   ③ 状态文件 IO（坏档不炸、roundtrip、TTL/上限修剪）；
//   ④ 四类企微文本渲染（null → —，不冒充 0；超长截断；urgent 标记）；
//   ⑤ pushReports：无 webhook 静默跳过 / fetch 失败不 throw 且不记指纹（下拍
//      自愈重试）/ 成功记指纹并去重二次推送；
//   ⑥ 三调度闸门：盘前（交易日）、盘中（相位 live）、周报（本周最后交易日，
//      节前半周也能正确判定，不写死周五）；
//   ⑦ isoWeekStart（周报周一起点推导）+ 候选池 intraday_chg（不在强势榜 = null ≠ 0）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PUSH_CONSTS, fingerprintOf, shouldPush, pruneState, recordPushed,
  loadPushState, savePushState, renderPushText, pushReports,
  gatePreMarket, gateIntraday, gateWeekly, buildSignalSyncReports,
  buildEtfHedgeLine,
} from '../src/ai_report_push.js';
import { isoWeekStart, buildCandidatePool } from '../src/ai_report.js';

// ── 夹具：最小信封（推送/渲染只消费这些字段）──────────────────────────
const mkReport = (over = {}) => ({
  schema_version: '1.0',
  report_type: 'post_market',
  trigger: 'schedule',
  urgent: false,
  date: '2026-09-30',
  generated_at: '2026-09-30T13:05:00.000Z',
  generated_by: 'ci',
  status: 'degraded',
  payload: {
    date: '2026-09-30',
    pnl_daily: 0.0002,
    pnl_cumulative: -0.015,
    close_drawdown: 0.1379,
    market_context: { up_down: '2600/2400/400', zt_dt: '52/3', pain: '晋级失败 40%' },
    backtest_deviation: { live_cum: -0.015, backtest_v52: -0.015, delta: 0, note: '执行轨 vs 回测 v52 锚点' },
    simulation_stock: {
      sentiment_cycle: { phase: 'fermentation', phase_label: '发酵期', regime_raw: 'recover', highest_chain: 6, broken_limit_ratio: 0.1875 },
      position_suggestion: 'neutral',
      candidate_pool: [{ code: '600825', name: '新华传媒', intraday_chg: null }],
    },
  },
  missing_notes: [{ field: 'grid_triggers', reason: '系统无网格交易引擎', ref: 'src/grid_parallel.js' }],
  ...over,
});

// ── 1. 指纹 ───────────────────────────────────────────────────────────
test('fingerprintOf：generated_at/易变字段不进指纹，payload 变化必换指纹', () => {
  const r = mkReport();
  const same = mkReport({ generated_at: '2026-09-30T18:35:00.000Z', generated_by: 'browser', data_health: { sources: { dual_track: 'stale' } } });
  assert.equal(fingerprintOf(r), fingerprintOf(same), '易变字段剔除 → 重跑同内容同指纹');
  const changed = mkReport({ payload: { ...r.payload, pnl_daily: 0.031 } });
  assert.notEqual(fingerprintOf(r), fingerprintOf(changed), '内容真变了 → 新指纹（宁可重推真变化）');
  const urgent = mkReport({ trigger: 'event:circuit_breaker', urgent: true });
  assert.notEqual(fingerprintOf(r), fingerprintOf(urgent), 'trigger 进指纹（事件版是另一份报告）');
});

// ── 1.5 20日均线降级红警（2026-10-08 推送前校验 ①；2026-10-10 全中文改名）──
// 主验证链：renderPushText 消费 report.payload.ma20_degraded——降级版（s_amt
// 中性 50）推送必现红警行；正常版（s_amt=44）不显示不添乱（老档无此键 → falsy 兼容）。
test('20日均线降级红警：ma20_degraded=true 推送含红警行，false 不含', () => {
  const base = mkReport();
  const degraded = renderPushText(mkReport({ payload: { ...base.payload, ma20_degraded: true } }));
  assert.match(degraded, /20日均线降级版/, '降级版红警行一定在');
  assert.match(degraded, /中性 50/, '量能因子中性 50 文案在场');
  const normal = renderPushText(base);
  assert.doesNotMatch(normal, /20日均线|MA20/, '正常推送不出现 20日均线警示字样');
});

// ── 2. 防风暴判定 ─────────────────────────────────────────────────────
test('shouldPush：新内容放行 / 30 天内同内容拦截 / TTL 过期放行 / urgent 直达', () => {
  const r = mkReport();
  const fp = fingerprintOf(r);
  const hourAgo = '2026-10-06T12:00:00.000Z';
  assert.equal(shouldPush(r, { pushed: [] }, new Date('2026-10-06T13:00:00Z')).push, true, '空状态 → 新内容');
  const state = { pushed: [{ fingerprint: fp, type: 'post_market', date: r.date, pushed_at: hourAgo }] };
  assert.equal(shouldPush(r, state, new Date('2026-10-06T13:00:00Z')).push, false, '1 小时前推过同内容 → 拦');
  const stale = { pushed: [{ fingerprint: fp, type: 'post_market', date: r.date, pushed_at: '2026-09-01T00:00:00Z' }] };
  assert.equal(shouldPush(r, stale, new Date('2026-10-06T13:00:00Z')).push, true, '31 天前推过 → TTL 已过放行');
  const urgent = mkReport({ trigger: 'event:circuit_breaker', urgent: true });
  assert.equal(shouldPush(urgent, state, new Date('2026-10-06T13:00:00Z')).push, true, 'urgent 免防风暴直达（决议 3）');
});

// ── 3. 状态修剪与记录 ─────────────────────────────────────────────────
test('pruneState/recordPushed：TTL 清理 + 上限截断（保最新）+ 追加幂等可链', () => {
  const now = new Date('2026-10-06T13:00:00Z');
  const arr = Array.from({ length: PUSH_CONSTS.STATE_CAP + 5 }, (_, i) => ({
    fingerprint: `fp${i}`, pushed_at: new Date(now.getTime() - i * 3600_000).toISOString(),
  }));
  const pruned = pruneState({ pushed: arr }, now);
  assert.equal(pruned.pushed.length, PUSH_CONSTS.STATE_CAP, '上限截断');
  assert.equal(pruned.pushed[0].fingerprint, 'fp0', '保最新在前');
  const aged = pruneState({ pushed: [{ fingerprint: 'x', pushed_at: '2026-09-01T00:00:00Z' }] }, now);
  assert.equal(aged.pushed.length, 0, '超龄清理');
  const rec = recordPushed({ pushed: [] }, { fingerprint: 'ab', type: 'intraday', date: '2026-10-06' }, now);
  assert.equal(rec.pushed.length, 1);
  assert.equal(rec.pushed[0].pushed_at, now.toISOString());
});

// ── 4. 状态文件 IO ────────────────────────────────────────────────────
test('loadPushState/savePushState：roundtrip / 缺档空态 / 坏 JSON 空态不炸', () => {
  const dir = mkdtempSync(join(tmpdir(), 'airpt-state-'));
  try {
    const f = join(dir, 'push_state.json');
    assert.deepEqual(loadPushState(f), { schema_version: '1.0', pushed: [] }, '缺档 → 空态');
    writeFileSync(f, '{bad json', 'utf8');
    assert.deepEqual(loadPushState(f), { schema_version: '1.0', pushed: [] }, '坏 JSON → 空态不 throw');
    const state = recordPushed(loadPushState(f), { fingerprint: 'fp1', type: 'post_market', date: '2026-09-30' }, new Date('2026-10-06T13:00:00Z'));
    // 必须注入同一固定时钟：savePushState 内部要按 now 做 TTL 剪枝，
    // 否则用真实时钟跑、固定时钟造数，跨过 30 天 TTL 后本条会被剪掉（2026-11-05 实证翻红）。
    savePushState(f, state, new Date('2026-10-06T13:00:00Z'));
    assert.equal(loadPushState(f).pushed[0].fingerprint, 'fp1', 'save → load roundtrip');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 5. 文本渲染（四类）────────────────────────────────────────────────
test('renderPushText：四类各成版式；null → — 不冒充 0；工程告警不进决策正文', () => {
  const post = renderPushText(mkReport());
  assert.match(post, /【AI 报告 · 盘后】2026-09-30/);
  assert.match(post, /当日盈亏 \+0\.02%/);
  assert.match(post, /收盘回撤 \+13\.79%/);
  assert.match(post, /情绪周期: 发酵期 · 建议仓位: 中性/, '英文枚举在渲染层翻中文（2026-10-10 全中文指令）');
  assert.ok(!post.includes('recover') && !post.includes('neutral'), 'phase/position 英文键不进文案');
  assert.doesNotMatch(post, /缺失披露|数据状态/, '工程健康告警不进决策正文（2026-10-09 指令：归工程通道）');
  assert.match(post, /完整版见页面 · 不构成投资建议/, '免责声明尾行保留');
  assert.match(post, /候选池 1 只（按连板数排序，前 1 名）：/, '候选池清单展开（盘后版·全中文「前 N 名」）');
  assert.match(post, / 1\. 600825 新华传媒 · 得分 — · 入选理由 — · 估值 —/, 'null 字段按 — 占位（不造数纪律）');

  const pre = renderPushText(mkReport({
    report_type: 'pre_market',
    payload: { date: '2026-09-30', pnl_daily: null, pnl_cumulative: null, prev_nav: null, overseas: [{ key: 'a50', chgPct: 0.0009 }], overnight_exposure: { posGap: null }, simulation_stock: null,
      watchlist: { basis: 'pain.advance.detail 昨收口径连板梯队（不含操作建议）', ladder: [
        { code: '600825', name: '新华传媒', lb: 6, kept: true, chg: 9.99, appearances: 8 },
        { code: '603949', name: '雪龙集团', lb: 4, kept: false, chg: -9.98, appearances: null },
      ], overnight_sectors: null, max_lb: 6, broken_limit_ratio: 0.1875 } },
    missing_notes: [],
  }));
  assert.match(pre, /【AI 盘前 · 今日观察清单】2026-09-30/, '任务一标题（不叫候选池）');
  assert.match(pre, /今日观察清单（昨收口径 · 2 只，不含操作建议）：/);
  assert.match(pre, / 1\. 600825 新华传媒 · 6 连板 · 晋级成功 · 当日 \+9\.99% · 上榜 8 次/);
  assert.match(pre, / 2\. 603949 雪龙集团 · 4 连板 · 晋级失败 · 当日 -9\.98%/, 'appearances null → 无上榜段（—不硬塞）');
  assert.match(pre, /最高连板 6 · 炸板率 \+18\.75%/, 'sim 缺席回退 watchlist 数据源');
  assert.match(pre, /前日盈亏 — · 累计 —/, 'null → —，不冒充 0');
  assert.match(pre, /富时A50期货夜盘 \+0\.09%/, 'A50 → 富时A50期货夜盘（夜盘收盘口径）');
  assert.doesNotMatch(pre, /建议仓位|情绪周期/, '观察清单不含操作建议（任务一语义）');
  assert.doesNotMatch(pre, /候选池/, '标题/正文不出现候选池字样（输出物理隔离）');
  assert.ok(pre.includes('数据截至 2026-09-30 收盘\n'), '盘前恒标数据截至（前一交易日收盘口径=payload.date，与头部生成日解耦）');
  assert.ok(!pre.includes('假期无更新'), '常规隔夜（gap≤3 自然日）不加假期附注');
  const preHoliday = renderPushText(mkReport({
    report_type: 'pre_market', date: '2026-09-30', generated_at: '2026-10-08T01:05:00.000Z',
    payload: { date: '2026-09-30', pnl_daily: null, pnl_cumulative: null, prev_nav: null, overseas: [], overnight_exposure: { posGap: null }, simulation_stock: null },
    missing_notes: [],
  }));
  assert.ok(preHoliday.includes('数据截至 2026-09-30 收盘（距生成 8 天，假期无更新）'), '节后首日（gap>3）附假期无更新——10-08 盘前实况');

  // S3-5 外围收盘聚合行：有值渲染（cnh null → —）、老档/全缺整行省略、上限内
  const preFull = renderPushText(mkReport({
    report_type: 'pre_market',
    payload: { date: '2026-09-30', pnl_daily: null, pnl_cumulative: null, prev_nav: null, overseas: [{ key: 'a50', chgPct: 0.001853 }],
      overnight_exposure: { posGap: 4, us_close: { dji: 0.004942, spx: 0.005786, ixic: 0.004458 }, cn_overnight: { hxc: 0.003142, fxi: -0.002363 }, cnh_chgPct: null },
      simulation_stock: null },
    missing_notes: [],
  }));
  assert.match(preFull, /外围收盘: 道 \+0\.49% · 标普 \+0\.58% · 纳指 \+0\.45% · 金龙 \+0\.31% · 中国大盘ETF -0\.24% · 离岸人民币 —/, '聚合一行 + null → —（FXI → 中国大盘ETF）');
  assert.ok(preFull.length <= PUSH_CONSTS.MSG_CAP, '企微 text 上限内（2000 留余量）');
  assert.ok(!pre.includes('外围收盘'), '无新字段段（fixture 夹具）→ 整行省略，不留一排 — 噪音行');

  // ★ 2026-10-13 拍板守卫：美股未收盘态绝不显示陈旧/空值冒充收盘；A50 夜盘未收绝不以瞬时价冒充
  const preUsClosed = renderPushText(mkReport({
    report_type: 'pre_market',
    payload: { date: '2026-09-30', pnl_daily: null, pnl_cumulative: null, prev_nav: null, overseas: [],
      overnight_exposure: { usReady: false, usReason: '美东 09:10，尚未开盘',
        us_close: { dji: null, spx: null, ixic: null }, cn_overnight: { hxc: null, fxi: null }, cnh_chgPct: null },
      simulation_stock: null },
    missing_notes: [],
  }));
  assert.match(preUsClosed, /外围收盘: 美股未收盘·不取盘中（美东 09:10，尚未开盘）/, '美股未收盘态→不取盘中/陈旧值');

  const preA50Night = renderPushText(mkReport({
    report_type: 'pre_market',
    payload: { date: '2026-09-30', pnl_daily: null, pnl_cumulative: null, prev_nav: null,
      overseas: [{ key: 'a50', chgPct: null, nightOpen: true }],
      overnight_exposure: { usReady: true, us_close: { dji: 0.0049, spx: 0.0058, ixic: 0.0045 },
        cn_overnight: { hxc: 0.0031, fxi: -0.0024 }, cnh_chgPct: null },
      simulation_stock: null },
    missing_notes: [],
  }));
  assert.match(preA50Night, /隔夜: 富时A50期货夜盘 夜盘未收/, 'A50 夜盘未收→绝不以瞬时价冒充收盘');
  assert.ok(!preA50Night.includes('富时A50期货夜盘 +'), 'A50 夜盘未收时不出现涨跌幅');

  const intra = renderPushText(mkReport({
    report_type: 'intraday', trigger: 'event:circuit_breaker', urgent: true,
    payload: { date: '2026-09-30', drawdown_vs_threshold: { dd_now: 0.088, distance_pp: 0.2, basis: '归档轨 trackA.maxDd' }, pnl_daily: 0.0002, pnl_cumulative: -0.015, overseas: [],
      simulation_stock: { ...mkReport().payload.simulation_stock, candidate_pool: [
        { code: '600825', name: '新华传媒', score: 0.87, themes: ['半导体投资', '国产替代'], selection_reason: '量比 3.2', intraday_chg: 5.2, fundamentals: { pe: 22, pb: null }, fund_flow_note: '主力净流入 +5210 万（东财 push2 盘中实时）', data_completeness: { level: 'full', missing: [] } },
        { code: '000002', name: '样本B', score: 0.5, themes: null, selection_reason: '量比 2.5', intraday_chg: 4.0, fundamentals: { pe: null, pb: null }, data_completeness: { level: 'partial', missing: ['估值'] } }] } },
    missing_notes: [],
  }));
  assert.match(intra, /【AI 盘中 · 候选池】2026-09-30 · 熔断警报/, 'urgent 触发源进标题（event:circuit_breaker → 熔断警报，全中文）');
  assert.match(intra, /运行回撤 \+8\.80% · 距回撤档位 0\.2 个百分点/);
  assert.match(intra, /趋势池 2 只（按综合得分排序，前 2 名 · 涨幅3-7% · 量比>2 · 未涨停未一字 · 主力净流入为正（已滤昨日涨停））：/, '趋势池标签+四条件进标题（2026-10-10 双池拆分；标题=该池实际筛选口径）');
  assert.match(intra, / 1\. 600825 新华传媒 · 得分 0\.87 · 题材：半导体投资\/国产替代 · 量比 3\.2 · 市盈率 22 · 盘中 \+5\.2% · ✅/, '齐全股行尾 ✅（题材/估值/资金三要素清点通过；PE → 市盈率）');
  assert.match(intra, / 2\. 000002 样本B · 得分 0\.5 · 量比 2\.5 · — · 盘中 \+4% · ⚠️ 缺估值/, '缺估值股行尾 ⚠️ 直标缺失项（部分数据不冒充完整画像）');

  // 0 只显式报（2026-10-09 用户指令）：候选池空 → 推送正文直接报「今日无符合条件标的」，
  //   绝不静默省略、绝不凑数塞垃圾。
  const intraEmpty = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { date: '2026-09-30', drawdown_vs_threshold: { dd_now: 0.088, distance_pp: 0.2, basis: '归档轨 trackA.maxDd' }, pnl_daily: 0.0002, pnl_cumulative: -0.015, overseas: [],
      simulation_stock: { ...mkReport().payload.simulation_stock, candidate_pool: [] } },
    missing_notes: [],
  }));
  assert.match(intraEmpty, /趋势池 0 只 · 今日无符合条件标的（宁缺毋假）/, '空池显式话术，不静默省略候选池段');

  // 2026-10-29 兜底源显式披露：快照经 snapshot_intraday 兜底（宇宙/行情由上次成功快照补全）时，
  //   推送必须一眼可见「盘面数据：兜底自 HH:MM 快照」，避免把兜底数据当成实时。
  const baseIntra = {
    report_type: 'intraday',
    payload: { date: '2026-09-30', drawdown_vs_threshold: { dd_now: 0.088, distance_pp: 0.2, basis: '归档轨' }, pnl_daily: 0.0002, pnl_cumulative: -0.015, overseas: [],
      market_context: { up_down: '2600/2400/400', zt_dt: '52/3', pain: '晋级失败 40%' },
      simulation_stock: { ...mkReport().payload.simulation_stock, candidate_pool: [] } },
    missing_notes: [],
  };
  const noFb = renderPushText(mkReport(baseIntra));
  assert.ok(!noFb.includes('兜底自'), '默认（无兜底）不出现兜底披露行');
  const fb = renderPushText(mkReport({ ...baseIntra,
    payload: { ...baseIntra.payload, market_context: { ...baseIntra.payload.market_context, fallbackUsed: ['hot', 'screener'], fallbackFromAt: '2026-09-30T04:35:00.000Z' } } }));
  assert.match(fb, /盘面数据：兜底自 2026-09-30 12:35 快照（hot\/screener 由上次成功快照补全，宁缺毋假不冒充实时）/,
    '兜底源启用时显式披露兜底时间与来源字段');

  const week = renderPushText(mkReport({
    report_type: 'weekly',
    payload: { date: '2026-09-30', week_return: -0.011, max_drawdown_week: 0.02, profit_trade_ratio: 0.4, win_rate: null, trend_switch_hits: 2, trend_switch_effect: { shadow_note: 'trackC 影子线累计 -0.9 vs 执行轨 -1.5' }, shift_ledger: { line: '翻档台账 1 笔 · 5 日窗独立样本上界 n_eff 0/10 · 样本不足，不出归属结论' } },
    missing_notes: [],
  }));
  assert.match(week, /【AI 报告 · 周报】截至 2026-09-30/);
  // 2026-11-29：回撤是幅度口径，渲染不带正号（pct 的「非负加 +」会把回撤读成收益）
  assert.match(week, /周收益 -1\.10% · 周最大回撤 2\.00% · 盈利日占比 \+40\.00%/);
  assert.match(week, /胜率 —（剧本口径，绑定缺席则无值）/, '胜率 null 口径如实披露（全中文）');
  assert.match(week, /趋势切换 2 次/);
  assert.match(week, /翻档台账 1 笔 · 5 日窗独立样本上界 n_eff 0\/10 · 样本不足，不出归属结论/, '翻档台账状态行：报 n_eff 不报事件数，带样本不足免责');

  // 超长截断：候选池塞爆（30 只 + 超长理由）→ Top 10 截取 + 不超企微上限
  const fatPool = Array.from({ length: 30 }, (_, i) => ({
    code: `6009${String(i).padStart(2, '0')}`, name: `压测票${i}`,
    selection_reason: `${i + 1} 连板（当日 9.99%，晋级成功，${'理由'.repeat(20)}）`,
  }));
  const base = mkReport();
  const fat = mkReport({ payload: { ...base.payload, simulation_stock: { ...base.payload.simulation_stock, candidate_pool: fatPool } } });
  const fatText = renderPushText(fat);
  assert.ok(fatText.length <= PUSH_CONSTS.MSG_CAP, '超长截断至上限内');
  assert.ok(Buffer.byteLength(fatText, 'utf8') <= 2000, '字节闸：企微 text 实测 2048 字节上限，2000 留余量（CJK 展开后字符闸挡不住）');
  assert.match(fatText, /超长截断/, '字节闸触发时如实标注');
  assert.doesNotMatch(fatText, /11\. /, '正文只展示 Top 10（指令口径）');
});

// ── 5.5 候选池清单（2026-10-09 指令：纯数字摘要 → 逐股清单）──────────
test('renderPushText：候选池清单——字段全有时完整展示（得分/题材/PE），缺失按 — 占位不造数', () => {
  const base = mkReport();
  const pool = [
    { code: '600519', name: '贵州茅台', score: 0.87, themes: ['消费龙头'], selection_reason: '3 连板（当日 10.00%，晋级成功）', fundamentals: { pe: 22, pb: null } },
    { code: '000001', name: '平安银行', score: 0.82, themes: null, selection_reason: '2 连板（当日 5.00%，晋级成功）', fundamentals: { pe: null, pb: 0.6 } },
    { code: '300750', name: null, selection_reason: null, fundamentals: null },
  ];
  const out = renderPushText(mkReport({ payload: { ...base.payload, simulation_stock: { ...base.payload.simulation_stock, candidate_pool: pool } } }));
  assert.match(out, /候选池 3 只（按连板数排序，前 3 名）：/);
  assert.match(out, / 1\. 600519 贵州茅台 · 得分 0\.87 · 题材：消费龙头 · 入选：3 连板（当日 10\.00%，晋级成功） · 估值 市盈率 22/, '字段齐全：得分/题材/入选理由/市盈率');
  assert.match(out, / 2\. 000001 平安银行 · 得分 0\.82 · 入选：2 连板（当日 5\.00%，晋级成功） · 估值 市净率 0\.6/, '市盈率缺 → 市净率回退；themes null → 走入选理由');
  assert.match(out, / 3\. 300750 — · 得分 — · 入选理由 — · 估值 —/, '名称/理由/估值全缺 → —，不造数');
});

// ── 6. pushReports（fetch 注入零网络）─────────────────────────────────
test('pushReports：无 webhook 跳过 / 成功记指纹 / 二次去重 / 失败不记指纹自愈 / 不 throw', async () => {
  const r = mkReport();
  const dir = mkdtempSync(join(tmpdir(), 'airpt-push-'));
  const stateFile = join(dir, 'push_state.json');
  try {
    // 无 webhook → 静默跳过
    const none = await pushReports([r], { env: {}, stateFile });
    assert.equal(none.pushed, 0);
    assert.equal(none.skipped, 1);
    assert.match(none.results[0].reason, /未配置 OPS_WEBHOOK/);

    const calls = [];
    const fetchOk = { ok: true };
    // suppressAiBrief：本组测的是「去重/指纹/自愈」基础设施，隔离 AI 副报文展开（其另有专测）
    const ok1 = await pushReports([r], { env: { OPS_WEBHOOK: 'https://example.test/hook' }, fetchImpl: async (u, init) => { calls.push({ u, init }); return fetchOk; }, suppressAiBrief: true, reversalsOverride: [], stateFile, now: new Date('2026-10-06T13:00:00Z') });
    assert.equal(ok1.pushed, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].u, 'https://example.test/hook');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.msgtype, 'text');
    assert.match(body.text.content, /【AI 报告 · 盘后】/, '企微 text 消息体');
    assert.equal(loadPushState(stateFile).pushed.length, 1, '成功记指纹');

    // 同内容二次推送 → 指纹去重
    const ok2 = await pushReports([r], { env: { OPS_WEBHOOK: 'https://example.test/hook' }, fetchImpl: async () => fetchOk, suppressAiBrief: true, reversalsOverride: [], stateFile, now: new Date('2026-10-06T13:30:00Z') });
    assert.equal(ok2.pushed, 0);
    assert.match(ok2.results[0].reason, /duplicate_fingerprint/);

    // 失败（网络断 / HTTP 500）→ 不 throw、不记指纹 → 下拍重试自愈
    for (const bad of [async () => { throw new Error('网络断'); }, async () => ({ ok: false, status: 500 })]) {
      const fdir = mkdtempSync(join(tmpdir(), 'airpt-retry-'));
      try {
        const fail = await pushReports([r], { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: bad, stateFile: join(fdir, 's.json'), now: new Date('2026-10-06T14:00:00Z') });
        assert.equal(fail.pushed, 0);
        assert.match(fail.results[0].reason, /重试/);
        assert.equal(loadPushState(join(fdir, 's.json')).pushed.length, 0, '失败不记指纹');
      } finally { rmSync(fdir, { recursive: true, force: true }); }
    }
    // urgent 免防风暴：同内容已推过也直达
    const urgent = mkReport({ trigger: 'event:trend_switch', urgent: true });
    const okU = await pushReports([urgent], { env: { OPS_WEBHOOK: 'https://example.test/hook' }, fetchImpl: async () => fetchOk, suppressAiBrief: true, reversalsOverride: [], stateFile, now: new Date('2026-10-06T13:30:00Z') });
    assert.equal(okU.pushed, 1, 'urgent 同内容也直达（trigger 进指纹故本就为新；双保险）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 6b. 企微 errcode 解析：HTTP OK 但 errcode≠0（93xxx 静默丢包）→ 不记指纹、重试自愈 ──
test('pushReports：企微 HTTP 200 + errcode≠0 静默丢包 → 不记指纹、不抛、reason 暴露 errcode', async () => {
  const r = mkReport();
  const dir = mkdtempSync(join(tmpdir(), 'airpt-errcode-'));
  const stateFile = join(dir, 's.json');
  try {
    // 模拟企微：HTTP 200 + errcode=93000（机器人被拉起/群解散——企微的"假成功"陷阱）
    const failWechat = async () => ({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ errcode: 93000, errmsg: '机器人被移除，请先补群' }),
    });
    const fail = await pushReports([r], { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: failWechat, suppressAiBrief: true, reversalsOverride: [], stateFile, now: new Date('2026-10-08T13:30:00Z') });
    assert.equal(fail.pushed, 0, 'errcode≠0 → 不算成功');
    assert.match(fail.results[0].reason, /errcode=93000/, 'reason 暴露 errcode，便于排查（这是漏洞修复的核心证据）');
    assert.match(fail.results[0].reason, /未记指纹/, '同 HTTP 失败：失败不记指纹');
    assert.equal(loadPushState(stateFile).pushed.length, 0, '状态文件干净（不记指纹 → 下拍重试自愈）');

    // 模拟正常：HTTP 200 + errcode=0 → 成功 + 记指纹（与未升级前行为一致）
    const okWechat = async () => ({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ errcode: 0, errmsg: 'ok' }),
    });
    const ok = await pushReports([r], { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: okWechat, suppressAiBrief: true, reversalsOverride: [], stateFile, now: new Date('2026-10-08T13:30:00Z') });
    assert.equal(ok.pushed, 1, 'errcode=0 → 推送成功');
    assert.match(ok.results[0].reason, /new_content/);
    assert.equal(loadPushState(stateFile).pushed.length, 1, '记指纹');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 6c. OPS_WEBHOOK BOM/零宽污染（2026-10-10 线上真实踩坑）：清洗自愈 + 非法不静默 ──
test('pushReports：webhook 带 BOM 清洗自愈；清洗后非法 → 值非法跳过（非静默）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'airpt-bom-'));
  const stateFile = join(dir, 's.json');
  try {
    const r = mkReport();
    // 事故原样：两个 U+FEFF 前缀 + 尾部零宽 → 清洗后照常推送，fetch 收到干净 URL
    const calls = [];
    const ok = await pushReports([r], {
      env: { OPS_WEBHOOK: '\uFEFF\uFEFFhttps://example.test/hook\u200B' },
      fetchImpl: async (u) => { calls.push(u); return { ok: true }; },
      suppressAiBrief: true, reversalsOverride: [], stateFile, now: new Date('2026-10-08T13:30:00Z'),
    });
    assert.equal(ok.pushed, 1, 'BOM 剥除后推送成功（消费端自愈）');
    assert.equal(calls[0], 'https://example.test/hook', 'fetch 收到清洗后的 URL');
    assert.equal(loadPushState(stateFile).pushed.length, 1, '记指纹（干净推送）');

    // 清洗后仍非法（http:// 非 https）→ 全员标记「值非法」跳过，不 fetch 不记指纹
    const stateFile2 = join(dir, 's2.json');
    const bad = await pushReports([mkReport()], {
      env: { OPS_WEBHOOK: 'http://not-https.test/hook' },
      fetchImpl: async () => { throw new Error('不该 fetch'); },
      stateFile: stateFile2, now: new Date('2026-10-08T13:30:00Z'),
    });
    assert.equal(bad.pushed, 0);
    assert.match(bad.results[0].reason, /OPS_WEBHOOK 值非法/);
    assert.equal(loadPushState(stateFile2).pushed.length, 0, '不记指纹');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 6c. 缺 .json/.text 的旧 mock 仍能跑通（防御性解析不打破现有注入约定）────
test('pushReports：fetchImpl 返回 { ok, status } 无 body 方法时，行为与未升级前一致', async () => {
  const r = mkReport();
  const dir = mkdtempSync(join(tmpdir(), 'airpt-legacy-mock-'));
  try {
    // 失败路径（先做，避免被后置成功去重）：{ ok:false, status:502 } → 走原 HTTP reason
    const bad = await pushReports([r], { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: async () => ({ ok: false, status: 502 }), suppressAiBrief: true, reversalsOverride: [], stateFile: join(dir, 'bad.json'), now: new Date('2026-10-08T13:30:00Z') });
    assert.equal(bad.pushed, 0);
    assert.match(bad.results[0].reason, /HTTP 502/, '无 body 方法时仍报 HTTP reason');

    // 成功路径（独立 stateFile）：{ ok: true } 无 .json → 仍应算成功（errcode 未暴露 → 不算失败）
    const ok = await pushReports([r], { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: async () => ({ ok: true }), suppressAiBrief: true, reversalsOverride: [], stateFile: join(dir, 'ok.json'), now: new Date('2026-10-08T13:30:00Z') });
    assert.equal(ok.pushed, 1, '无 body 方法 + res.ok=true → 成功（与升级前兼容）');
    assert.equal(loadPushState(join(dir, 'ok.json')).pushed.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 7. 调度闸门 ───────────────────────────────────────────────────────
test('gatePreMarket/gateIntraday：交易日 + 相位三态（判据与 snapshot_intraday 同源）', () => {
  const THU_PRE = new Date('2026-10-08T01:05:00Z');  // 北京周四 09:05（pre）
  const THU_LIVE = new Date('2026-10-08T02:00:00Z'); // 北京周四 10:00（live）
  const THU_POST = new Date('2026-10-08T07:30:00Z'); // 北京周四 15:30（closed）
  const SAT = new Date('2026-10-10T01:05:00Z');      // 北京周六 09:05
  assert.equal(gatePreMarket(THU_PRE, []).ok, true, '交易日 09:05 → 出盘前报告');
  assert.equal(gatePreMarket(SAT, []).ok, false, '周六 → 跳过');
  assert.equal(gatePreMarket(THU_PRE, ['2026-10-08']).ok, false, '节假日列表命中 → 跳过');
  assert.equal(gateIntraday(THU_LIVE, []).ok, true, '盘中 10:00 → 出盘中报告');
  assert.equal(gateIntraday(THU_PRE, []).ok, false, '09:05 相位 pre → 跳过（盘中报告不抢盘前语义）');
  assert.equal(gateIntraday(THU_POST, []).ok, false, '15:30 相位 closed → 跳过');
});

test('gateWeekly：周五放行 / 周中拦截 / 节前最后交易日放行（不写死周五）', () => {
  assert.equal(gateWeekly('2026-10-09', []).ok, true, '普通周五 → 本周最后交易日');
  assert.equal(gateWeekly('2026-10-08', []).ok, false, '周四且周五开市 → 等周五');
  assert.equal(gateWeekly('2026-10-07', ['2026-10-08', '2026-10-09']).ok, true, '周四 + 周五休市 → 周四即最后交易日（节前半周）');
  assert.equal(gateWeekly('2026-10-09', ['2026-10-09']).ok, true, '周五本身休市不发生于本判据（tradeDate 来自真实数据，休市日无数据）');
  assert.equal(gateWeekly('国庆假期', []).ok, false, '非法日期 → 拦');
  assert.match(gateWeekly('2026-10-08', []).reason, /2026-10-09/, '拦截理由给出等待日');
});

// ── 8. isoWeekStart + 候选池盘中联查 ──────────────────────────────────
test('isoWeekStart：周三/周五/周一/非法 → 正确周一或 null', () => {
  assert.equal(isoWeekStart('2026-09-30'), '2026-09-28', '周三 → 本周一');
  assert.equal(isoWeekStart('2026-10-09'), '2026-10-05', '周五 → 本周一');
  assert.equal(isoWeekStart('2026-10-05'), '2026-10-05', '周一 → 自身');
  assert.equal(isoWeekStart('2026-10-04'), '2026-09-28', '周日 → 上周一（ISO 周归属）');
  assert.equal(isoWeekStart(null), null);
  assert.equal(isoWeekStart('bad'), null);
});

test('buildCandidatePool intraday_chg：在强势榜取真值 / 不在榜 null ≠ 0 / 未注入恒 null', () => {
  const signals = { pain: { advance: { failRate: 0.4, detail: [
    { code: '600825', lb: 6, chg: 9.99, kept: true },
    { code: '000678', lb: 3, chg: 9.98, kept: true },
  ] } } };
  const noHot = buildCandidatePool(signals, {});
  assert.equal(noHot[0].intraday_chg, null, '未注入（盘前/盘后语义）→ null');
  const hot = buildCandidatePool(signals, { intradayHot: { '600825': 5.2 } });
  assert.equal(hot[0].intraday_chg, 5.2, '强势榜在列 → 盘中真值');
  assert.equal(hot[1].intraday_chg, null, '不在强势榜 → null（缺席 ≠ 不涨，严格区分）');
  const badHot = buildCandidatePool(signals, { intradayHot: { '600825': 'NaN-ish' } });
  assert.equal(badHot[0].intraday_chg, null, '非数值守卫 → null');
});

// ── 8b. 双池推送（2026-10-10 用户指令）：标题与标的必须一致 ──────────────
//   连板池标题 = 连板池口径（绝不出现涨幅带/未涨停）；趋势池标题 = 四条件。
//   两池标的各归其块，头部计数与块内数量对得上——标题冒充口径 = 推送造假。
test('renderPushText 双池：连板池/趋势池分块渲染，各块标题=该池实际筛选口径', () => {
  const base = mkReport();
  const sim = {
    ...base.payload.simulation_stock,
    streak_pool: [
      { code: '600601', name: '三连板股', score: null, themes: ['电池'], selection_reason: '3 连板', intraday_chg: 10.02, fundamentals: { pe: 30, pb: 4 }, data_completeness: { level: 'full', missing: [] } },
    ],
    candidate_pool: [
      { code: '600603', name: '首板趋势股', score: 0.8, themes: ['出行'], selection_reason: '量比 3.2', intraday_chg: 5.0, fundamentals: { pe: 22, pb: 1.4 }, data_completeness: { level: 'full', missing: [] } },
    ],
  };
  const out = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: sim },
    missing_notes: [],
  }));
  // 头部计数：两池数量都进首行
  assert.match(out, /情绪周期:.* · 建议仓位: .* · 连板池 1 · 趋势池 1 只/, '双池计数进情绪周期行');
  // 连板池标题 = 自身口径（不含涨幅带/未涨停）——标题与标的一致的硬断言
  assert.match(out, /连板池 1 只（按梯队分排序，前 1 名 · 连板≥2 · 今日非一字 · 量比>2 · 主力净流入为正）：/, '连板池标题=连板池口径（只写筛选条件本身）');
  assert.match(out, / 1\. 600601 三连板股 · 梯队分 — · 题材：电池 · 3 连板/, '连板池标的行（streak_score 缺席 → 梯队分 —）');
  // 趋势池标题 = 四条件（原口径不变）
  assert.match(out, /趋势池 1 只（按综合得分排序，前 1 名 · 涨幅3-7% · 量比>2 · 未涨停未一字 · 主力净流入为正（已滤昨日涨停））：/, '趋势池标题=四条件');
  assert.match(out, / 1\. 600603 首板趋势股 · 得分 0\.8 · 题材：出行 · 量比 3\.2/, '趋势池标的行');
  // 一致性反证：连板池标题行绝不含趋势池的涨幅带/未涨停字样
  const streakTitle = (out.match(/连板池 1 只（[^：]*）：/) || [''])[0];
  assert.ok(!/涨幅3-7%|未涨停/.test(streakTitle), '连板池标题绝不冒充趋势池口径（标题与标的必须一致）');
  // 字节闸：双池各 Top 5 后正文含免责尾行不被截断
  assert.ok(out.includes('不构成投资建议'), '免责尾行在场（双池不挤爆字节闸）');
});

test('renderPushText 双池：连板池缺席（盘后 pain 口径/旧档无字段）→ 行为与拆分前完全一致', () => {
  const base = mkReport();
  const out = renderPushText(mkReport({
    report_type: 'post_market',
    payload: { ...base.payload, simulation_stock: { ...base.payload.simulation_stock, streak_pool: null, streak_pool_basis: null } },
    missing_notes: [],
  }));
  assert.ok(!out.includes('连板池'), 'streak_pool null → 不渲染连板池块（盘后行为不变）');
  assert.match(out, /候选池 \d+ 只（按连板数排序/, '盘后候选池标签/排序口径不变');
});

// ── 8c. 实时情绪 + 收盘倒计时降级（2026-10-10 用户指令）────────────────
test('renderPushText：live_emotion 在场 → 情绪行渲染盘中实时六状态，昨收五期标签不再冒充今日', () => {
  const base = mkReport();
  const out = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: { ...base.payload.simulation_stock,
      live_emotion: { date: '20261010', emotion: '主升', score: 72, metrics: null } } },
    missing_notes: [],
  }));
  assert.match(out, /情绪周期\(盘中实时\): 主升 · 强度 72 · 建议仓位:/, '实时六状态 + 强度分进情绪行');
  assert.ok(!/情绪周期: 发酵期\(recover\)/.test(out), '有实时值时昨收口径行退场（两行互斥，防误读）');
  // 缺席 → 回落昨收口径（不冒充、不静默省略）
  const fb = renderPushText(mkReport({ report_type: 'intraday', payload: { ...base.payload }, missing_notes: [] }));
  assert.match(fb, /情绪周期: 发酵期/, 'live_emotion 缺席 → 昨收五期标签照旧');
  assert.ok(!fb.includes('recover'), '昨收口径行也不再携带英文枚举（2026-10-10 全中文）');
});

test('renderPushText：trend_pool_mode=tomorrow_watch → 趋势池标签换「明日观察池」，口径行明示降级', () => {
  const base = mkReport();
  const sim = { ...base.payload.simulation_stock,
    trend_pool_mode: 'tomorrow_watch',
    candidate_pool: [
      { code: '600801', name: '尾盘趋势股', score: 0.7, themes: ['消费'], selection_reason: '量比 3.0', intraday_chg: 5.0, fundamentals: { pe: 20, pb: 1.2 }, data_completeness: { level: 'full', missing: [] } },
    ] };
  const out = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: sim },
    missing_notes: [],
  }));
  assert.match(out, /明日观察池 1 只（按综合得分排序，前 1 名 · 原四条件筛选·距收盘不足30分钟自动降级（明日观察，不作当日买入依据））：/, '降级标签+口径（标题=语义）');
  assert.match(out, / 1\. 600801 尾盘趋势股 · 得分 0\.7/, '标的行照常渲染（观察语义换标签，不换标的）');
  assert.ok(!out.includes('趋势池 1 只'), '降级后不再出现「趋势池」标签（一词一义，不混用）');
});

// ── 8d. 推送前校验台账行 + 指纹审计字段（2026-10-10 用户指令）────────────
test('renderPushText：push_verification（applied·有剔除/降级）→ 台账行；零变动/旧档 → 行缺席', () => {
  const base = mkReport();
  const sim = { ...base.payload.simulation_stock,
    candidate_pool: [
      { code: '600801', name: '尾盘趋势股', score: 0.7, themes: ['消费'], selection_reason: '量比 3.0', intraday_chg: 5.0, fundamentals: { pe: 20, pb: 1.2 }, data_completeness: { level: 'full', missing: [] } },
    ] };
  const out = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: sim },
    push_verification: {
      applied: true, snapshotAtBJ: '2026-10-12 14:53', checkedAtBJ: '14:54',
      minutes_to_close: 6, mode_degraded: true, trend_pool_mode: 'tomorrow_watch',
      trend: { checked: 2, removed: [{ code: '600802', name: '已涨停股', reason: '已涨停（最新快照现 10%）', kind: 'structural' }] },
      streak: { checked: 0, removed: [] },
    },
    missing_notes: [],
  }));
  assert.match(out, /推送前校验（快照 2026-10-12 14:53）：⛔ 结构违背剔除 1 只（600802 已涨停（最新快照现 10%））；趋势池→明日观察池（距收盘 6 分钟）/, '台账行：结构剔除明细 + 降级');
  // 零变动（applied 但无剔除无降级）→ 不刷屏
  const quiet = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: sim },
    push_verification: { applied: true, trend: { checked: 1, removed: [] }, streak: { checked: 0, removed: [] }, mode_degraded: false },
    missing_notes: [],
  }));
  assert.ok(!quiet.includes('推送前校验'), '零变动不渲染台账行');
  // 旧档（无 push_verification）/skipped（applied=false）→ 行缺席（不冒充校验过）
  const old = renderPushText(mkReport({ report_type: 'intraday', payload: { ...base.payload, simulation_stock: sim }, missing_notes: [] }));
  assert.ok(!old.includes('推送前校验'), '旧档无字段 → 台账行自然缺席');
  const skipped = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: sim },
    push_verification: { applied: false, note: '复核快照缺席/非当日' },
    missing_notes: [],
  }));
  assert.ok(!skipped.includes('推送前校验'), 'skipped 不渲染台账行（不冒充校验过）');
});

test('renderPushText 置信度标签（2026-10-10 用户指令）：与 push_verification 三态同源', () => {
  const base = mkReport();
  const sim = { ...base.payload.simulation_stock,
    candidate_pool: [
      { code: '600801', name: '趋势股', score: 0.7, themes: ['消费'], selection_reason: '量比 3.0', intraday_chg: 5.0, fundamentals: { pe: 20, pb: 1.2 }, data_completeness: { level: 'full', missing: [] } },
    ] };
  // applied=true（同拍逐只核验通过）→ 头部行带「置信度 高」
  const high = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: sim },
    push_verification: { applied: true, snapshotAtBJ: '2026-10-12 09:35', trend: { checked: 1, removed: [] }, streak: { checked: 0, removed: [] }, mode_degraded: false },
    missing_notes: [],
  }));
  assert.ok(high.includes('置信度 高（逐只核验通过）'), 'applied → 高（逐只核验通过）');
  // applied=false（跨拍仅审计/校验缺席）→ 低——如实显式，不冒充已核验
  const low = renderPushText(mkReport({
    report_type: 'intraday',
    payload: { ...base.payload, simulation_stock: sim },
    push_verification: { applied: false, note: '快照非报告构建拍 → 跨拍仅审计不剔除', trend: { checked: 1, removed: [] }, streak: { checked: 0, removed: [] } },
    missing_notes: [],
  }));
  assert.ok(low.includes('置信度 低（时点核验缺席，结构预筛已过）'), '未应用 → 低（不冒充）');
  // 无 push_verification（旧档）→ 不渲染置信度段（不冒充已校验）
  const old = renderPushText(mkReport({ report_type: 'intraday', payload: { ...base.payload, simulation_stock: sim }, missing_notes: [] }));
  assert.ok(!old.includes('置信度'), '旧档无台账 → 置信度标签缺席');
  // 盘后报告（simBlock 无 confidence 入参）→ 头部行零变化（行为不变）
  const post = renderPushText(mkReport({ payload: { ...base.payload, simulation_stock: { ...base.payload.simulation_stock, streak_pool: null } } }));
  assert.ok(!post.includes('置信度'), '盘后不带盘中置信度段');
});

test('pushReports：成功推送记指纹时携带 verified 审计摘要（每次推送写入指纹）', async () => {
  const base = mkReport();
  const r = mkReport({
    report_type: 'intraday',
    payload: { ...base.payload },
    push_verification: {
      applied: true, checkedAtBJ: '14:54', snapshotAtBJ: '2026-10-12 14:53',
      trend_pool_mode: 'tomorrow_watch', minutes_to_close: 6, mode_degraded: true,
      trend: { checked: 2, removed: [{ code: '600802', name: 'x', reason: '已涨停' }] },
      streak: { checked: 1, removed: [{ code: '600803', name: 'y', reason: '量比不足' }] },
    },
  });
  const dir = mkdtempSync(join(tmpdir(), 'airpt-verify-'));
  const stateFile = join(dir, 'push_state.json');
  // 注入确定性盘中急跌标的（chgPct<=-5）→ buildIntradayAlert 必展开「主报文+盘中异动副报文」2 条，
  //   使 verified 审计摘要（仅挂主报文）可被本测试稳定覆盖，不再依赖真实盘中报价侧车。
  const qPath = join(process.cwd(), 'data', 'intraday-quotes-latest.json');
  const qOrig = existsSync(qPath) ? readFileSync(qPath, 'utf8') : null;
  writeFileSync(qPath, JSON.stringify({ generatedAt: new Date().toISOString(), degraded: false, quotes: [
    { code: '600801', name: '测试急跌股', chgPct: -6.0 },
  ] }));
  try {
    const ok = await pushReports([r], {
      env: { OPS_WEBHOOK: 'https://example.test/hook' },
      fetchImpl: async () => ({ ok: true }),
      stateFile, now: new Date('2026-10-12T06:55:00Z'),
    });
    // intraday 会展开成「主报文 + 盘中异动副报文」2 条（副报文不受 suppressAiBrief 管）
    assert.equal(ok.pushed, 2, 'intraday：主报文 + 盘中异动副报文');
    // verified 审计摘要只挂主报文（副报文不冒充校验结论）→ 取带 verified 的那条
    const entry = loadPushState(stateFile).pushed.find((e) => e.verified);
    assert.ok(entry, '主报文条目在场且携带 verified');
    assert.ok(entry.fingerprint, '指纹在场');
    assert.deepEqual(entry.verified, {
      checked_at: '14:54', snapshot_at: '2026-10-12 14:53',
      removed: 2, degraded: true, skipped: false,
    }, '指纹条目携带校验审计摘要');
    // 旧档/非盘中报告无 push_verification → 条目无 verified 字段（不冒充）
    const r2 = mkReport();
    const dir2 = mkdtempSync(join(tmpdir(), 'airpt-verify2-'));
    try {
      await pushReports([r2], {
        env: { OPS_WEBHOOK: 'https://example.test/hook' },
        fetchImpl: async () => ({ ok: true }),
        stateFile: join(dir2, 's.json'), now: new Date('2026-10-12T06:55:00Z'),
      });
      const e2 = loadPushState(join(dir2, 's.json')).pushed[0];
      assert.equal(e2.verified, undefined, '无校验台账 → verified 缺席（undefined 不入 JSON）');
    } finally { rmSync(dir2, { recursive: true, force: true }); }
  } finally {
    if (qOrig != null) writeFileSync(qPath, qOrig); else rmSync(qPath, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 9. 实盘跟单指令（Signal Sync · 2026-10-24 用户需求）──────────────────
test('buildSignalSyncReports：买入/卖出/跌停逃生各自极简成条（<100 字、四行齐全）', () => {
  const reports = buildSignalSyncReports({
    date: '2026-10-24',
    buys: [{ code: '003021', name: '兆威机电', price: 91.75, pct: 0.1 }],
    sells: [
      { code: '003021', name: '兆威机电', reason: '隔日强制了结(连板)', urgent: false },
      { code: '002241', name: '歌尔股份', reason: '跌停逃生(排队成交)', urgent: true },
    ],
    stopLabel: '-5%',
  });
  assert.equal(reports.length, 3, '买入 + 两笔卖出 = 3 条独立指令');
  assert.ok(reports.every((r) => r.report_type === 'signal_sync' && r.date === '2026-10-24'), '每条都是 signal_sync、同日期');
  const buyTxt = reports[0].payload.text;
  assert.ok(buyTxt.length < 100, `买入指令 <100 字（实际 ${buyTxt.length}）`);
  assert.ok(buyTxt.includes('🚀【实盘跟单·买入】') && buyTxt.includes('标的：003021 兆威机电')
    && buyTxt.includes('买价：≈91.75（含滑点）') && buyTxt.includes('仓位：总资金10%') && buyTxt.includes('止损：-5%无条件'), '买入四要素齐全');
  const sellTxt = reports[1].payload.text;
  assert.ok(sellTxt.length < 100 && sellTxt.includes('🚨【实盘跟单·卖出】') && sellTxt.includes('原因：隔日强制了结(连板)')
    && sellTxt.includes('动作：明日开盘手动卖出（T+1 解冻）'), '普通卖出 = 明日手动卖');
  const escTxt = reports[2].payload.text;
  assert.ok(escTxt.includes('原因：跌停逃生(排队成交)') && escTxt.includes('动作：立刻市价卖出（今日已触发）'), '跌停逃生 = 立刻卖');
});

test('renderPushText signal_sync：直接透出 payload.text，不加采集时间/免责尾注', () => {
  const out = renderPushText({ report_type: 'signal_sync', date: '2026-10-24', payload: { text: '🚀【实盘跟单·买入】2026-10-24\n标的：003021 兆威机电' } });
  assert.equal(out, '🚀【实盘跟单·买入】2026-10-24\n标的：003021 兆威机电', '逐字透出');
  assert.ok(!out.includes('数据采集时间') && !out.includes('不构成投资建议'), '不带日报尾注（独立极简）');
  assert.equal(renderPushText({ report_type: 'signal_sync', date: 'x', payload: {} }), '【实盘跟单指令】（内容为空）', '空内容兜底');
});

test('pushReports signal_sync：成功推送 + 同日重跑去重防刷屏（跨日新内容照推）', async () => {
  const mk = (date, code) => buildSignalSyncReports({ date, buys: [{ code, name: 'X', price: 10, pct: 0.1 }], stopLabel: '-5%' });
  const dir = mkdtempSync(join(tmpdir(), 'airpt-signalsync-'));
  const stateFile = join(dir, 's.json');
  try {
    const ok = { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };
    const day1 = mk('2026-10-24', '003021');
    const r1 = await pushReports(day1, { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: async () => ok, stateFile, now: new Date('2026-10-24T06:00:00Z') });
    assert.equal(r1.pushed, 1, '首推成功');
    // 同日同内容重跑 → 指纹去重，不再推送
    const r2 = await pushReports(day1, { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: async () => ok, stateFile, now: new Date('2026-10-24T07:00:00Z') });
    assert.equal(r2.pushed, 0, '同日同内容重跑被去重');
    assert.match(r2.results[0].reason, /duplicate_fingerprint/, '去重 reason 可见');
    // 次日不同内容 → 新指纹照推
    const day2 = mk('2026-10-26', '003021');
    const r3 = await pushReports(day2, { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: async () => ok, stateFile, now: new Date('2026-10-26T06:00:00Z') });
    assert.equal(r3.pushed, 1, '跨日新信号照推');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 10. EOD 优先级引擎：时间错峰（delayMs）+ urgent 最高特权豁免 ─────────────
test('pushReports：delayMs 错峰（非 urgent 间隔 ≥delayMs；urgent 免延迟立即发）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'airpt-stagger-'));
  const mk = (t, urgent = false) => ({ report_type: 'signal_sync', date: '2026-10-24', trigger: 'schedule', urgent, status: 'ok', generated_at: new Date().toISOString(), payload: { text: t } });
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) });
  try {
    // 两条非 urgent → 第二次发送应晚于第一次约 ≥ delayMs（错峰生效）
    const t1 = [];
    const r1 = await pushReports([mk('A'), mk('B')], { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: async () => { t1.push(Date.now()); return ok(); }, stateFile: join(dir, 's1.json'), delayMs: 150, now: new Date() });
    assert.equal(r1.pushed, 2, '两条都推出');
    assert.ok(t1[1] - t1[0] >= 120, `非 urgent 应错峰 ≥~delayMs，实际 ${t1[1] - t1[0]}ms`);
    // 两条 urgent → 免错峰，间隔接近 0（最高特权，打断一切安静）
    const t2 = [];
    const r2 = await pushReports([mk('C', true), mk('D', true)], { env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl: async () => { t2.push(Date.now()); return ok(); }, stateFile: join(dir, 's2.json'), delayMs: 800, now: new Date() });
    assert.equal(r2.pushed, 2, 'urgent 免防风暴直达，两条都推出');
    assert.ok(t2[1] - t2[0] < 120, `urgent 免错峰，实际 ${t2[1] - t2[0]}ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── AI 副报文展开 + skipped 计数口径（2026-10-25 修复回归）──────────────────
// 背景：1 份 post_market 会展开成「主报文 + AI 盘后情报」2 条消息，而 skipped 原按
//   「输入报告数 − 已发消息数」计算（量纲不同）→ 1 进 2 出时算出 skipped = −1，
//   EOD 日志因此打出「推 2 / 跳 -1」。现改为按消息条数计，恒定非负。
test('pushReports：post_market 展开 AI 副报文；skipped 按消息条数计（1 进 2 出不得为 -1）', async () => {
  const r = mkReport();
  const env = { OPS_WEBHOOK: 'https://example.test/hook' };
  const fetchOk = async () => ({ ok: true });
  const now = new Date('2026-10-26T10:00:00Z');
  const mkDir = () => mkdtempSync(join(tmpdir(), 'airpt-expand-'));
  // C16（2026-11-09）：AI 副报文原隐式读真实 data/signals-latest.json——盘中 tick 把
  //   三侧车置空时本测试偶发失败（实测复现）。改 fixture 注入，与生产磁盘解耦。
  const AI_FIXTURE = {
    llm: { sentimentRaw: 0.72, degraded: false },
    sectorSentiment: { macro: { label: '题材轮动' }, blackTalk: '', degraded: false },
    dragonLogic: { pureSentiment: [{ name: '测试妖股', lb: 3, reason: '纯情绪博弈' }], degraded: false },
  };

  // 1) 不抑制副报文 → 主报文 + AI 盘后情报 = 2 条
  const d1 = mkDir();
  try {
    const sf = join(d1, 's.json');
    const full = await pushReports([r], { env, fetchImpl: fetchOk, stateFile: sf, now, signalsOverride: AI_FIXTURE, firstBoardOverride: null, reversalsOverride: [] });
    assert.equal(full.pushed, 2, '1 份 post_market → 2 条（主报文 + AI 副报文）');
    assert.ok(full.results.some((x) => x.type === 'post_market'), '主报文在场');
    assert.ok(full.results.some((x) => x.type === 'post_market_ai'), 'AI 副报文在场');
    // 回归核心：skipped 恒非负，绝不为 −1
    assert.equal(full.skipped, 0, 'skipped = 0（不得因 1 进 2 出算出 −1）');
    assert.ok(full.skipped >= 0, 'skipped 恒非负');
    assert.equal(loadPushState(sf).pushed.length, 2, '两条各记指纹');
  } finally { rmSync(d1, { recursive: true, force: true }); }

  // 2) suppressAiBrief → 仅主报文 1 条（周五/月末降噪路径，EOD 优先级矩阵在用）
  const d2 = mkDir();
  try {
    const sf = join(d2, 's.json');
    const sup = await pushReports([r], { env, fetchImpl: fetchOk, suppressAiBrief: true, reversalsOverride: [], stateFile: sf, now });
    assert.equal(sup.pushed, 1, 'suppressAiBrief → 仅主报文');
    assert.equal(sup.skipped, 0);
  } finally { rmSync(d2, { recursive: true, force: true }); }

  // 3) 全失败 → 两条都没发出，skipped = 2（仍非负），且不记指纹
  const d3 = mkDir();
  try {
    const sf = join(d3, 's.json');
    const bad = await pushReports([r], { env, fetchImpl: async () => ({ ok: false, status: 500 }), stateFile: sf, now, signalsOverride: AI_FIXTURE, firstBoardOverride: null, reversalsOverride: [] });
    assert.equal(bad.pushed, 0, '两条都未发出');
    assert.equal(bad.skipped, 2, 'skipped = 2（两条都未发出）');
    assert.equal(loadPushState(sf).pushed.length, 0, '失败不记指纹 → 下拍自愈');
  } finally { rmSync(d3, { recursive: true, force: true }); }
});

// ── buildEtfHedgeLine：ETF 防守反击副报文（2026-10-27）────────────────────
test('buildEtfHedgeLine：信号未触发（null）→ 返回 null（fail-open 不推）', () => {
  assert.equal(buildEtfHedgeLine(mkReport(), null), null);
});

test('buildEtfHedgeLine：active 单标的 → 返回含「买入 510880 避险」的副报文', () => {
  const sig = { active: true, winner: '510880', hedge: '510880' };
  const line = buildEtfHedgeLine(mkReport(), sig);
  assert.ok(line, '应返回副报文');
  assert.match(line.text, /🛡 【防守反击】系统强制空仓，建议闲置资金买入 510880 避险/);
  assert.equal(line.synthetic.report_type, 'post_market_etf_hedge');
  assert.equal(line.dedupeContent, true);
});

test('buildEtfHedgeLine：active 双标的兜底（hedge=both）→ 等权买入行', () => {
  const sig = { active: true, winner: null, hedge: 'both' };
  const line = buildEtfHedgeLine(mkReport(), sig);
  assert.ok(line);
  assert.match(line.text, /建议闲置资金等权买入 510880\+510300 避险/);
});

test('buildEtfHedgeLine：缺 report → 返回 null', () => {
  assert.equal(buildEtfHedgeLine(null, { active: true, winner: '510880' }), null);
});
