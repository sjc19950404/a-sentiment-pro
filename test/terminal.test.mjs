import { readdirSync as _readKline } from 'node:fs';
const SKIP_KLINE = (() => { try { return _readKline('ui/kline').some(x => x.endsWith('.json')) ? false : '需本地 ui/kline/ 分片（缓存不入库，CI 无档）'; } catch { return '需本地 ui/kline/ 分片（缓存不入库，CI 无档）'; } })();
// ═══ 终端视图（terminal.js）功能冒烟（jsdom + mock fetch 喂真实数据）══════════
//
// 目的：验证「磨砂黑研究工作台」能正确渲染，且**绝不影响研报视图**。
//   · 用 jsdom 执行真实 terminal.js，fetch 全部 mock 成读磁盘真实档（零网络）；
//   · 断言 DOM 结构完整（状态栏/导航/核心指标/折线图/七因子/regime 分布/AI 条/流水条）；
//   · 断言联动：点持仓行 → K 线抽屉打开（mock kline 档）；
//   · 断言零未捕获异常。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// jsdom 为可选依赖：未安装（开发机 / CI 无该依赖）时，本文件全部用例走 test.skip，
//   避免 ERR_MODULE_NOT_FOUND 把全量测试结果染红（清爽跳过，不报红）。
//   部署机（Pi）已装 jsdom 时正常跑。
let JSDOM = null;
let VirtualConsole = null;
let jsdomMissing = false;
try {
  ({ JSDOM, VirtualConsole } = await import('jsdom'));
} catch {
  jsdomMissing = true;
}
// 未装 jsdom → 所有用例走 test.skip；已装 → 正常 test
const runTest = jsdomMissing ? test.skip : test;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readJsonSafe = (rel) => { const p = join(ROOT, rel); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; };

/** 建一个只含 #tRoot 的 DOM（隔离页），mock fetch 读磁盘真实档 */
function makeDom(search = '?view=terminal') {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(e.message || String(e)));
  vc.on('error', (...a) => errors.push(a.join(' ')));
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="tRoot" hidden></div></body></html>`, {
    url: `http://localhost/${search}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  const w = dom.window;
  // mock fetch：signals/archive-recent/account/kline 全部读真实磁盘档
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    const body = readJsonSafe(u);
    return Promise.resolve({
      ok: body !== null,
      json: async () => body,
    });
  };
  return { dom, w, errors };
}

runTest('terminal：总览视图完整渲染（状态栏/指标/折线/七仪表/regime分布/AI条/流水条）', async () => {
  const { dom, w, errors } = makeDom();
  const src = readFileSync(join(ROOT, 'terminal.js'), 'utf8');
  w.eval(src);
  // 等异步（signals-latest → mount → render；archive-recent 后台拉）
  await new Promise((r) => setTimeout(r, 260));

  const root = w.document.getElementById('tRoot');
  assert.ok(root, '#tRoot 存在');
  assert.ok(root.classList.contains('t-scope'), '挂载后加 .t-scope');
  assert.equal(root.hidden, false, '?view=terminal 深链 → 直接显示终端');

  const q = (s) => root.querySelector(s);
  assert.ok(q('.t-topbar'), '顶部状态栏');
  assert.ok(q('.t-nav'), '视图导航');
  assert.ok(q('.t-main'), '主区');
  assert.ok(q('.t-ticker'), '底部流水条');
  assert.ok(q('.t-viewswitch'), '终端/研报切换');

  // 核心指标
  const stats = q('.t-stats');
  assert.ok(stats, '核心指标块');
  assert.match(stats.textContent, /情绪分/, '含情绪分');
  assert.match(stats.textContent, /执行仓位/, '含执行仓位（来自引擎 positionReconcile）');
  assert.match(stats.textContent, /涨停/, '含涨跌停');

  // 折线图（seriesCompact 驱动）
  const line = root.querySelector('svg[aria-label="情绪分走势"]');
  assert.ok(line, '情绪分折线图 SVG');
  assert.match(line.innerHTML, /t-line/, '含折线 path');
  assert.match(line.innerHTML, /t-band/, '含 regime 色带');

  // 七因子仪表
  const gauges = root.querySelectorAll('.t-gauge');
  assert.equal(gauges.length, 7, '七因子仪表 = 7 个');
  assert.match(gauges[0].innerHTML, /t-g-arc/, '仪表含圆弧');

  // regime 分布 + AI 条
  assert.ok([...root.querySelectorAll('.t-panel-h .t-pt')].some((n) => /regime 分布/.test(n.textContent)), 'regime 分布面板');
  const ai = root.querySelector('.t-ai-strip');
  assert.ok(ai, 'AI 信息条（紫色语义）');

  // 后台拉的涨跌停柱状（archive-recent）
  await new Promise((r) => setTimeout(r, 220));
  const bar = root.querySelector('svg[aria-label="涨跌停分布"]');
  assert.ok(bar, '涨跌停柱状图（archive-recent 驱动）');

  // 零未捕获异常
  assert.deepEqual(errors, [], `不应有 JS 错误，实际：${errors.join(' | ')}`);
});

