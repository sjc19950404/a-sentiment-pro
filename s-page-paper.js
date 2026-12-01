/* ══════════════════════════════════════════════════════════════════════════
 * s-page-paper.js — 工作台「模拟盘」页（2026-12-02 起主视图=策略实证 · 双轨账本）
 * ──────────────────────────────────────────────────────────────────────────
 * 硬边界：只改本页文件，不改 app.js / 研报结构 / 研报样式；工作台自行 fetch 只读
 *   ./data/paper/dual_track_latest.json（自动轨实证，主视图）与
 *   ./data/paper/account.json（模拟盘账户真值，折叠保留，version paper-v1）等静态 JSON。
 * 原型结构：8/4 栅格 = 持仓卡（空仓 s-empty + 查看建仓条件按钮→小抽屉）
 *   + 快捷下单卡（代码/方向/数量/预览委托 + 门槛校验 note）。
 *   生产延伸：账户概要 KPI（真值）+ 委托记录表（真实 orders，S.Table 分页）——
 *   原型两卡是因为设计稿无数据，生产有真实账户数据必须如实展示。
 * 不造假：positions 为空就是「当前空仓」；委托状态 expired/rejected 原样展示。
 * 下单通道：模拟盘引擎为每日收盘批处理（scripts 侧 settle），网页端不做实时委托，
 *   「预览委托」给出真实校验（现金/门槛/regime），不伪造提交成功。
 * ══════════════════════════════════════════════════════════════════════════ */
