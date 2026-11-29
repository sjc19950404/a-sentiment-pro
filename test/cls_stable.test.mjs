// CLS 布局稳定性守卫（2026-11-14 四轮 A/B 实证；2026-11-30 按用户令重写②③）
//
// 历史实测：桌面 1.281 → 0.174 / 移动 1.391 → 0.238（三层稳定化）。
// ① 容器 #preMainPanels 尺寸恒定 —— CLS 主盾，仍保留（默认工作台路由下整体隐藏）。
// ② 旧纪律「容器内每个面板固定高度 + 盒内滚动」已于 2026-11-30 被用户明确撤销：
//    用户令「不要盒内滚动了」「展开内容遮挡看不了」——研报视图面板/容器/策略回测
//    全面放开自然高度、overflow:visible，随整页滚动。CLS 主盾①不受影响：工作台
//    （默认路由）下 #preMainPanels 整体 display:none，且容器高度仍是静态常量。
// ③ 同理首屏卡片 22rem 固定高度撤销，改 align-items:start 按内容高度。
//    两处例外按用户指定保留盒内滚动：个股明细 420px / 滚动样本外 300px。
//
// 本测试锁「新纪律的存在性」+「CLS 主盾不回退」，防止旧固定高度悄悄回来。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

const css = read('style.css');
const html = read('index.html');
const app = read('app.js');

const ruleOf = (sel) => {
  const re = new RegExp('^' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}', 'm');
  return (css.match(re) || [])[1] || '';
};

test('CLS①: #preMainPanels 稳定容器必须存在且尺寸恒定（默认工作台路由 CLS 主盾）', () => {
  assert.match(html, /<div id="preMainPanels" class="pre-main-panels">/,
    'index.html 必须有 #preMainPanels 容器');
  const start = html.indexOf('<div id="preMainPanels"');
  const close = html.indexOf('</div><!-- /#preMainPanels -->');
  assert.ok(start > 0 && close > start, '容器必须有显式闭合标记且在 <main> 之前');
  assert.ok(html.indexOf('\n  <main>') > close, '<main> 必须在容器闭合之后（用行首精确匹配，避开注释里的 <main> 字样）');
  for (const id of ['alerts', 'btStrategyPanel', 'dualTrackPanel', 'fatalHolder']) {
    const at = html.indexOf(`id="${id}"`);
    assert.ok(at > start && at < close, `#${id} 必须在稳定容器内`);
  }
  const r = ruleOf('.pre-main-panels');
  assert.match(r, /height:\s*\d+rem/, '容器必须有固定 height（静态布局值、非运行期位移）');
  assert.match(r, /max-height:\s*\d+rem/, '容器必须锁死 max-height');
  assert.match(r, /overflow-y:\s*auto/, '容器保留盒内滚动规则（研报视图下由覆盖规则改 visible）');
});

test('CLS②（2026-11-30 新纪律）: 研报视图旧面板全面展开、零盒内裁切；工作台路由 CLS 不变', () => {
  const panels = ruleOf('.pre-main-panels > div:not(#btStrategyPanel)');
  assert.match(panels, /height:\s*auto/, '面板高度须放开（用户令：不要盒内滚动、展开看全）');
  assert.doesNotMatch(panels, /height:\s*3rem/, '旧 3rem 锁不得回退（展开内容被裁）');
  assert.match(css, /body:not\(\[data-view="workbench"\]\) > #preMainPanels \{[^}]*overflow: visible/,
    '研报视图容器须自然高度 + overflow:visible');
  assert.match(css, /body:not\(\[data-view="workbench"\]\) > #preMainPanels #btStrategyPanel \{[^}]*height: auto/,
    '研报视图策略回测须自然高度（不再框中框）');
  const topbar = ruleOf('header.topbar');
  assert.match(topbar, /height:\s*\d+px/, 'header.topbar 必须固定高度（meta 异步填充实测撑高 ~15px）');
  const bt = ruleOf('.btstrat-panel');
  assert.match(bt, /height:\s*18rem/, '默认路由下 btStrategyPanel 仍固定 18rem（CLS 实测最优值）');
  assert.doesNotMatch(bt, /height:\s*26rem/, '固定 26rem 曾实测 CLS 0.802→0.890，不得回退');
});

test('CLS③（2026-11-30 新纪律）: 首屏卡片按内容高度；两张大表按用户指定保留盒内滚动', () => {
  assert.match(css, /#zone-overview \.grid > \.card \{\s*height: auto/,
    '首屏卡片须按内容高度（用户令：综合情绪/题材动量全面展开）');
  assert.match(css, /\.grid \{ align-items: stretch/,
    '概览网格须同行等高（长宽都自适应），且不再用固定 22rem 撑空框');
  // 用户指定例外：个股明细 420px / 滚动样本外 300px，盒内滚动（太长）
  assert.match(css, /#zone-detail \.table-wrap\.tall \{\s*max-height: 420px/,
    '个股明细须恢复 420px 盒内滚动（用户例外指定）');
  assert.match(css, /\.card\.roll \.table-wrap \{\s*max-height: 300px/,
    '滚动样本外须恢复 300px 盒内滚动（用户例外指定）');
});

test('CLS: 首屏骨架与渲染分支不破坏稳定尺寸', () => {
  // 骨架与真实共用同一套栅格（高度按内容），不得出现「骨架固定高 → 真实内容更长」的跳变
  assert.match(app, /s-ph-|skeleton|占位/, '骨架/占位渲染逻辑仍在（不编造假数据）');
  const cardRules = [...css.matchAll(/#zone-overview \.grid > \.card\s*\{([^}]*)\}/g)].map((m) => m[1]).join(' ');
  assert.ok(!/height:\s*22rem/.test(cardRules),
    '首屏卡片不得回退 22rem 固定高度');
});