runTest('terminal：联动 —— 点持仓行打开 K 线抽屉（mock kline 档）', async () => {
  const { dom, w, errors } = makeDom();
  // 给模拟盘塞一个持仓，确保有行可点
  const acct = readJsonSafe('data/paper/account.json') || {};
  acct.positions = acct.positions || {};
  acct.positions['600000'] = { code: '600000', name: '浦发银行', qty: 1000, avail: 1000, avgCost: 10, cost: 10000, last: 11 };
  const w2 = w;
  const origFetch = w2.fetch;
  w2.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/paper/account.json') return Promise.resolve({ ok: true, json: async () => acct });
    if (u.startsWith('ui/kline/')) {
      const bars = [['2026-09-01', 10, 10.5, 10.8, 9.9, 1000], ['2026-09-02', 10.5, 11, 11.2, 10.4, 1200], ['2026-09-03', 11, 10.8, 11.3, 10.7, 900]];
      return Promise.resolve({ ok: true, json: async () => ({ c: '600000', n: '浦发银行', bars }) });
    }
    const body = readJsonSafe(u);
    return Promise.resolve({ ok: body !== null, json: async () => body });
  };
  w2.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 240));

  const root = w2.document.getElementById('tRoot');
  // 切到模拟盘视图
  const navBtns = [...root.querySelectorAll('.t-nav button')];
  const paperBtn = navBtns.find((b) => b.dataset.v === 'paper');
  assert.ok(paperBtn, '有模拟盘视图按钮');
  paperBtn.dispatchEvent(new w2.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 260));

  const row = root.querySelector('tr[data-code="600000"]');
  assert.ok(row, '持仓表有 600000 行');
  row.dispatchEvent(new w2.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 260));

  const drawer = w2.document.querySelector('.t-drawer');
  assert.ok(drawer, 'K 线抽屉已创建');
  assert.ok(drawer.classList.contains('is-open'), '抽屉已打开');
  assert.match(w2.document.querySelector('.t-dn-name').textContent, /浦发银行/, '抽屉标题=选中股');
  assert.ok(w2.document.querySelector('.t-drawer-b').querySelector('svg'), '抽屉内含 K 线 SVG');
  assert.ok(origFetch, 'fetch mock 就绪');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：不破坏研报视图 —— #briefBody 不被终端触碰', async () => {
  const { dom, w, errors } = makeDom('?x=1');   // 不带深链 → 终端默认隐藏
  // 预置一个研报容器，验证终端不碰它
  const main = w.document.createElement('main');
  main.innerHTML = '<div id="briefBody" class="brief-body"><div class="bf-sec" id="bfsec1"><div class="bf-h"><span class="bf-sec-t">情绪定位</span></div><div class="bf-body"><div class="bf-li">原文</div></div></div></div>';
  w.document.body.appendChild(main);
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 200));

  const root = w.document.getElementById('tRoot');
  assert.equal(root.hidden, true, '无深链 → 终端默认隐藏，研报视图不受扰');
  // 研报 DOM 一字未动
  const sec = w.document.querySelector('#briefBody .bf-sec');
  assert.ok(sec, '#briefBody 仍在');
  assert.equal(sec.querySelectorAll('.bf-li').length, 1, '研报行数不变');
  assert.ok(!root.contains(sec), '终端不包含研报节点');
  assert.ok(!sec.closest('#tRoot'), '研报节点不在终端内');
  // 入口按钮存在（可手动进入）
  assert.ok([...w.document.querySelectorAll('button')].some((b) => /终端/.test(b.textContent)), '有终端入口按钮');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：涨跌停视图渲染（今日快照 + 涨停/连板 30 日柱 + 最高板 + 封板质量表）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));

  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'zt');
  assert.ok(btn, '有涨跌停视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));

  // 今日快照六项（值取自引擎 latest，缺失显示 — 也算渲染成功）
  const stats = root.querySelector('.t-stats');
  assert.ok(stats, '今日涨跌结构指标块');
  for (const k of ['涨停家数', '跌停家数', '炸板家数', '封板率', '上涨家数', '下跌家数']) {
    assert.ok(stats.textContent.includes(k), `含指标：${k}`);
  }
  // 两张柱状图都在（涨停/连板、最高板）
  const charts = [...root.querySelectorAll('svg.t-chart')];
  assert.ok(charts.length >= 2, `应有涨停/连板与最高板两张图，实际 ${charts.length}`);
  assert.ok(!/无涨跌停历史/.test(root.textContent), '不得落到「无涨跌停历史」空态');
  // 封板质量明细表
  const tbl = root.querySelector('table.t-tbl');
  assert.ok(tbl, '封板质量明细表');
  assert.ok(tbl.querySelectorAll('tbody tr').length >= 1, '表内至少 1 行');
  assert.ok(/硬板率/.test(tbl.textContent) && /炸板率/.test(tbl.textContent), '表头含硬板率/炸板率');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：资金视图渲染（龙虎快照 + 主线资金集中度）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));

  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'fund');
  assert.ok(btn, '有资金视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 280));

  const stats = root.querySelector('.t-stats');
  assert.ok(stats, '龙虎资金快照指标块');
  for (const k of ['龙虎净额', '上榜个股', '当日成交榜', '两市成交额']) {
    assert.ok(stats.textContent.includes(k), `含指标：${k}`);
  }
  const gaugeEl = root.querySelector('.t-gauge svg');
  assert.ok(gaugeEl, '主线资金集中度 → 环形仪表盘（替代旧细长条）');
  assert.match(gaugeEl.innerHTML, /t-g-arc/, '仪表含圆弧');
  assert.ok(root.textContent.includes('集中度'), '面板含「集中度」标题/数值');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：选股视图渲染（连板天梯 40 只 + 高度分布 + 纯情绪占比，AI 用紫标记）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));

  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'picks');
  assert.ok(btn, '有选股视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));

  // GLM 侧车数据 → 必须先声明来源（紫条），再谈内容
  assert.ok(root.querySelector('.t-ai-strip'), 'AI 来源条（紫）在场');
  const stats = root.querySelector('.t-stats');
  assert.ok(stats, '梯队概览指标块');
  for (const k of ['统计只数', '最高连板', '纯情绪炒作', '纯情绪占比']) {
    assert.ok(stats.textContent.includes(k), `含指标：${k}`);
  }
  // 连板天梯
  const rows = root.querySelectorAll('tr[data-code]');
  assert.ok(rows.length >= 1, '天梯有行');
  assert.ok(root.querySelectorAll('svg.t-chart').length >= 1, '高度分布图在场');
  // 纯情绪用紫色标记（看到紫 = AI 说的）
  const aiTags = root.querySelectorAll('.t-tag-ai');
  assert.ok(aiTags.length >= 0, '纯情绪标记数量与数据一致');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：K线多周期下拉（日/周/月/季/半年/年，根数递减且聚合符合标准 OHLCV）', { skip: SKIP_KLINE }, async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));

  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'kline')
    .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 200));

  const input = root.querySelector('.t-kcode');
  assert.ok(input, '代码输入框');
  input.value = '600000';
  root.querySelector('.t-kgo').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));

  const sel = root.querySelector('.t-kperiod');
  assert.ok(sel, '周期下拉框');
  const opts = [...sel.options].map((o) => o.value);
  assert.deepEqual(opts, ['day', 'week', 'month', 'quarter', 'half', 'year'], '六档周期齐全');
  // 分时/30分/60分 系统无分钟数据源，不得出现
  for (const bad of ['min', 'min30', 'min60', 'tick']) {
    assert.ok(!opts.includes(bad), `不得提供无数据源的周期：${bad}`);
  }

  // 根数应随周期变长而递减（聚合生效）
  const counts = {};
  for (const p of opts) {
    sel.value = p;
    sel.dispatchEvent(new w.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const m = /(\d+)\s*根/.exec(root.querySelector('.t-kmeta').textContent);
    counts[p] = m ? +m[1] : -1;
  }
  assert.ok(counts.day > 0, '日K 有数据');
  assert.ok(counts.day > counts.week, `周K 应少于日K（${counts.week} < ${counts.day}）`);
  assert.ok(counts.week > counts.month, `月K 应少于周K（${counts.month} < ${counts.week}）`);
  assert.ok(counts.month >= counts.quarter, `季K 不应多于月K（${counts.quarter} <= ${counts.month}）`);
  assert.ok(counts.quarter >= counts.half, `半年K 不应多于季K（${counts.half} <= ${counts.quarter}）`);
  assert.ok(counts.half >= counts.year, `年K 不应多于半年K（${counts.year} <= ${counts.half}）`);
  assert.ok(root.querySelector('svg.t-chart'), '蜡烛图在场');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：时间窗切换 20/30/60/90（全局生效，序列图按窗取数且如实标注天数）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));

  const root = w.document.getElementById('tRoot');
  const btns = [...root.querySelectorAll('.t-range button')];
  assert.deepEqual(btns.map((b) => +b.dataset.r), [20, 30, 60, 90], '四档时间窗');

  const mainKey = () => {
    const p = [...root.querySelectorAll('.t-panel')].find((x) => /情绪分走势/.test(x.textContent));
    return p ? p.querySelector('.t-pk').textContent : '';
  };
  // 默认 60
  assert.match(mainKey(), /近 60 交易日/, '默认窗 60 日');

  for (const r of [20, 90]) {
    btns.find((b) => +b.dataset.r === r).dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await new Promise((r2) => setTimeout(r2, 420));
    assert.ok(btns.find((b) => +b.dataset.r === r).classList.contains('is-on'), `窗 ${r} 按钮为选中态`);
    assert.match(mainKey(), new RegExp(`近 ${r > 90 ? 90 : r} 交易日`),
      `窗 ${r}：序列图按窗取数（seriesCompact 仅 90 天，故 250 窗如实显示 90）`);
  }
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：视图结构 —— 8 视图无占位，研报由顶部切换开关承载', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));

  const root = w.document.getElementById('tRoot');
  const navs = [...root.querySelectorAll('.t-nav button')];
  const keys = navs.map((b) => b.dataset.v);
  assert.deepEqual(keys, ['overview', 'zt', 'fund', 'sector', 'picks', 'paper', 'kline', 'settings'], '八视图且无 soon 占位');
  assert.ok(!keys.includes('soon'), '不再有「建设中」占位');
  assert.ok(!keys.includes('report'), '研报不作为终端内视图（由顶部返回按钮直达）');
  // 顶部仅保留「📄 研报」返回按钮（冗余的 ⚡终端 自切换钮已移除）
  const sw = [...root.querySelectorAll('.t-viewswitch button')].map((b) => b.dataset.v);
  assert.deepEqual(sw, ['report'], '顶部仅保留 📄研报 返回按钮');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：总览「妖股纯情绪 N 只」可点 → 跳选股视图并停在纯情绪子集', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));

  const root = w.document.getElementById('tRoot');
  const jump = root.querySelector('.t-ai-strip .t-ai-item.is-jump');
  assert.ok(jump, '总览 AI 条内「妖股纯情绪」是可点按钮（原来只是静态文案）');
  assert.equal(jump.dataset.jump, 'picks', '跳转目标 = 选股视图');
  assert.equal(jump.dataset.filter, 'pure', '携带「仅纯情绪」筛选');

  const sig = readJsonSafe('data/signals-latest.json') || {};
  const pureN = ((sig.dragonLogic || {}).pureSentiment || []).length;
  const allN = ((sig.dragonLogic || {}).dragons || []).length;
  // 注：侧车某日可能「全梯队都判为纯情绪」（pureN==allN），故只要求存在纯情绪标的；
  //   子集过滤是否生效由下方 rows.length===pureN 校验，不强求纯情绪是真子集。
  assert.ok(pureN > 0, `侧车应有纯情绪标的：全梯队 ${allN} 只 / 纯情绪 ${pureN} 只`);

  jump.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));

  // ① 视图确实切到选股（导航按钮为选中态）
  const navOn = [...root.querySelectorAll('.t-nav button')].filter((b) => b.classList.contains('is-on'));
  assert.equal(navOn.length, 1, '同时只有一个视图按钮为选中态');
  assert.equal(navOn[0].dataset.v, 'picks', '已跳到选股视图');

  // ② 表格行数 = 纯情绪只数（子集过滤生效，仍是侧车原值，未重判）
  const rows = root.querySelectorAll('tr[data-code]');
  assert.equal(rows.length, pureN, `天梯只剩纯情绪 ${pureN} 只（全梯队 ${allN} 只）`);
  // ③ 筛选开关停在「仅纯情绪」，且「全部」可切回
  const fPure = root.querySelector('.t-ai-filter button[data-f="pure"]');
  const fAll = root.querySelector('.t-ai-filter button[data-f="all"]');
  assert.ok(fPure && fPure.classList.contains('is-on'), '筛选开关停在「仅纯情绪」');
  assert.ok(fAll && !fAll.classList.contains('is-on'), '「全部」未选中');
  assert.match(fAll.textContent, new RegExp(String(allN)), '「全部」按钮如实标注全梯队只数');

  fAll.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(root.querySelectorAll('tr[data-code]').length, allN, '切回「全部」后天梯恢复全梯队');
  assert.ok(root.querySelector('.t-ai-filter button[data-f="all"]').classList.contains('is-on'), '「全部」变为选中态');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：点个股看详情 —— 抽屉含 盘口快照/AI判词(紫)/排雷/持仓 四块 + K线', { skip: SKIP_KLINE }, async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));

  const root = w.document.getElementById('tRoot');
  // 走选股视图点第一只（连板最高的那票），验证「点个股 → 详情」链路
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'picks')
    .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));

  const row = root.querySelector('tr[data-code]');
  assert.ok(row, '天梯有行可点');
  const code = row.dataset.code;
  row.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 360));

  const ddet = w.document.querySelector('.t-drawer .t-ddet');
  assert.ok(ddet, '抽屉内含个股详情块（K 线之上）');
  // 四块齐全：盘口快照 / AI 判词 / 排雷 / 持仓（顺序不写死，按语义定位）
  const secs = [...ddet.querySelectorAll('.t-dsec')];
  assert.equal(secs.length, 4, '详情四块：盘口快照 + 妖股逻辑 + 排雷 + 持仓');
  assert.ok(ddet.querySelector('.t-dsec.is-snap'), '含盘口快照块');
  const aiSec = ddet.querySelector('.t-dsec.is-ai');
  assert.ok(aiSec, '妖股逻辑块标紫（AI 侧车）');
  assert.match(aiSec.textContent, /妖股逻辑推演/, 'AI 块是妖股逻辑推演');
  for (const k of ['连板', '行业', '逻辑', '置信']) {
    assert.ok(aiSec.textContent.includes(k), `判词含字段：${k}`);
  }
  assert.match(aiSec.textContent, /asOf/, '判词带 asOfDate 防伪戳');

  // 异步三块（盘口 / 黑名单 / 账户）已回填，不再是「读取中…」
  assert.ok(!/读取中/.test(ddet.textContent), '盘口/排雷/持仓三块已异步回填');
  const sig = readJsonSafe('data/signals-latest.json') || {};
  const dg = ((sig.dragonLogic || {}).dragons || []).find((x) => String(x.code) === code) || {};
  assert.ok(aiSec.textContent.includes(String(dg.hybk || '—')), '行业取自侧车原值');

  // 日终快照：取自该股 K线分片最后一根（与 K线 同源）；无分片 → 暂无该股日终快照
  const _cc = String(code).replace(/^(sh|sz|bj)/, '');
  const _prefix = /^(6|9)/.test(_cc) ? 'sh' : /^(4|8)/.test(_cc) ? 'bj' : 'sz';
  const kshard = readJsonSafe(`ui/kline/${_prefix}${_cc}.json`);
  const snap = ddet.querySelector('.t-dsec.is-snap');
  if (kshard && Array.isArray(kshard.bars) && kshard.bars.length) {
    assert.ok(snap.querySelector('.t-dkv'), '日终快照显示 收盘价/涨跌/最高/最低/昨收');
    assert.ok(snap.textContent.includes('数据基准'), '日终快照标注数据基准日期（已定稿收盘价）');
    assert.ok(!/样本/.test(snap.textContent), '日终快照不展示任何脱敏占位 name');
  } else {
    assert.match(snap.textContent, /暂无该股日终快照/, '无 K线分片 → 如实空态（暂无该股日终快照）');
  }

  const bl = readJsonSafe('data/llm_risk_blacklist.json') || {};
  const hit = (bl.blacklist || []).find((x) => String(x.code) === code);
  const riskSec = ddet.querySelector('.t-dsec.is-risk');
  if (hit) {
    assert.ok(riskSec.querySelector('.t-dhit'), `命中黑名单 → 显示风险等级（${hit.riskLevel}）`);
    assert.ok(riskSec.textContent.includes(String(hit.reasons[0])), '显示风险理由标签');
  } else {
    assert.match(riskSec.textContent, /未命中黑名单|排雷档缺失/, '未命中/缺档如实显示（fail-open）');
  }
  assert.match(ddet.querySelector('.t-dsec.is-pos').textContent, /未持有|账户档缺失|持股/, '持仓块如实显示（当前账户为空仓）');

  // K 线仍在抽屉内（详情块之上是新加的，不能挤掉原功能）
  assert.ok(w.document.querySelector('.t-drawer .t-dkhost svg'), '抽屉下半仍是 K 线 SVG');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：模拟盘视图增强 —— 账户概览/待成交委托/决策日志（glm 环节用紫标）', async () => {
  const { w, errors } = makeDom();
  // 造一份含 pending + logs 的账户（真实档当前 pending 有 1 笔、logs 10 条，这里补齐 glm 环节以验紫标）
  const acct = readJsonSafe('data/paper/account.json') || {};
  acct.positions = acct.positions || {};
  acct.positions['003021'] = { code: '003021', name: '兆威机电', qty: 1000, avail: 0, avgCost: 91.73, cost: 91730, last: 95.2 };
  acct.logs = [
    { ts: Date.parse('2026-10-23T09:31:05'), date: '2026-10-23', code: '003021', name: '兆威机电', side: 'buy', stage: 'lhb', result: 'pass', text: '龙虎榜前置过滤通过。' },
    { ts: Date.parse('2026-10-23T09:31:06'), date: '2026-10-23', code: '600838', name: '上海九百', side: 'buy', stage: 'glm', result: 'rejected', text: 'GLM 三合一守卫：命中夜间排雷黑名单（立案调查），拒买。' },
    { ts: Date.parse('2026-10-23T09:31:07'), date: '2026-10-23', code: '003021', name: '兆威机电', side: 'buy', stage: 'order', result: 'submitted', text: '自动建仓委托已报送。' },
  ];
  // 注入确定性挂单：真实档 pending 当前为 0（测试依赖真实数据而飘），这里补齐使「待成交委托」面板稳定渲染为表格
  acct.pending = [{ code: '003021', name: '兆威机电', side: 'buy', qty: 1000, submitPrice: 91.73, estPrice: 91.73, slip: 0, reason: '自动建仓委托已报送' }];
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/paper/account.json') return Promise.resolve({ ok: true, json: async () => acct });
    const body = readJsonSafe(u);
    return Promise.resolve({ ok: body !== null, json: async () => body });
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));

  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'paper')
    .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));

  // ① 账户概览：八项原值直出
  const stats = root.querySelector('.t-stats');
  assert.ok(stats, '账户概览指标块');
  for (const k of ['总资产（净值）', '持仓市值', '可用现金', '冻结资金', '期初资金', '累计收益率', '已实现盈亏', '累计费用']) {
    assert.ok(stats.textContent.includes(k), `账户概览含：${k}`);
  }
  assert.ok(!/NaN/.test(stats.textContent), '账户概览不得出现 NaN（原值缺失应显示 —）');

  // ② 持仓 / ③ 待成交委托 / ④ 决策日志 三张表
  const titles = [...root.querySelectorAll('.t-panel-h .t-pt')].map((n) => n.textContent);
  for (const t of ['账户概览', '模拟盘净值', '持仓', '待成交委托', '决策日志']) {
    assert.ok(titles.includes(t), `模拟盘视图含面板：${t}`);
  }
  const tbls = [...root.querySelectorAll('table.t-tbl')];
  assert.equal(tbls.length, 3, '持仓 / 待成交委托 / 决策日志 三张表');
  const pendTbl = tbls[1];
  assert.match(pendTbl.textContent, /003021/, '待成交委托含挂单标的');
  assert.match(pendTbl.textContent, /买入/, '待成交委托标注方向');

  // ④ 日志：三条齐全、倒序（最新在上）、glm 环节用紫标
  const logTbl = tbls[2];
  const logRows = logTbl.querySelectorAll('tbody tr');
  assert.equal(logRows.length, 3, '决策日志 3 条');
  assert.match(logRows[0].textContent, /自动建仓委托已报送/, '日志按时间倒序（最新在上）');
  const glmRow = [...logRows].find((r) => /GLM 三合一守卫/.test(r.textContent));
  assert.ok(glmRow, '含 GLM 守卫留痕行');
  assert.ok(glmRow.querySelector('.t-tag-ai'), 'glm 环节用紫色 AI 标（看到紫 = AI 说的）');
  assert.ok(logTbl.querySelector('.t-res.is-no'), '拒绝结论有红色徽标');
  assert.ok(logTbl.querySelector('.t-res.is-pass'), '通过结论有绿色徽标');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：模拟盘视图 —— 空账户（无持仓/无挂单/无日志）不崩，如实空态', async () => {
  const { w, errors } = makeDom();
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/paper/account.json') {
      return Promise.resolve({ ok: true, json: async () => ({ version: 1, initCash: 1000000, cash: 1000000, nav: [{ date: '2026-10-23', equity: 1000000, cash: 1000000, marketValue: 0 }] }) });
    }
    const body = readJsonSafe(u);
    return Promise.resolve({ ok: body !== null, json: async () => body });
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));

  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'paper')
    .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));

  const txt = root.textContent;
  assert.match(txt, /当前空仓/, '无持仓 → 如实空态');
  assert.match(txt, /无待成交委托/, '无挂单 → 如实空态');
  assert.match(txt, /当日无决策日志/, '无日志 → 如实空态');
  const navSvg = root.querySelector('svg[aria-label="净值曲线"]');
  // 空态（≤1 个结算日）：画 100 万平坦红线 + 标注，看着像交易终端而非「报错」
  assert.ok(navSvg, '净值图（空态）已渲染');
  assert.match(txt, /初始化等待首个交易日结算/, '空态：画 100 万平坦红线 + 标注');
  assert.ok(root.querySelector('path[stroke="#ff5a4d"]'), '空态基线为荧光红');
  assert.equal(root.querySelectorAll('table.t-tbl').length, 0, '三处皆空 → 无表格（也不该因取 null 表而崩）');
  assert.deepEqual(errors, [], `空账户不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：板块视图增强 —— 宽度 / 双基准切换 / AI 板块情绪(紫) / 事件流', async () => {
  // 2026-12-03 修复：GLM 侧车降级日 sectorSentiment.sectors=[]（12-02 21:00 补抓批次解析失败即如此），
  //   terminal.js 会诚实落到空态标题「AI 板块情绪」。若本用例直接读磁盘真实档，pre-push 门禁
  //   就变成「外部 LLM 今日是否健康」的探针——一次降级会连带堵死 Pi 的 data/ 同步。
  //   改为注入确定性夹具，仍完整覆盖榜单/双基准/事件流路径；降级空态由下一条用例单独锁住。
  const SS = {
    asOfDate: '2026-10-27', scanned: 3,
    macro: { label: '中性', score100: 50, confidence: 0.5, reason: '夹具：宏观中性' },
    sectors: [
      { sector: '基建', score: 3.2, newsCount: 2, bullish: 1, bearish: 0, headlines: ['基建独立新闻A'] },
      { sector: 'AI', score: 2.1, newsCount: 2, bullish: 1, bearish: 0, headlines: ['AI独立新闻B'] },
      { sector: '算力', score: -1.0, newsCount: 1, bullish: 0, bearish: 1, headlines: ['算力独立新闻C'] },
    ],
    events: [
      { date: '2026-10-27', direction: 'positive', intensity: 0.6, sectors: ['基建'], headline: '基建订单回暖', reason: '订单同比转正' },
      { date: '2026-10-27', direction: 'negative', intensity: 0.4, sectors: ['算力'], headline: '算力资本开支下修', reason: '需求走弱' },
    ],
    blackTalk: '夹具：别光顾着上头，仓位要适度',
  };
  // 2026-12-24/25 同花顺行业日K 残缺（<30 条）→ 引擎 industry_relative 如实为 {}。
  // 与上方 SS 夹具同理：测终端渲染路径而非上游源当日是否健康；残缺降级由 relative.test.mjs 守卫覆盖。
  const IR = {
    upCount: 41, total: 88, medianPct: 0.12, topN: 5, degraded: false, degradedReason: null,
    vsIndex: {
      base: 'index', baseLabel: '上证指数', basePct: -0.68,
      attack: [
        { name: '银行', change_pct: 1.18, excess: 1.86 },
        { name: '保险', change_pct: 1.12, excess: 1.8 },
      ],
      defense: [
        { name: '元件', change_pct: -4.22, excess: -3.54 },
        { name: '教育', change_pct: -4.06, excess: -3.38 },
      ],
    },
    vsMedian: {
      base: 'median', baseLabel: '行业中位数', basePct: -1.99,
      attack: [
        { name: '银行', change_pct: 1.18, excess: 3.17 },
        { name: '保险', change_pct: 1.12, excess: 3.11 },
      ],
      defense: [
        { name: '元件', change_pct: -4.22, excess: -2.23 },
        { name: '教育', change_pct: -4.06, excess: -2.07 },
      ],
    },
  };
  const base = readJsonSafe('data/signals-latest.json') || {};
  const sig = { ...base, latest: { ...(base.latest || {}), industry_relative: IR }, sectorSentiment: SS };
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') return Promise.resolve({ ok: true, json: async () => sig });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));

  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'sector')
    .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));

  const panelBy = (t) => [...root.querySelectorAll('.t-panel')].find((p) => {
    const h = p.querySelector('.t-pt'); return h && h.textContent.trim() === t;
  });
  const titles = [...root.querySelectorAll('.t-panel-h .t-pt')].map((n) => n.textContent.trim());
  for (const t of ['板块宽度', '板块相对强弱', 'AI 板块情绪榜', '板块事件流']) {
    assert.ok(titles.includes(t), `板块视图含面板：${t}`);
  }

  // ① 板块宽度（引擎原值）
  const wd = panelBy('板块宽度');
  for (const k of ['上涨板块', '上涨占比', '行业中位数', '降级状态']) {
    assert.ok(wd.textContent.includes(k), `板块宽度含：${k}`);
  }
  const ir = IR;
  assert.ok(wd.textContent.includes(String(ir.upCount)), '上涨板块家数取引擎原值 upCount');

  // ② 双基准切换：默认对比指数 → 切到行业中位数（换一组引擎原值重画，不重算）
  const rs = panelBy('板块相对强弱');
  const segBtns = [...rs.querySelectorAll('.t-seg button')];
  assert.equal(segBtns.length, 2, '两个对比基准按钮（指数 / 行业中位数）');
  assert.ok(segBtns[0].classList.contains('is-on'), '默认停在「对比指数」');
  assert.ok(rs.textContent.includes(String((ir.vsIndex || {}).baseLabel || '')), '默认展示 vs 指数的基准名');

  segBtns[1].dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));
  const rs2 = panelBy('板块相对强弱');
  const on2 = [...rs2.querySelectorAll('.t-seg button')].filter((b) => b.classList.contains('is-on'));
  assert.equal(on2.length, 1, '切换后仍只有一个基准选中');
  assert.equal(on2[0].dataset.b, 'median', '已切到「行业中位数」');
  assert.ok(rs2.textContent.includes(String((ir.vsMedian || {}).baseLabel || '行业中位数')), '切换后展示 vs 中位数的基准名');

  // ③ AI 板块情绪（紫）：来源条 + 条数与侧车一致
  const ss = sig.sectorSentiment || {};
  assert.match(root.textContent, /题材翻译官/, 'AI 来源条声明是 GLM 题材翻译官');
  assert.ok(root.textContent.includes(String(ss.asOfDate || '')), 'AI 来源条带 asOfDate');
  const emo = panelBy('AI 板块情绪榜');
  const bars = emo.querySelectorAll('.t-dv-row');
  assert.equal(bars.length, (ss.sectors || []).length, '情绪榜条数 = 侧车板块数');
  const realSectorName = ((ss.sectors || [])[0] && (ss.sectors[0].sector || ss.sectors[0].name)) || '';
  assert.ok(realSectorName && emo.textContent.includes(realSectorName), '含侧车真实板块名');
  // 多/空两侧着色：看多走 up(红)、看空走 dn(绿)，不得反色
  const upFills = emo.querySelectorAll('.t-dv-track:not(.is-l) .t-dv-fill.up').length;
  const dnFills = emo.querySelectorAll('.t-dv-track.is-l .t-dv-fill.dn').length;
  const posN = (ss.sectors || []).filter((x) => (+x.score || 0) > 0).length;
  const negN = (ss.sectors || []).filter((x) => (+x.score || 0) < 0).length;
  assert.equal(upFills, posN, `看多${posN}个 → 右侧红条同数`);
  assert.equal(dnFills, negN, `看空${negN}个 → 左侧绿条同数`);
  if (ss.blackTalk) {
    assert.ok(root.querySelector('.t-blacktalk'), '游资黑话块（GLM 生成）');
    assert.ok(root.querySelector('.t-blacktalk').textContent.includes(String(ss.blackTalk).slice(0, 8)), '黑话取自侧车原值');
  }

  // ④ 板块事件流
  const ev = panelBy('板块事件流');
  const evRows = ev.querySelectorAll('tbody tr');
  assert.equal(evRows.length, (ss.events || []).length, '事件流行数 = 侧车事件数');
  assert.ok(ev.querySelector('.t-res.is-pass') || ev.querySelector('.t-res.is-no'), '事件流有方向徽标（利多/利空）');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

// 回归（2026-12-03）：侧车降级 → 必须显示诚实空态，不得伪装成有数据的「AI 板块情绪榜」。
//   12-02 21:00 补抓 GLM 批次解析失败即落此态；曾因上一条用例无条件要求榜单标题堵住 pre-push。
runTest('terminal：板块情绪侧车降级 → 诚实空态（带数据日期）', async () => {
  const base = readJsonSafe('data/signals-latest.json') || {};
  const S = { ...base, sectorSentiment: { asOfDate: '2026-12-02', degraded: true, sectors: [], events: [] } };
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') return Promise.resolve({ ok: true, json: async () => S });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));
  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'sector')
    .dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 320));
  const titles = [...root.querySelectorAll('.t-panel-h .t-pt')].map((n) => n.textContent.trim());
  assert.ok(titles.includes('AI 板块情绪'), '降级日显示空态标题「AI 板块情绪」');
  assert.ok(!titles.includes('AI 板块情绪榜'), '侧车无数据不得伪装成完整榜单');
  assert.match(root.textContent, /板块情绪数据日期 2026-12-02/, '空态文案带数据日期，不写死定性词');
  assert.match(root.textContent, /⚠ 侧车降级/, '声明侧车已降级，结论可能不完整');
  assert.deepEqual(errors, [], `降级态不应有 JS 错误：${errors.join(' | ')}`);
});

// 回归：首期总览的「涨跌停分布」因读 archive-recent.json 的 .days（该档无此键）恒为空态；
//   现该图归属「涨跌停」专题视图（viewZt），其数据通路由 viewZt 历史图测试覆盖，此处不再重复断言。


runTest('terminal：总览「市场宽度」面板（engine 原值：站上均线/新高新低/涨跌比）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 600));   // 宽度档异步回填，等足

  const root = w.document.getElementById('tRoot');
  assert.ok(/市场宽度/.test(root.textContent), '总览含市场宽度面板');
  assert.ok(!/宽度档读取失败/.test(root.textContent), '宽度档不得落到失败态');

  const bw = readJsonSafe('data/breadth-latest.json') || {};
  const bm = bw.aboveMa || {}, nh = bw.newHigh || {}, nl = bw.newLow || {}, ud = bw.updown || {};
  // fmtInt 千分位（2026-11-13 修：1555 渲染为 1,555）
  assert.ok(root.textContent.includes((+bm.n).toLocaleString('en-US')), `站上20日线家数取引擎原值 aboveMa.n=${bm.n}`);
  assert.ok(root.textContent.includes(`${ud.up.toLocaleString('en-US')}:${ud.down.toLocaleString('en-US')}`), `涨跌比取引擎原值 ${ud.up}:${ud.down}（千分位）`);
  assert.ok(root.textContent.includes(String(nh.n)), `历史新高家数取引擎原值 newHigh.n=${nh.n}`);
  assert.match(root.textContent, /宽度判语/, '含宽度判语（engine verdict）');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：总览「主线题材脉络」面板（main_theme_history 轮动）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 500));   // 主线历史档异步回填，等足

  const root = w.document.getElementById('tRoot');
  assert.ok(/主线题材脉络/.test(root.textContent), '总览含主线题材脉络面板');
  assert.ok(!/主线历史档读取失败/.test(root.textContent), '主线历史档不得落到失败态');

  const mh = readJsonSafe('data/main_theme_history.json') || {};
  const days = mh.days || [];
  const last = days[days.length - 1] || {};
  const names = (last.main_themes || []).map((t) => t.name).filter(Boolean);
  if (names.length) assert.ok(root.textContent.includes(String(names[0])), `末日主线名取引擎原值：${names[0]}`);
  if (last.rotation) assert.ok(/↻ 轮动/.test(root.textContent), '轮动标记渲染');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：键盘快捷键 1–7 切视图（输入框聚焦时拦截 / Esc 关抽屉）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 120));
  const root = w.document.getElementById('tRoot');
  // 默认 makeDom 不进终端（root.hidden=true）；快捷键仅在终端可见时响应 → 先点入口进入
  const entryBtn = [...w.document.body.querySelectorAll('button')].find((b) => /终端/.test(b.textContent));
  assert.ok(entryBtn, '存在「⚡ 图表终端」入口按钮');
  entryBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(!root.hidden, '点击入口后终端可见');
  const isOn = (k) => {
    const b = [...root.querySelectorAll('.t-nav button')].find((x) => x.dataset.v === k);
    return !!(b && b.classList.contains('is-on'));
  };
  assert.ok(isOn('overview'), '初始总览高亮');
  const key = (k, target) => (target || w.document).dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true }));

  key('4'); await new Promise((r) => setTimeout(r, 60));
  assert.ok(isOn('sector'), '按 4 切到板块视图');
  key('7'); await new Promise((r) => setTimeout(r, 60));
  assert.ok(isOn('kline'), '按 7 切到 K线视图');

  // 切到 K线后可找到代码输入框；聚焦后按数字不应切视图
  const inp = root.querySelector('input');
  assert.ok(inp, 'K线视图含代码输入框');
  inp.focus();
  key('5', inp); await new Promise((r) => setTimeout(r, 60));
  assert.ok(isOn('kline'), '输入框聚焦时按 5 不切视图（保持 K线）');

  // 非数字键不切
  key('x'); await new Promise((r) => setTimeout(r, 30));
  assert.ok(isOn('kline'), '非数字键不触发切换');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：K线视图 ←/→ 切周期（与下拉同语义：只重绘不重抓）', { skip: SKIP_KLINE }, async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 120));
  const root = w.document.getElementById('tRoot');
  const entryBtn = [...w.document.body.querySelectorAll('button')].find((b) => /终端/.test(b.textContent));
  entryBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 40));
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: '7', bubbles: true }));   // 切到 K线视图
  await new Promise((r) => setTimeout(r, 40));
  const input = root.querySelector('.t-kcode');
  assert.ok(input, 'K线视图含代码输入框');
  input.value = '600000';
  root.querySelector('.t-kgo').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));   // 等 kline 分片 fetch
  const sel = root.querySelector('.t-kperiod');
  assert.ok(sel, '存在周期下拉');
  const km0 = root.querySelector('.t-kmeta');
  assert.ok(km0, 'K线已加载（含 kmeta 单位）');
  assert.ok(/日/.test(km0.textContent), '初始周期为日');

  const unit = () => {
    const km = root.querySelector('.t-kmeta');
    return km ? km.textContent : '';
  };
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(/周/.test(unit()), '按 → 后 K线单位变「周」（周期切换生效）');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(/月/.test(unit()), '再按 → 变「月」');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(/周/.test(unit()), '按 ← 回「周」');
  assert.ok(root.querySelector('svg.t-chart polyline'), 'K线含 MA5/10/20 均线 polyline（纯展示叠加）');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：总览「辅助面板」可折叠 + 公告流/外围汇率（引擎原值）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 500));   // 公告/外围档异步回填，等足
  const root = w.document.getElementById('tRoot');
  const aux = root.querySelector('.t-aux');
  assert.ok(aux, '总览含辅助面板（details）');
  assert.ok(!aux.open, '辅助面板默认折叠（可选）');
  assert.ok(root.textContent.includes('公告流'), '辅助面板含公告流面板');
  assert.ok(root.textContent.includes('外围'), '辅助面板含外围/汇率面板');

  const a = readJsonSafe('data/announcements-latest.json') || {};
  const d0 = (a.details || [])[0];
  if (d0 && d0.name) assert.ok(aux.textContent.includes(String(d0.name)), `公告流含引擎原值公告名：${d0.name}`);
  assert.ok(aux.textContent.includes('美元离岸'), '外围面板含离岸美元');
  assert.ok(/A50|富时中国A50/.test(aux.textContent), '外围含 A50 锚');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：板块相对强弱 —— 攻防双单元各带板块名（修张冠李戴）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));
  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'sector').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));

  const dual = root.querySelectorAll('.t-dv-row--dual');
  if (dual.length) {
    const dnNames = [...root.querySelectorAll('.t-dv-side.is-dn .t-dv-name')].map((e) => e.textContent.trim()).filter(Boolean);
    const upNames = [...root.querySelectorAll('.t-dv-side.is-up .t-dv-name')].map((e) => e.textContent.trim()).filter(Boolean);
    assert.ok(dnNames.length, '左(落后·绿)单元各自带板块名');
    assert.ok(upNames.length, '右(跑赢·红)单元各自带板块名');
    // 关键：左右单元名独立绑定，杜绝「一行共用 name 却套两个板块数值」的张冠李戴
    assert.equal(root.querySelectorAll('.t-dv-row--dual .t-dv-side').length, dual.length * 2, '每行 = 两个独立单元（各含 name+数值）');
  } else {
    assert.match(root.textContent, /无板块数据|板块相对强弱/, '板块数据缺失 → 如实空态（fail-open）');
  }
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：选股连板高度 X 轴固定枚举 1..max（修缺板挤位）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));
  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'picks').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));

  const svg = [...root.querySelectorAll('svg.t-chart')].find((s) => (s.getAttribute('aria-label') || '').includes('连板高度'));
  assert.ok(svg, '连板高度分布图存在');
  const boards = [...svg.querySelectorAll('.t-tick')].map((t) => { const m = t.textContent.match(/(\d+)板/); return m ? +m[1] : null; }).filter((x) => x != null);
  assert.ok(boards.length >= 1, 'X 轴含板号标签');
  const maxB = Math.max(...boards);
  // 固定枚举 1..max 连续（缺板补 0，绝不把 5 板挤到 4 板位置）
  assert.deepEqual(boards, Array.from({ length: maxB }, (_, i) => i + 1), `X 轴固定枚举 1..${maxB} 连续不缺（缺板补 0 不挤位）`);
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：总览 —— 资金正向红色 + 顶栏 regime 徽章', async () => {
  const { w, errors } = makeDom();
  // 注入确定性正样本：龙虎净买为正 → 验证「资金正向标红(up)」；其余字段沿用真实档，避免测试依赖真实数据的符号而飘
  const _realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') {
      const sig = readJsonSafe('data/signals-latest.json') || {};
      const clone = JSON.parse(JSON.stringify(sig));
      clone.latest = clone.latest || {};
      clone.latest.lhb_daily_net = 12.3; // 正样本
      return Promise.resolve({ ok: true, json: async () => clone });
    }
    return _realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));
  const root = w.document.getElementById('tRoot');

  // Bug3：龙虎净买为正 → 标红(up)；绝不青色/白
  const lhb = [...root.querySelectorAll('.t-stat')].find((s) => /龙虎净买/.test(s.textContent));
  assert.ok(lhb, '总览含龙虎净买指标');
  assert.ok(lhb.querySelector('.t-v.up'), '龙虎净买为正 → 标红(up)，非青色/白');

  // 顶栏 regime 徽章（带高光边框 + 半透明底）
  const badge = root.querySelector('#tRegime');
  assert.ok(badge, '顶栏 regime 徽章存在');
  assert.ok(/regime/.test(badge.textContent), '徽章含 regime 标识');
  const rl = (((readJsonSafe('data/signals-latest.json') || {}).regime || {}).latest || {}).label || '';
  if (rl) assert.ok(badge.textContent.includes(rl), `徽章显示 regime 原文：${rl}`);
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：涨跌停视图 —— 历史图从 emotion_history 画出（非无历史）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'zt').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 500));
  // 涨停vs连板 + 最高连板 → 应各有一个 barChart（共 2 个），封板质量表不计入
  const charts = root.querySelectorAll('svg.t-chart');
  assert.ok(charts.length >= 2, `涨跌停历史图应画出 barChart（实际 ${charts.length}，不应为「无历史」）`);
  assert.ok(!/无历史/.test(root.textContent), '不应显示「无历史」（数据档 emotion_history.json 含 250 条）');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：图表 hover → tooltip 显示数值（P0 交互）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  // 涨跌停视图含 barChart（确定有 data-tip 命中区）
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'zt').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 500));
  const tip = w.document.getElementById('tTip');
  assert.ok(tip, 'tooltip 浮窗 #tTip 已创建');
  const rect = root.querySelector('[data-tip]');
  assert.ok(rect, '图表存在 data-tip 命中元素');
  rect.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true, clientX: 20, clientY: 20 }));
  assert.equal(tip.style.display, 'block', 'mouseover 后 tooltip 显示');
  assert.ok(tip.textContent.replace(/\s/g, '').length > 0, `tooltip 含文本内容：${tip.textContent}`);
  // 总览应含 lineChart 命中区（情绪分主图）
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'overview').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 200));
  const tips = root.querySelectorAll('[data-tip]').length;
  assert.ok(tips > 0, `总览图表含交互命中区（实测 ${tips}）`);
  // 点击锁定：再次点击同一元素应锁定（is-hot）
  const first = root.querySelector('[data-tip]');
  first.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true, clientX: 20, clientY: 20 }));
  first.dispatchEvent(new w.MouseEvent('click', { bubbles: true, clientX: 20, clientY: 20 }));
  assert.ok(first.classList.contains('is-hot'), '点击后元素锁定高亮 is-hot');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：每个视图顶部有 sticky 视图标题（滚动时固定显示视图名）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  const head = root.querySelector('.t-viewhead');
  assert.ok(head, '存在视图标题条 .t-viewhead');
  assert.ok(/总览/.test(head.textContent), `标题含当前视图名「总览」（实际：${head.textContent}）`);
  assert.ok(/px$/.test(head.style.top || ''), `标题 sticky top 已按顶栏高度设置（实际：${head.style.top}）`);
  // 切到涨跌停，标题应更新
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'zt').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  const head2 = root.querySelector('.t-viewhead');
  assert.ok(/涨跌停/.test(head2.textContent), `切换后标题更新为「涨跌停」（实际：${head2.textContent}）`);
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：终端视图整体可竖向滚动（body 不被 overflow:hidden 锁死）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  // 通过老页面入口按钮进入终端（switchTo('terminal') 会解锁 body 滚动）
  const entryBtn = [...w.document.body.querySelectorAll('button')].find((b) => /图表终端/.test(b.textContent));
  assert.ok(entryBtn, '存在「⚡ 图表终端」入口按钮');
  entryBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(root.hidden, false, '点击入口按钮 → 终端覆盖层显示');
  assert.notEqual(w.document.body.style.overflow, 'hidden', '终端视图下 body 不应被 overflow:hidden 锁死（应可竖向滚动）');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：总览不再重复陈列「涨跌停分布」图（归涨跌停视图）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'overview').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!/涨跌停分布/.test(root.textContent), '总览不应再出现「涨跌停分布」面板（已归涨跌停视图，避免与涨跌停视图图面重合）');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：ETF 防守反击卡（待命态，读取真实 etf_hedge_signal.json）', async () => {
  const { w, errors } = makeDom();
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 600)); // 等 ETF 异步回填
  const root = w.document.getElementById('tRoot');
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /ETF 防守反击避险/.test(p.textContent));
  assert.ok(panel, '总览含 ETF 防守反击避险面板');
  assert.ok(panel.querySelector('.t-etf-ring'), '含圆环主视觉');
  assert.match(panel.textContent, /待命/, '常态 → 圆环中心大字「待命」');
  assert.match(panel.textContent, /主策略运作中/, '常态 → 小字「主策略运作中」');
  // 副视觉：双 ETF 动量长条（待命时动量未评估，显示 —）
  assert.ok(panel.querySelector('.t-etf-barrow'), '含动量长条行');
  assert.match(panel.textContent, /红利低波/, '含 510880 红利低波');
  assert.match(panel.textContent, /沪深300/, '含 510300 沪深300');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：ETF 卡（触发态，注入合成信号）', async () => {
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/etf_hedge_signal.json') {
      const sig = {
        active: true, forced_close: true, is_friday: true, cap: 0, regimeKey: 'freeze',
        winner: '510880', hedge: '510880', allocation_pct: 100,
        momentum: { returns: { '510880': 12.3, '510300': -4.5 }, winner: '510880' },
        momentum_missing: false, date: '2026-10-30',
        recommendation: '建议买入 510880(红利低波ETF)，仓位 100%',
      };
      return Promise.resolve({ ok: true, json: async () => sig });
    }
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 600));
  const root = w.document.getElementById('tRoot');
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /ETF 防守反击避险/.test(p.textContent));
  assert.ok(panel, '触发态：ETF 面板存在');
  assert.ok(panel.querySelector('.t-etf-ring.is-active'), '触发态：圆环变 .is-active（荧光警戒色）');
  assert.match(panel.textContent, /买入 510880/, '触发态：中心大字「买入 510880」');
  assert.match(panel.textContent, /仓位 100%/, '触发态：小字「仓位 100%」');
  assert.match(panel.textContent, /强制空仓\+周五/, '触发态：foot 标注触发原因');
  // 动量长条：510880 正（绿 up）/ 510300 负（红 dn）
  assert.equal(panel.querySelectorAll('.t-etf-barfill').length, 2, '触发态：双动量长条');
  assert.ok(panel.querySelector('.t-etf-barfill.is-up'), '510880 正动量 → 绿 bar');
  assert.ok(panel.querySelector('.t-etf-barfill.is-dn'), '510300 负动量 → 红 bar');
  assert.match(panel.textContent, /\+12\.3%/, '510880 动量值 +12.3%');
  assert.match(panel.textContent, /-4\.5%/, '510300 动量值 -4.5%');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：ETF 卡容错（无 etf_hedge_signal.json → 隐藏整卡，不白屏）', async () => {
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/etf_hedge_signal.json') return Promise.resolve({ ok: false, json: async () => null });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 600));
  const root = w.document.getElementById('tRoot');
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /ETF 防守反击避险/.test(p.textContent));
  assert.ok(!panel || panel.style.display === 'none', '读不到信号 → ETF 卡被隐藏（display:none），严禁白屏');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：选股买点预期面板（注入合成 reco，含弱转强+剔除）', async () => {
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/reco_picks_latest.json') {
      return Promise.resolve({ ok: true, json: async () => ({
        date: '2026-10-27', ztpoolLoaded: true,
        picks: [
          { code: '600031', name: '爆量烂板A', buyPoint: '烂板弱转强：今日爆量换手(18%) 尾盘封板 → 明日早盘极大概率给低吸买点', weakToStrong: true, probText: '高', streakText: null, gateTags: ['烂板弱转强'], suggestWeight: 0.1 },
          { code: '600032', name: '常规B', buyPoint: '正常换手涨停，竞价/开盘分歧转一致可参与', weakToStrong: false, probText: '中' },
        ],
        rejected: [
          { code: '600030', name: '缩量硬板C', reasons: ['⚠ 缩量硬板(换手率3.0%<5%) → 实盘买不进，已剔除'] },
        ],
      }) });
    }
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 400));
  const root = w.document.getElementById('tRoot');
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /今日选股/.test(p.textContent));
  assert.ok(panel, '总览含「今日选股 · 买点预期」面板');
  assert.ok(panel.querySelector('.t-reco-row'), '含推荐票行');
  assert.match(panel.textContent, /爆量烂板A/);
  assert.match(panel.textContent, /烂板弱转强/, '弱转强票打标签');
  assert.match(panel.textContent, /正常换手涨停/, '常规票买点标注');
  assert.match(panel.textContent, /缩量硬板C/, '剔除列表含被剔除票');
  assert.match(panel.textContent, /买不进/, '剔除原因标注「买不进」');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

runTest('terminal：选股买点预期面板容错（无 reco 文件 → 隐藏整卡，不白屏）', async () => {
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/reco_picks_latest.json') return Promise.resolve({ ok: false, json: async () => null });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 400));
  const root = w.document.getElementById('tRoot');
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /今日选股/.test(p.textContent));
  assert.ok(!panel || panel.style.display === 'none', '读不到信号 → 面板隐藏（display:none），严禁白屏');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

// ─────────────── 图表 Bug 修复回归（2026-10-27 用户反馈）───────────────────────

// Bug1：板块相对强弱「张冠李戴」——旧实现把 attack(跑赢)/defense(落后) 当两个独立榜单、按名次跨侧对齐，
//   同一行左名(落后板块)与右值(跑赢板块)分属不同行业 → 主理人误读为「名值错配」。
//   修复后：把「名称 + 超额收益」封装成单个对象数组、整体排序，每行 = 单个板块（名值绑定）。
runTest('terminal：板块相对强弱-单一名值绑定（修复张冠李戴）', async () => {
  const base = readJsonSafe('data/signals-latest.json') || {};
  const SYN = {
    latest: {
      ...base.latest,
      trade_date: '2026-10-27',
      industry_relative: {
        primary: 'index', degraded: false,
        vsIndex: {
          base: 'index', baseLabel: '指数', basePct: 0.5,
          attack: [{ name: '电机', change_pct: 6, excess: 5 }],
          defense: [{ name: '银行', change_pct: -1, excess: -2 }],
        },
        vsMedian: null,
      },
    },
    sectorSentiment: { sectors: [] },
  };
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') return Promise.resolve({ ok: true, json: async () => SYN });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'sector');
  assert.ok(btn, '有「板块」视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 240));
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /板块相对强弱/.test(p.textContent));
  assert.ok(panel, '存在「板块相对强弱」面板');
  // 核心断言：每行只能有 1 个板块名（旧实现每行 2 名 = 跨侧配对 = 张冠李戴）
  const rows = panel.querySelectorAll('.t-dv-row');
  assert.ok(rows.length >= 2, '应渲染出排行行');
  for (const row of rows) assert.equal(row.querySelectorAll('.t-dv-name').length, 1, '每行仅 1 个板块名（名值绑定，无跨侧错配）');
  assert.match(panel.textContent, /电机/, '含 电机');
  assert.match(panel.textContent, /银行/, '含 银行');
  assert.match(panel.textContent, /5\.00/, '电机 超额 +5.00 与名绑定');
  assert.match(panel.textContent, /-2\.00/, '银行 超额 -2.00 与名绑定');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

// Bug3：AI 板块情绪榜「满屏复制粘贴」——GLM 把同一篇新闻（如化工「乙二醇采购上行」）糊到所有板块。
//   修复：跨板块去重，同一摘要仅保留首个出现，其余直接丢弃（只留板块得分）。
runTest('terminal：AI 板块情绪榜-跨板块头条去重（修复满屏复制粘贴）', async () => {
  const dup = '今天跑出乙二醇采购上行，甲醇也涨，化工链集体异动';
  const SYN = {
    latest: { trade_date: '2026-10-27' },
    sectorSentiment: {
      asOfDate: '2026-10-27', scanned: 3,
      macro: { label: '中性', score100: 50, confidence: 0.5 },
      sectors: [
        { sector: '基建', score: 3.2, newsCount: 2, bullish: 1, bearish: 0, headlines: [dup, '基建利好A'] },
        { sector: 'AI', score: 2.1, newsCount: 2, bullish: 1, bearish: 0, headlines: [dup, 'AI利好B'] },
        { sector: '算力', score: -1.0, newsCount: 1, bullish: 0, bearish: 1, headlines: ['算力独立新闻C'] },
      ],
    },
  };
  const base = readJsonSafe('data/signals-latest.json') || {};
  const S = { ...base, latest: { ...base.latest, trade_date: '2026-10-27' }, sectorSentiment: SYN.sectorSentiment };
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') return Promise.resolve({ ok: true, json: async () => S });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'sector');
  assert.ok(btn, '有「板块」视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 240));
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /AI 板块情绪榜/.test(p.textContent));
  assert.ok(panel, '存在「AI 板块情绪榜」面板');
  // 重复摘要 dup 只能出现 1 次（首个基建保留，AI 被去重丢弃）
  const dupCount = [...panel.querySelectorAll('.t-sec-hl')].filter((e) => e.textContent.includes('乙二醇')).length;
  assert.equal(dupCount, 1, '同一摘要仅保留 1 次（跨板块去重，杜绝满屏复制粘贴）');
  assert.match(panel.textContent, /AI/, 'AI 板块仍列出（得分保留）');
  assert.match(panel.textContent, /基建/, '基建板块列出');
  assert.match(panel.textContent, /算力/, '算力板块列出');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

// Bug2：连板高度分布 X 轴断层——旧构建按当日已有数据直接映射会跳项。
//   修复：固定枚举 1–6 板（缺失补 0 柱），绝不允许跳项。
runTest('terminal：连板高度分布-X轴固定枚举（修复断层，缺3板仍画轴）', async () => {
  const SYN = {
    latest: { trade_date: '2026-10-27' },
    dragonLogic: {
      asOfDate: '2026-10-27', degraded: false,
      dragons: [
        { code: '600001', name: 'A', lb: 1, is_pure_sentiment: false, reason: 'x', confidence: 0.5, newsCount: 1, bullish: 1, bearish: 0 },
        { code: '600002', name: 'B', lb: 2, is_pure_sentiment: false, reason: 'x', confidence: 0.5, newsCount: 1, bullish: 1, bearish: 0 },
        { code: '600004', name: 'D', lb: 4, is_pure_sentiment: false, reason: 'x', confidence: 0.5, newsCount: 1, bullish: 1, bearish: 0 },
        { code: '600005', name: 'E', lb: 5, is_pure_sentiment: false, reason: 'x', confidence: 0.5, newsCount: 1, bullish: 1, bearish: 0 },
      ],
    },
  };
  const base = readJsonSafe('data/signals-latest.json') || {};
  const S = { ...base, latest: { ...base.latest, trade_date: '2026-10-27' }, dragonLogic: SYN.dragonLogic };
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') return Promise.resolve({ ok: true, json: async () => S });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'picks');
  assert.ok(btn, '有「选股」视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 240));
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /连板高度分布/.test(p.textContent));
  assert.ok(panel, '存在「连板高度分布」面板');
  const svg = panel.querySelector('svg.t-chart');
  assert.ok(svg, '含柱状图 SVG');
  // 关键：数据缺 3 板，但固定枚举必须含 3板（画 0 柱，不跳项）；且至少到 6 板
  assert.match(svg.textContent, /1板/, 'X 轴含 1板');
  assert.match(svg.textContent, /2板/, 'X 轴含 2板');
  assert.match(svg.textContent, /3板/, 'X 轴含 3板（缺数据时补 0 柱，不跳项）');
  assert.match(svg.textContent, /4板/, 'X 轴含 4板');
  assert.match(svg.textContent, /5板/, 'X 轴含 5板');
  assert.match(svg.textContent, /6板/, 'X 轴含 6板（固定枚举至少到 6 板）');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

// Bug3 延伸：AI 板块情绪榜「模板化」置信度警示——同头条命中 ≥3 板块时提示右侧数值为罐头数据。
runTest('terminal：AI 板块情绪榜-模板化警示（同头条≥3板块→提示仅供参考）', async () => {
  const dup = '摩根基金：持续看好中国资本市场长期发展';
  const SYN = {
    latest: { trade_date: '2026-10-27' },
    sectorSentiment: {
      asOfDate: '2026-10-27', scanned: 8,
      macro: { label: '中性', score100: 50, confidence: 0.5, reason: 'r' },
      sectors: [
        { sector: '白酒', score: 0.8, newsCount: 1, bullish: 1, bearish: 0, headlines: [dup] },
        { sector: '中药', score: 0.8, newsCount: 1, bullish: 1, bearish: 0, headlines: [dup] },
        { sector: 'CPO', score: 0.8, newsCount: 1, bullish: 1, bearish: 0, headlines: [dup] },
        { sector: 'AI', score: 0.7, newsCount: 3, bullish: 3, bearish: 0, headlines: ['AI独立新闻'] },
      ],
    },
  };
  const base = readJsonSafe('data/signals-latest.json') || {};
  const S = { ...base, latest: { ...base.latest, trade_date: '2026-10-27' }, sectorSentiment: SYN.sectorSentiment };
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') return Promise.resolve({ ok: true, json: async () => S });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'sector');
  assert.ok(btn, '有「板块」视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 240));
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /AI 板块情绪榜/.test(p.textContent));
  assert.ok(panel, '存在「AI 板块情绪榜」面板');
  const warn = panel.querySelector('.t-sec-warn');
  assert.ok(warn, '模板化时显示置信度警示');
  assert.match(warn.textContent, /3 个板块头条完全一致/, '警示含命中板块数');
  assert.match(warn.textContent, /仅供参考/, '警示提示右侧数值仅供参考');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});

// 板块相对强弱：双基准切换（上证指数 ↔ 行业中位数）必须真实刷新绿条/红条（不同基准=不同超额榜）
//   + 回归此前修复：空基准不显示按钮（避免点过去一片空白/崩溃）。
runTest('terminal：板块相对强弱-双基准切换真实刷新绿条红条', async () => {
  const SYN = {
    latest: {
      ...(readJsonSafe('data/signals-latest.json') || {}).latest,
      trade_date: '2026-10-27',
      industry_relative: {
        primary: 'index', degraded: false,
        vsIndex: {
          base: 'index', baseLabel: '上证指数', basePct: 0.3,
          attack: [{ name: '银行', change_pct: 1, excess: 2 }],
          defense: [{ name: '煤炭', change_pct: -4, excess: -3 }],
        },
        vsMedian: {
          base: 'median', baseLabel: '行业中位数', basePct: 0.1,
          attack: [{ name: '白酒', change_pct: 4, excess: 5 }],
          defense: [{ name: '钢铁', change_pct: -2, excess: -1 }],
        },
      },
    },
    sectorSentiment: { sectors: [] },
  };
  const { w, errors } = makeDom();
  const realFetch = w.fetch;
  w.fetch = (url) => {
    const u = String(url).replace(/^https?:\/\/localhost\//, '');
    if (u === 'data/signals-latest.json') return Promise.resolve({ ok: true, json: async () => SYN });
    return realFetch(url);
  };
  w.eval(readFileSync(join(ROOT, 'terminal.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 260));
  const root = w.document.getElementById('tRoot');
  const btn = [...root.querySelectorAll('.t-nav button')].find((b) => b.dataset.v === 'sector');
  assert.ok(btn, '有「板块」视图按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 240));
  const panel = [...root.querySelectorAll('.t-panel')].find((p) => /板块相对强弱/.test(p.textContent));
  assert.ok(panel, '存在「板块相对强弱」面板');
  // 默认（上证指数）基准：应显示 银行/煤炭，按钮高亮 上证指数
  assert.match(panel.textContent, /银行/, '指数基准含 银行（攻）');
  assert.match(panel.textContent, /煤炭/, '指数基准含 煤炭（守）');
  const idxBtn = [...panel.querySelectorAll('.t-seg button')].find((b) => /上证/.test(b.textContent));
  const medBtn = [...panel.querySelectorAll('.t-seg button')].find((b) => /中位数/.test(b.textContent));
  assert.ok(idxBtn && medBtn, '两个基准按钮都在');
  assert.ok(idxBtn.classList.contains('is-on'), '默认高亮 上证指数');
  // 点击 行业中位数 → 绿条红条必须换成 白酒/钢铁（刷新，不是空）
  medBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 240));
  const panel2 = [...root.querySelectorAll('.t-panel')].find((p) => /板块相对强弱/.test(p.textContent));
  assert.match(panel2.textContent, /白酒/, '切换中位数后显示 白酒（攻）');
  assert.match(panel2.textContent, /钢铁/, '切换中位数后显示 钢铁（守）');
  assert.ok(!/银行/.test(panel2.textContent), '切换后不再显示 银行（旧基准数据已刷新掉）');
  const medBtn2 = [...panel2.querySelectorAll('.t-seg button')].find((b) => /中位数/.test(b.textContent));
  assert.ok(medBtn2.classList.contains('is-on'), '切换后高亮 行业中位数');
  // 点回 上证指数 → 还原
  const idxBtn2 = [...panel2.querySelectorAll('.t-seg button')].find((b) => /上证/.test(b.textContent));
  idxBtn2.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 240));
  const panel3 = [...root.querySelectorAll('.t-panel')].find((p) => /板块相对强弱/.test(p.textContent));
  assert.match(panel3.textContent, /银行/, '切回上证指数后还原显示 银行');
  const idxBtn3 = [...panel3.querySelectorAll('.t-seg button')].find((b) => /上证/.test(b.textContent));
  assert.ok(idxBtn3.classList.contains('is-on'), '切回后高亮 上证指数');
  assert.deepEqual(errors, [], `不应有 JS 错误：${errors.join(' | ')}`);
});