(function (S) {
  'use strict';
  S = S || (window.S = window.S || {});

  const $ = (sel, root) => (root || document).querySelector(sel);
  let tableApi = null;
  let loadTimer = null;
  let currentPanel = null;
  let ACCOUNT = null;   // { ...account.json }
  let REGIME = null;    // { emotion, score, date }
  let DT = null;        // { ...data/paper/dual_track_latest.json }（只读实证账本）
  let DT_HELPERS = null; // src/dual_track_shared.js 的统计面搬运助手（与 signals 注入侧同源）
  let RECO = null;       // { ...data/reco_picks_latest.json }（推荐票，生成模拟委托记录）
  let SIM_HELPERS = null; // src/sim_order_shared.js（与企微推送脚本共用的记录生成器）

  function enabled() { return S.getFlag('paperV2', true) !== false; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function wan(v) { return (v == null || isNaN(+v)) ? '—' : (+v).toLocaleString(); }
  /* 资金类统一万元口径（6 列 KPI 下 1,000,000 会折行；视觉稿同口径） */
  function wanY(v) {
    if (v == null || isNaN(+v)) return '—';
    const n = +v;
    return Math.abs(n) >= 10000 ? ((+ (n/10000).toFixed(2)) % 1 === 0 ? (n/10000).toFixed(0) : (n/10000).toFixed(2)) + ' 万' : n.toLocaleString();
  }

  /* ---------- 双轨实证：只搬运账本，不自算策略统计 ----------
   * 数字唯一出处 = tools/backtest/paper_dual_track.mjs → data/paper/dual_track_latest.json。
   * cum/stats 通过 src/dual_track_shared.js（signals 注入侧同源助手）投影；这里只做
   * 显示层单位换算（小数→百分比；相邻净值→当日盈亏元），不重算收益/回撤/夏普。 */
  const num = (v) => (v == null || v === '' || !Number.isFinite(+v)) ? null : +v;
  const fmtPct = (v, d = 2) => { const n = num(v); return n == null ? '—' : (n * 100).toFixed(d) + '%'; };
  const fmtSignedPct = (v, d = 2) => { const n = num(v); return n == null ? '—' : (n > 0 ? '+' : '') + (n * 100).toFixed(d) + '%'; };
  const fmtYuan = (v) => {
    const n = num(v);
    if (n == null) return '—';
    return (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 0 });
  };
  const fmtNum = (v, d = 2) => { const n = num(v); return n == null ? '—' : n.toFixed(d); };
  const setTxt = (id, txt) => { const n = $('#' + id, currentPanel); if (n) n.textContent = txt; return n; };
  const setTone = (el, v) => { if (el) el.classList.toggle('s-kpi__value--down', num(v) != null && num(v) < 0); };

  function sparkline(series) {
    const pts = (Array.isArray(series) ? series : [])
      .map((p) => ({ date: p && p.date, equity: num(p && p.equity) }))
      .filter((p) => p.equity != null);
    if (pts.length < 2) return '<p class="s-ph-desc">净值样本不足</p>';
    const w = 720, h = 180, pad = 10;
    const vals = pts.map((p) => p.equity);
    const lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    const span = hi - lo || 1;
    const coords = pts.map((p, i) => [
      pad + i * (w - 2 * pad) / (pts.length - 1),
      h - pad - ((p.equity - lo) / span) * (h - 2 * pad),
    ]);
    const line = coords.map(([x, y]) => x.toFixed(1) + ',' + y.toFixed(1)).join(' ');
    const last = coords[coords.length - 1];
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="A轨净值曲线">`
      + `<line class="s-chart__grid" x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}"></line>`
      + `<polyline class="s-chart__line-main" points="${line}"></polyline>`
      + `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="4" fill="var(--s-accent)"></circle>`
      + `<text class="s-chart__axis" x="${pad}" y="${h - 2}">${esc(pts[0].date || '')}</text>`
      + `<text class="s-chart__axis" x="${w - pad}" y="${h - 2}" text-anchor="end">${esc(pts[pts.length - 1].date || '')}</text>`
      + `</svg>`;
  }

  function renderDualTrack(lt, helpers) {
    const chart = $('#sPpDtChart', currentPanel);
    if (!lt || lt.__error || !lt.day || !lt.intraday_valuation) {
      setTxt('sPpDtNote', '双轨账本未生成/加载失败（需收盘后跑 tools/backtest/paper_dual_track.mjs）——这不是“轨道一致”');
      ['sPpDtRange', 'sPpDtAsOf', 'sPpDtEquity', 'sPpDtDayPnl', 'sPpDtDayPnlNote',
        'sPpDtDayRet', 'sPpDtCum', 'sPpDtDd', 'sPpDtNavCount', 'sPpDtChartNote']
        .forEach((id) => setTxt(id, '—'));
      if (chart) { chart.dataset.state = 'pending'; chart.innerHTML = '<div class="s-chart__host">账本未生成</div>'; }
      const tracks = $('#sPpDtTracks', currentPanel);
      if (tracks) tracks.innerHTML = '<tr><td colspan="8" class="muted">双轨账本未生成——不是“轨道一致”</td></tr>';
      const gatesBox = $('#sPpDtGates', currentPanel);
      if (gatesBox) gatesBox.innerHTML = '<tr><td colspan="2" class="muted">双轨账本未生成</td></tr>';
      return;
    }
    const day = lt.day || {};
    const iv = lt.intraday_valuation || {};
    const sample = lt.sample || {};
    const summary = lt.summary || {};
    const g = lt.gates || {};
    const dr = day.dayReturns || {};
    /* cum/stats 与 signals-latest::dualTrack 共用同一搬运助手；导入失败时只直读原字段，绝不新算。 */
    const cum = helpers && typeof helpers.cumFromSummary === 'function'
      ? helpers.cumFromSummary(summary)
      : { trackA: num(summary.trackA && summary.trackA.total), trackB: num(summary.trackB && summary.trackB.total) };
    const st = helpers && typeof helpers.statsFromSummary === 'function'
      ? helpers.statsFromSummary(summary)
      : { trackA: summary.trackA, trackB: summary.trackB, trackC: summary.trackC, shiftEpisodes: num(summary.shiftEpisodes), activeDays: num(summary.activeDays) };
    const ns = Array.isArray(iv.nav_series) ? iv.nav_series : [];
    const last = ns.length ? ns[ns.length - 1] : null;
    const prev = ns.length > 1 ? ns[ns.length - 2] : null;
    const le = last ? num(last.equity) : null;
    const pe = prev ? num(prev.equity) : null;
    const dayPnl = (le != null && pe != null) ? le - pe : null;

    setTxt('sPpDtRange', `${sample.from || '—'} → ${sample.to || (last && last.date) || '—'}`);
    setTxt('sPpDtAsOf', `账本截至 ${day.date || (last && last.date) || '—'} · ${sample.days || ns.length} 个交易日`);
    setTxt('sPpDtEquity', le == null ? '—' : le.toLocaleString('en-US', { maximumFractionDigits: 2 }));
    setTone(setTxt('sPpDtDayPnl', fmtYuan(dayPnl)), dayPnl);
    setTxt('sPpDtDayPnlNote', (last && prev) ? `账本相邻净值差 ${prev.date} → ${last.date}` : '账本净值样本不足');
    setTone(setTxt('sPpDtDayRet', fmtSignedPct(dr.A)), dr.A);
    setTone(setTxt('sPpDtCum', fmtSignedPct(cum.trackA)), cum.trackA);
    setTxt('sPpDtDd', fmtPct(st.trackA && st.trackA.maxDd));
    setTxt('sPpDtNavCount', ns.length + ' 日净值');
    setTxt('sPpDtChartNote', '当日盈亏（元）= 账本相邻两日净值差（仅展示换算）；收益率/累计/回撤/夏普均取账本原值，本页不重算策略统计。');
    setTxt('sPpDtNote', '唯一出处 tools/backtest/paper_dual_track.mjs · data/paper/dual_track_latest.json；本页只展示不重算。轨道 B/C 为风控参考与影子记账，非买卖信号。');
    if (chart) { chart.dataset.state = 'ready'; chart.innerHTML = '<div class="s-chart__host">' + sparkline(ns) + '</div>'; }

    const posOf = (o, key) => {
      const v = o && o[key];
      if (!v || typeof v !== 'object') return null;
      const arr = Object.values(v);
      return arr.length ? num(arr[0]) : null;
    };
    const row = (name, target, pool, daily, total, dd, sharpe, extra, cls, tag) => `<tr>`
      + `<td>${esc(name)} <span class="s-badge s-badge--${esc(cls || 'muted')}">${esc(tag || '')}</span></td>`
      + `<td class="s-num">${fmtPct(target, 0)}</td><td class="s-num">${fmtPct(pool, 0)}</td>`
      + `<td class="s-num">${fmtSignedPct(daily)}</td><td class="s-num">${fmtSignedPct(total)}</td>`
      + `<td class="s-num">${fmtPct(dd)}</td><td class="s-num">${fmtNum(sharpe)}</td>`
      + `<td class="muted">${esc(extra || '')}</td></tr>`;
    const rows = [
      row('A · V5.2 执行轨', posOf(day.trackA, 'targetPos'), num(day.trackA && day.trackA.poolPos), dr.A,
        cum.trackA, st.trackA && st.trackA.maxDd, st.trackA && st.trackA.sharpe, '唯一执行轨道', 'ok', '执行'),
      row('B · V5.3 参考线', posOf(day.trackB, 'refPos'), num(day.trackB && day.trackB.poolPos), dr.B,
        cum.trackB, st.trackB && st.trackB.maxDd, st.trackB && st.trackB.sharpe, '风控参考，永不执行', 'muted', '参考'),
    ];
    ['0.3', '0.4', '0.5'].forEach((k) => {
      const cs = st.trackC && st.trackC[k];
      rows.push(row(`C · ${k} 次日帽（影子）`, null,
        num(day.trackC && day.trackC.shadowPos && day.trackC.shadowPos[k]), dr['C' + k],
        cum.trackC && cum.trackC[k], cs && cs.maxDd, cs && cs.sharpe,
        `episodes ${cs && cs.episodes != null ? cs.episodes : '—'} · 影子记账，非买卖信号`, 'muted', '影子'));
    });
    const tracks = $('#sPpDtTracks', currentPanel);
    if (tracks) tracks.innerHTML = rows.join('');
    setTxt('sPpDtTrackNote', `账本截至 ${day.date || '—'}：仓位由 regime 映射为风控上限，B/C 只做参考与影子记账；影子晋升须过框架门禁，本页不是调参入口。`);

    const led = day.ledger || {};
    const eps = led.episodes || {};
    const p2 = g.p2Episodes || {};
    const trip = (o) => ['0.3', '0.4', '0.5'].map((k) => `${k.slice(2)} ${o && o[k] != null ? o[k] : '—'}`).join(' / ');
    const gateRows = [
      ['影子生效 episodes（晋升分母）', trip(eps)],
      ['P2 起 episodes', trip(p2) + ` · p2Shift ${g.p2ShiftEpisodes != null ? g.p2ShiftEpisodes : '—'}`],
      ['shift 总次数 / 生效日', `${st.shiftEpisodes != null ? st.shiftEpisodes : '—'} / ${st.activeDays != null ? st.activeDays : '—'}`],
      ['累计保费（Σ A−B）', fmtSignedPct(led.premiumCum)],
      ['累计保额（回撤差）', fmtSignedPct(led.coverageCum)],
      ['影子增益 C−A', ['0.3', '0.4', '0.5'].map((k) => `${k.slice(2)} ${fmtSignedPct(led.shadowCum && led.shadowCum[k])}`).join(' / ')],
      ['晋升纪律', '计数达标 ≠ 自动晋升；参数变更仍走 promote_params + stress-test 门禁'],
    ].map(([k, v]) => `<tr><td>${esc(k)}</td><td class="muted">${esc(v)}</td></tr>`).join('');
    const gatesBox = $('#sPpDtGates', currentPanel);
    if (gatesBox) gatesBox.innerHTML = gateRows;
  }

  /* ---------- 推荐票模拟委托记录：与企微推送共用 src/sim_order_shared.js ----------
   * 用户 2026-12-02 纠正：企微要推的是「推荐票的模拟委托记录」，不是买入信号；
   * 工作台必须显示同一批记录。这里只渲染共享生成器产物，不另算仓位/价格。 */
  function renderSimOrders(raw, helpers) {
    const host = $('#sPpSimOrderHost', currentPanel);
    if (!host) return;
    if (!helpers || typeof helpers.buildSimOrders !== 'function') {
      setTxt('sPpSimOrderNote', '模拟委托记录生成器未加载（src/sim_order_shared.js）——不另算一套');
      host.innerHTML = '<tr><td colspan="9" class="muted">记录生成器未加载</td></tr>';
      return;
    }
    if (!raw || raw.__error || !Array.isArray(raw.picks)) {
      setTxt('sPpSimOrderNote', '推荐票未取到（data/reco_picks_latest.json）——不是“无推荐”');
      host.innerHTML = '<tr><td colspan="9" class="muted">推荐票档未取到</td></tr>';
      return;
    }
    const cash = ACCOUNT && Number.isFinite(+ACCOUNT.cash) ? +ACCOUNT.cash : null;
    const orders = helpers.buildSimOrders(raw, cash);
    const badge = $('#sPpSimOrderCount', currentPanel);
    if (badge) badge.textContent = `共 ${orders.length} 笔 · 模拟现金 ${cash == null ? '未取到' : wan(cash)}`;
    setTxt('sPpSimOrderNote', `与企微推送同源（scripts/sim_order_push.mjs）· ${raw.date || '—'} · 只读模拟，不写账本`);
    if (!orders.length) {
      host.innerHTML = '<tr><td colspan="9" class="muted">当日无有效推荐票（picks 空或代码非 6 位）</td></tr>';
      return;
    }
    host.innerHTML = orders.map((o) => `<tr>`
      + `<td>${esc(o.date || '—')}</td><td>${esc(o.code)}</td><td>${esc(o.name)}</td>`
      + `<td class="s-num s-num--up">${esc(o.sideLabel)}</td>`
      + `<td class="s-num">${o.qty == null ? '—' : wan(o.qty)}</td>`
      + `<td class="s-num">${o.submitPrice == null ? '未取到' : (+o.submitPrice).toFixed(2)}</td>`
      + `<td class="s-num">${(o.weight * 100).toFixed(0)}%</td>`
      + `<td><span class="s-badge s-badge--muted">${esc(o.statusLabel)}</span></td>`
      + `<td class="muted">${esc(o.priceCaliber)} · 止损 ${esc(o.stopLabel)}</td></tr>`).join('');
  }

  const STATUS_LABEL = {
    filled: { t: '已成交', c: 's-num--up' },
    expired: { t: '已过期', c: '' },
    rejected: { t: '已拒绝', c: 's-num--down' },
    pending: { t: '待结算', c: '' },
    cancelled: { t: '已撤单', c: '' },
  };

  function shell() {
    const host = document.createElement('div');
    host.className = 's-page-paper';
    host.innerHTML =
      /* ---- 2026-12-02 路2：策略实证 · 双轨账本（自动轨真实实证，数字唯一出处账本） ---- */
      `<div class="s-section"><div class="s-section__head">`
      + `<h2 class="s-section__title">策略实证 · 双轨账本</h2>`
      + `<p class="s-section__note" id="sPpDtNote">自动执行轨实证 · 加载中…</p></div>`
      + `<div class="s-grid s-grid--kpi">`
      + `<div class="s-kpi"><span class="s-kpi__label">账本区间</span><span class="s-kpi__value" id="sPpDtRange" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta" id="sPpDtAsOf">—</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">最近净值</span><span class="s-kpi__value" id="sPpDtEquity" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta">A · V5.2 执行轨</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">当日盈亏（元）</span><span class="s-kpi__value" id="sPpDtDayPnl" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta" id="sPpDtDayPnlNote">账本相邻净值差</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">当日收益</span><span class="s-kpi__value" id="sPpDtDayRet" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta">dayReturns.A（账本原值）</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">累计收益</span><span class="s-kpi__value" id="sPpDtCum" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta">summary.trackA.total</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">最大回撤</span><span class="s-kpi__value" id="sPpDtDd" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta">summary.trackA.maxDd</span></div>`
      + `</div>`
      + `<div class="s-card" style="margin-top:var(--s-space-3)"><div class="s-card__head"><h3 class="s-card__title">A 轨净值曲线</h3><span class="s-badge s-badge--muted" id="sPpDtNavCount">—</span></div>`
      + `<div class="s-card__body"><div class="s-chart s-chart--wide" id="sPpDtChart" data-state="pending"><div class="s-chart__host">加载中…</div></div>`
      + `<p class="s-kpi__note" id="sPpDtChartNote">净值序列来自双轨账本，前端只渲染。</p></div></div>`
      + `<div class="s-card" style="margin-top:var(--s-space-3)"><div class="s-card__head"><h3 class="s-card__title">三轨对照（当日 / 累计 / 风险）</h3><span class="s-badge s-badge--muted">B/C 风控参考，非买卖信号</span></div>`
      + `<div class="s-card__body"><div class="s-table-wrap"><div class="s-table__viewport"><table class="s-table"><thead><tr>`
      + `<th>轨道</th><th>目标仓位</th><th>池仓位</th><th>当日</th><th>累计</th><th>最大回撤</th><th>夏普</th><th>口径</th>`
      + `</tr></thead><tbody id="sPpDtTracks"><tr><td colspan="8" class="muted">加载中…</td></tr></tbody></table></div></div>`
      + `<p class="s-kpi__note" id="sPpDtTrackNote">统计面来自账本 summary，与 signals 注入侧同源。</p></div></div>`
      + `<div class="s-card" style="margin-top:var(--s-space-3)"><div class="s-card__head"><h3 class="s-card__title">晋升门禁与保险账本</h3><span class="s-badge s-badge--muted">只展示证据，不改参数</span></div>`
      + `<div class="s-card__body"><div class="s-table-wrap"><div class="s-table__viewport"><table class="s-table"><thead><tr><th>项目</th><th>账本读数</th></tr></thead>`
      + `<tbody id="sPpDtGates"><tr><td colspan="2" class="muted">加载中…</td></tr></tbody></table></div></div></div></div>`
      + `</div>`
      /* ---- 2026-12-02 用户纠正：推荐票模拟委托记录主视图可见，且与企微推送同源 ---- */
      + `<div class="s-section"><div class="s-section__head">`
      + `<h2 class="s-section__title">推荐票 · 模拟委托记录</h2>`
      + `<p class="s-section__note" id="sPpSimOrderNote">与企微推送同源 · 加载中…</p></div>`
      + `<div class="s-card__tools"><span class="s-badge s-badge--muted" id="sPpSimOrderCount">—</span>`
      + `<span class="s-badge s-badge--muted">只读模拟，不写账本</span></div>`
      + `<div class="s-table-wrap"><div class="s-table__viewport"><table class="s-table"><thead><tr>`
      + `<th>日期</th><th>代码</th><th>名称</th><th>方向</th><th>数量</th><th>委托价</th><th>仓位</th><th>状态</th><th>口径</th>`
      + `</tr></thead><tbody id="sPpSimOrderHost"><tr><td colspan="9" class="muted">加载中…</td></tr></tbody></table></div></div>`
      + `<p class="s-kpi__note" style="margin-top:var(--s-space-2)">买价取 9:25 竞价匹配价 jjPrice；数量按建议仓位×模拟账户可用现金换算（向下取整到 100 股）；状态为模拟待撮合，T+1 按真实收盘价撮合。本表不是真实委托，不下单。</p>`
      + `</div>`
      /* ---- 原纸盘账户真值：字段/委托/预算占用全量折叠保留，不删不改 ---- */
      + `<details id="sPpPaperFold" style="margin-top:var(--s-space-4)"><summary class="s-kpi__note" style="cursor:pointer;padding:6px 0">模拟账户真值（原始纸盘数据，折叠保留）</summary>`
      + `<div class="s-section"><div class="s-section__head">`
      + `<h2 class="s-section__title">模拟账户真值 · 纸上交易台（保留）</h2>`
      + `<p class="s-section__note">原始持仓/快捷下单/账户概要/委托记录全部保留，数据来源仍是模拟盘引擎</p></div>`
      + `<div class="s-grid">`
      + `<div class="s-col-8"><div class="s-card"><div class="s-card__head"><h3 class="s-card__title">持仓</h3><span class="s-badge s-badge--muted" id="sPpPosCount">—</span></div>`
      + `<div class="s-card__body" id="sPpPosBody"><div class="s-empty"><div style="font-size:24px;color:var(--s-text-3)">◇</div>`
      + `<div class="s-empty__title">当前空仓</div>`
      + `<div class="s-empty__hint" id="sPpEmptyHint">加载中…</div>`
      + `<button class="s-btn s-btn--ghost" style="margin-top:var(--s-space-2)" id="sPpGateBtn">查看建仓条件</button></div></div></div></div>`
      + `<div class="s-col-4"><div class="s-card"><div class="s-card__head"><h3 class="s-card__title">快捷下单</h3></div>`
      + `<div class="s-card__body">`
      + `<label class="s-field"><span class="s-field__label">代码</span><input class="s-input" id="sPpCode" value="600000" inputmode="numeric" maxlength="6"></label>`
      + `<label class="s-field" style="margin-top:var(--s-space-2)"><span class="s-field__label">方向</span><select class="s-select" id="sPpSide"><option>买入</option><option>卖出</option></select></label>`
      + `<label class="s-field" style="margin-top:var(--s-space-2)"><span class="s-field__label">数量（股）</span><input class="s-input" id="sPpQty" value="1000" inputmode="numeric"></label>`
      + `<button class="s-btn s-btn--primary" style="margin-top:var(--s-space-3);width:100%" id="sPpPreview">预览委托</button>`
      + `<p class="s-kpi__note" id="sPpGateNote" style="margin-top:var(--s-space-2)">门槛校验：加载中…</p>`
      + `<p class="s-kpi__note" id="sPpPreviewOut" style="margin-top:var(--s-space-1)"></p>`
      + `</div></div></div>`
      + `</div></div>`
      /* ---- 生产延伸：账户概要（真值） ---- */
      + `<div class="s-section"><h2 class="s-section__title">账户概要</h2>`
      + `<div class="s-grid s-grid--kpi">`
      + `<div class="s-kpi"><span class="s-kpi__label">初始资金</span><span class="s-kpi__value" id="sPpInit" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta">模拟账户</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">可用现金</span><span class="s-kpi__value" id="sPpCash" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta" id="sPpCashDelta">实时口径</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">已实现盈亏</span><span class="s-kpi__value" id="sPpRealized" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta">含费用前</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">总费用</span><span class="s-kpi__value" id="sPpFee" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta">佣金+滑点</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">最近净值</span><span class="s-kpi__value" id="sPpEquity" style="font-size:var(--s-font-lg)">—</span><span class="s-kpi__delta" id="sPpEquityDate">—</span></div>`
      + `<div class="s-kpi"><span class="s-kpi__label">运行天数</span><span class="s-kpi__value" id="sPpDays">—</span><span class="s-kpi__delta" id="sPpSettle">—</span></div>`
      + `</div></div>`
      /* 【2026-11-23 预算占用行（拍板③）】直接占位元素：renderAccount 从风险预算台账
       * （与决策闸同口径镜像）填占用/剩余/槽位；台账未就绪 fail-open 只写提示。 */
      + `<div class="s-kpi__note" style="margin:0 0 var(--s-space-2);padding:0 4px" id="sPpBudget">风险预算：台账加载中…</div>`
      /* ---- 生产延伸：委托记录（真实 orders） ---- */
      + `<div class="s-section"><h2 class="s-section__title">模拟账户委托记录（账本真值）</h2>`
      + `<div class="s-card__tools"><span class="s-badge s-badge--muted" id="sPpOrderCount">加载中…</span>`
      + `<span class="s-badge s-badge--muted" id="sPpMode">分页</span></div>`
      + `<div id="sPpOrderHost" aria-busy="true"></div>`
      + `<p class="s-kpi__note" style="margin-top:var(--s-space-2)">委托由模拟盘引擎每日收盘批处理结算；网页端为只读展示，不做实时下单。</p>`
      + `</div>`
      + `</details>`;
    return host;
  }

  /* ---------- 持仓卡：真实空仓 / 真实持仓 ---------- */
  function renderPositions() {
    const cnt = $('#sPpPosCount', currentPanel);
    const body = $('#sPpPosBody', currentPanel);
    if (!cnt || !body || !ACCOUNT) return;
    const pos = ACCOUNT.positions && typeof ACCOUNT.positions === 'object'
      ? Object.values(ACCOUNT.positions) : [];
    cnt.textContent = pos.length + ' 只';
    if (!pos.length) {
      const em = REGIME ? REGIME.emotion : null;
      const hint = $('#sPpEmptyHint', currentPanel);
      if (hint) {
        hint.textContent = em
          ? `regime ${em}（情绪分 ${REGIME.score ?? '—'}）未触发建仓条件。可先在下表单做沙盒推演，不影响真实账户。`
          : '未触发建仓条件。可先在下表单做沙盒推演，不影响真实账户。';
      }
      return;
    }
    /* 有持仓：真实表格（当前账户为空仓，此分支为真实状态变化后自动生效） */
    const rows = pos.map((p) =>
      `<tr><td>${esc(p.code || '')}</td><td>${esc(p.name || '')}</td>`
      + `<td class="s-num">${wan(p.qty)}</td><td class="s-num">${p.cost != null ? (+p.cost).toFixed(2) : '—'}</td>`
      + `<td class="s-num">${p.price != null ? (+p.price).toFixed(2) : '—'}</td></tr>`);
    body.innerHTML = `<div class="s-table-wrap"><div class="s-table__viewport"><table class="s-table">`
      + `<thead><tr><th>代码</th><th>名称</th><th>数量</th><th>成本</th><th>现价</th></tr></thead>`
      + `<tbody>${rows.join('')}</tbody></table></div></div>`;
  }

  /* ---------- 建仓条件抽屉（真实数据） ---------- */
  function openGateDrawer() {
    if (typeof S.openDrawer !== 'function') return;
    const budget = (window.__sPpBudget || null);
    const slotTxt = budget && Array.isArray(budget.slots) && budget.slots.length
      ? budget.slots.map((s) => `${esc(s.id)} ${s.pct}`).join(' / ') : '—';
    S.openDrawer({
      size: 'sm',
      title: '建仓条件',
      sub: '数据来自 risk_budget_preview / emotion_history / paper 账户',
      render(body) {
        body.innerHTML =
          `<div class="s-alert s-alert--muted"><div class="s-alert__title">当前 regime</div>`
          + `<div>${REGIME ? esc(REGIME.emotion) + '（情绪分 ' + (REGIME.score ?? '—') + '，' + esc(REGIME.date || '') + '）' : '加载中…'}</div></div>`
          + `<div class="s-alert s-alert--muted" style="margin-top:var(--s-space-2)"><div class="s-alert__title">预算槽（最新预演档）</div>`
          + `<div>槽位：${slotTxt}；剩余额度 ${(budget && budget.remainingPct != null ? budget.remainingPct : '—')}</div>`
          + `<div style="margin-top:4px">${esc((budget && budget.note) || '')}</div></div>`
          + `<div class="s-alert s-alert--muted" style="margin-top:var(--s-space-2)"><div class="s-alert__title">账户状态</div>`
          + `<div>可用现金 ${ACCOUNT ? wan(ACCOUNT.cash) : '—'}；冻结 ${ACCOUNT ? wan(ACCOUNT.freeze) : '—'}</div></div>`
          + `<p class="s-kpi__note" style="margin-top:var(--s-space-2)">冰点/退潮 regime 下提高建仓门槛、单笔预算收紧；条件由模拟盘引擎每日收盘批处理判定。</p>`;
      },
    });
  }

  /* ---------- 预览委托：真实校验（现金/数量/regime），不伪造提交 ---------- */
  function previewOrder() {
    const out = $('#sPpPreviewOut', currentPanel);
    if (!out || !ACCOUNT) return;
    const code = ($('#sPpCode', currentPanel) || {}).value || '';
    const qty = parseInt(($('#sPpQty', currentPanel) || {}).value || '0', 10);
    if (!/^\d{6}$/.test(code)) { out.textContent = '代码须为 6 位数字。'; return; }
    if (!qty || qty <= 0 || qty % 100 !== 0) { out.textContent = '数量须为 100 的整数倍。'; return; }
    const em = REGIME ? REGIME.emotion : null;
    const cold = em ? /冰点|退潮|偏冷/.test(em) : false;
    /* 真实规则：冰点/退潮 regime 提高门槛（原型 note「regime 冰点 → 单笔上限 1.00」口径）。
     * 预算槽单笔上限：常规 20% 现金、冷市 10%（对应 remainingPct 0.2 口径），无行情源不估价格。 */
    const capPct = cold ? 0.10 : 0.20;
    const cap = ACCOUNT.cash * capPct;
    out.textContent = `沙盒预览：${cold ? 'regime ' + em + ' → ' : ''}单笔预算上限 ${wan(Math.round(cap))}（现金 ${capPct * 100}%）。`
      + `委托提交走每日收盘批处理，网页端不实时成交。`;
  }

  /* ---------- 账户概要 + 委托表（真值） ---------- */
  function renderAccount() {
    if (!ACCOUNT || !currentPanel) return;
    const set = (id, v) => { const n = $('#' + id, currentPanel); if (n) n.textContent = v; };
    set('sPpInit', wanY(ACCOUNT.initCash));
    set('sPpCash', wanY(ACCOUNT.cash));
    const rz = $('#sPpRealized', currentPanel);
    if (rz) {
      const v = ACCOUNT.realized;
      rz.textContent = v == null ? '—' : (v >= 0 ? '+' : '') + wanY(v);
      rz.classList.toggle('s-kpi__value--down', !!v && v < 0);
    }
    set('sPpFee', wanY(ACCOUNT.totalFee));
    const nav = Array.isArray(ACCOUNT.nav) ? ACCOUNT.nav : [];
    if (nav.length) {
      const last = nav[nav.length - 1];
      set('sPpEquity', wanY(last.equity));
      set('sPpEquityDate', last.date || '—');
      set('sPpDays', String(nav.length));
    }
    set('sPpSettle', ACCOUNT.lastSettle ? '结算至 ' + ACCOUNT.lastSettle : '—');
    /* 【2026-11-23 预算占用行（拍板③）】账户卡直接展示预算占用（抽屉里的预算卡保留）。
     * 数据=风险预算台账最新日（risk_budget_preview.json，2026-11-23 接线后与决策链
     * riskGuard 同口径镜像：同 allocateBudget + config.paper.budgetSlots）。占用/剩余
     * 是 pct 口径（占净值），零信号日如实显示"无信号分配"，不伪造占用数；equity=0
     * 显式标异常（接线前对账发现的取数 bug 已修，此处兜底提示）。 */
    const bg = window.__sPpBudget;
    const bEl = $('#sPpBudget', currentPanel);
    if (bEl) {
      if (!bg || !bg.slots) {
        bEl.textContent = '风险预算：台账未就绪（fail-open，不拦截展示）';
      } else {
        const sigIn = Number.isFinite(+bg.signalsIn) ? +bg.signalsIn : 0;
        const pct = (x) => Number.isFinite(+x) ? ((+x) * 100).toFixed(1) + '%' : '—';
        const slotTxt = bg.slots.map((s2) => `${s2.id}（pct ${Math.round((s2.pct || 0) * 100)}%）`).join('、');
        const eq0 = Number(bg.equity) === 0;
        bEl.textContent = `风险预算（${bg.date || '—'}·与决策闸同口径）：${
          sigIn > 0
            ? `信号 ${sigIn} 条｜已用 ${pct(bg.usedPct)}｜剩余 ${pct(bg.remainingPct)}`
            : '当日无信号分配（冰点期，预算闸未触发）'
        }｜槽位: ${slotTxt}｜净值 ${bg.equity != null ? Number(bg.equity).toLocaleString() : '—'}${eq0 ? ' ⚠equity=0异常' : ''}`;
      }
    }
    /* 委托表：真实 orders */
    const orders = Array.isArray(ACCOUNT.orders) ? ACCOUNT.orders : [];
    const oc = $('#sPpOrderCount', currentPanel);
    if (oc) oc.textContent = '共 ' + orders.length + ' 笔';
    const host = $('#sPpOrderHost', currentPanel);
    if (!host) return;
    const columns = [
      { key: 'submitDate', label: '日期', priority: 1, width: '14%' },
      { key: 'code', label: '代码', priority: 1, width: '12%' },
      { key: 'name', label: '名称', priority: 1, width: '16%' },
      { key: 'side', label: '方向', priority: 2, width: '10%' },
      { key: 'qty', label: '数量', priority: 2, width: '12%' },
      { key: 'submitPrice', label: '委托价', priority: 2, width: '12%' },
      { key: 'status', label: '状态', priority: 1, width: '12%' },
      { key: 'reason', label: '理由', priority: 3, width: '12%' },
    ];
    const renderRow = (o) => {
      const st = STATUS_LABEL[o.status] || { t: o.status || '—', c: '' };
      const side = o.side === 'buy' ? '买入' : '卖出';
      const sideCls = o.side === 'buy' ? 's-num--up' : 's-num--down';
      return `<tr><td>${esc(o.submitDate || '—')}</td><td>${esc(o.code || '—')}</td><td>${esc(o.name || '—')}</td>`
        + `<td class="s-num ${sideCls}">${side}</td><td class="s-num">${wan(o.qty)}</td>`
        + `<td class="s-num">${o.submitPrice != null ? (+o.submitPrice).toFixed(2) : '—'}</td>`
        + `<td class="s-num ${st.c}">${st.t}</td><td data-priority="3" title="${esc(o.reason || '')}">${esc((o.reason || '').slice(0, 18))}</td></tr>`;
    };
    if (S.Table && S.Table.mount) {
      if (tableApi && typeof tableApi.destroy === 'function') tableApi.destroy();
      tableApi = S.Table.mount(host, { rows: orders, columns, renderRow, label: '模拟盘委托记录' });
    } else {
      host.innerHTML = `<div class="s-table-wrap"><div class="s-table__viewport"><table class="s-table">`
        + `<thead><tr><th>日期</th><th>代码</th><th>名称</th><th>方向</th><th>数量</th><th>委托价</th><th>状态</th></tr></thead>`
        + `<tbody>${orders.map(renderRow).join('')}</tbody></table></div></div>`;
    }
    host.setAttribute('aria-busy', 'false');
  }

  function setNote(t) {
    const body = $('#sPpPosBody', currentPanel);
    if (body) body.innerHTML = `<p class="s-ph-desc">${esc(t)}</p>`;
    const host = $('#sPpOrderHost', currentPanel);
    if (host) { host.innerHTML = `<p class="s-ph-desc">${esc(t)}</p>`; host.setAttribute('aria-busy', 'false'); }
    setTxt('sPpDtNote', t);
    setTxt('sPpSimOrderNote', t);
    const chart = $('#sPpDtChart', currentPanel);
    if (chart) { chart.dataset.state = 'pending'; chart.innerHTML = '<div class="s-chart__host">' + esc(t) + '</div>'; }
  }

  function fetchJSON(url) {
    return fetch(url + '?_=' + Date.now(), { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }

  function load(panel) {
    currentPanel = panel;
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    let settled = false;
    const timeout = setTimeout(() => { if (!settled) { settled = true; setNote('模拟盘数据加载超时，请重试'); } }, 9000);
    loadTimer = timeout;
    Promise.all([
      fetchJSON('./data/paper/account.json'),
      fetchJSON('./data/emotion_history.json'),
      fetchJSON('./data/risk_budget_preview.json'),
      /* 双轨账本单独容错：账本未生成不能拖垮原纸盘账户真值。 */
      fetchJSON('./data/paper/dual_track_latest.json').catch((e) => ({ __error: e })),
      /* 统计面搬运助手与 signals 注入侧同源；浏览器端动态 import，失败只降级不重算。 */
      import('./src/dual_track_shared.js').catch(() => null),
      /* 推荐票模拟委托记录：与企微推送共用同一生成器。 */
      fetchJSON('./data/reco_picks_latest.json').catch((e) => ({ __error: e })),
      import('./src/sim_order_shared.js').catch(() => null),
    ]).then(([acc, eh, rb, dtp, helpers, reco, simHelpers]) => {
      if (settled) return;
      settled = true; clearTimeout(timeout); loadTimer = null;
      if (!enabled()) return;
      ACCOUNT = acc;
      DT = dtp; DT_HELPERS = helpers;
      RECO = reco; SIM_HELPERS = simHelpers;
      const h = eh && Array.isArray(eh.history) && eh.history.length ? eh.history[eh.history.length - 1] : null;
      REGIME = h ? { emotion: h.emotion, score: h.score, date: h.date } : null;
      window.__sPpBudget = Array.isArray(rb) ? rb[rb.length - 1] : null;
      /* 门槛 note：真实 regime 口径 */
      const gn = $('#sPpGateNote', currentPanel);
      if (gn) {
        const em = REGIME ? REGIME.emotion : null;
        const cold = em ? /冰点|退潮|偏冷/.test(em) : false;
        gn.textContent = `门槛校验：regime ${em || '—'} → 单笔上限 ${cold ? '10%' : '20%'}；未通过时给出原因而非静默禁用。`;
      }
      renderDualTrack(DT, DT_HELPERS);
      renderSimOrders(RECO, SIM_HELPERS);
      renderPositions();
      renderAccount();
    }).catch(() => {
      if (settled) return;
      settled = true; clearTimeout(timeout); loadTimer = null;
      setNote('模拟盘数据加载失败');
    });
  }

  function teardown() {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    if (tableApi && typeof tableApi.destroy === 'function') { tableApi.destroy(); tableApi = null; }
    ACCOUNT = null; REGIME = null; window.__sPpBudget = null;
    DT = null; DT_HELPERS = null;
    RECO = null; SIM_HELPERS = null;
    currentPanel = null;
  }

  function render(panel, opts) {
    if (!panel) return;
    teardown();
    if (!enabled()) {
      panel.innerHTML = '<h2 class="s-ph-title">工作台 · 策略实证 · 双轨账本</h2>'
        + '<p class="s-ph-desc">双轨实证视图已回退（flag paperV2=false），研报原节点未改动。</p>';
      return;
    }
    let host = panel.querySelector('.s-page-paper');
    if (!host) { host = shell(); panel.innerHTML = ''; panel.appendChild(host); }
    const gate = $('#sPpGateBtn', panel);
    if (gate) gate.addEventListener('click', openGateDrawer);
    const prev = $('#sPpPreview', panel);
    if (prev) prev.addEventListener('click', previewOrder);
    load(panel);
    /* 【2026-12-02】选股页「填入下单」程序化切页：把代码写进本页快捷下单框。
     * 这是**只读工作台**：只预填代码并给可见反馈，绝不代提交委托；完整下单区
     * 仍在研报视图 #poCode（paper_ui.js 的 fillPickToOrder 链路）。 */
    const fillCode = opts && opts.fillCode ? String(opts.fillCode) : '';
    if (/^\d{6}$/.test(fillCode)) {
      /* 从选股页跳来时自动展开折叠的纸盘账户区，否则预填看不到。 */
      const fold = $('#sPpPaperFold', panel);
      if (fold) fold.open = true;
      const codeEl = $('#sPpCode', panel);
      const qtyEl = $('#sPpQty', panel);
      const out = $('#sPpPreviewOut', panel);
      if (codeEl) codeEl.value = fillCode;
      if (qtyEl) qtyEl.value = '100';
      if (out) out.textContent = '已从选股页带入代码 ' + fillCode + '（数量 100 股为占位，请自行核对）；'
        + '本页只读预览委托，不下单。完整下单区在研报视图。';
      try { codeEl && codeEl.focus(); } catch (_) {}
    }
  }

  S.registerPagePaper = () => {
    if (typeof S.registerPage === 'function') S.registerPage('模拟盘', render, teardown);
  };
  S.registerPagePaper();
  S.teardownPaper = teardown;
})(window.S = window.S || {});
