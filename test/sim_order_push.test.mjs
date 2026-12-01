import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSimOrders, buildSimOrderMessage } from '../src/sim_order_shared.js';
import { buildSimOrderPush, runSimOrderPush } from '../scripts/sim_order_push.mjs';

const PICKS = {
  date: '2026-12-01',
  picks: [
    { code: '002281', name: '光迅科技', suggestWeight: 0.2, auction: { jjPrice: 101.99 } },
    { code: '603009', name: '北特科技', suggestWeight: 0.2, auction: { jjPrice: 51.02 } },
    { code: '603061', name: '金海通', suggestWeight: 0.2, auction: { jjPrice: 228 } },
  ],
};
const ACCOUNT = { cash: 1000000 };
const okResp = { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };

test('模拟委托·生成：推荐票按 jjPrice + suggestWeight + 模拟现金换算股数，状态 sim_pending', () => {
  const orders = buildSimOrders(PICKS, ACCOUNT.cash);
  assert.equal(orders.length, 3);
  const a = orders[0];
  assert.equal(a.date, '2026-12-01');
  assert.equal(a.code, '002281');
  assert.equal(a.submitPrice, 101.99);
  assert.equal(a.qty, 1900, '200000/101.99 向下取整到 100 股 = 1900');
  assert.equal(a.weight, 0.2);
  assert.equal(a.status, 'sim_pending');
  assert.equal(a.statusLabel, '模拟待撮合');
  assert.equal(a.stopLabel, '-8%');
  assert.equal(a.priceCaliber, '9:25 竞价匹配价 jjPrice');
  assert.deepEqual(orders.map((o) => o.qty), [1900, 3900, 800]);
});

test('模拟委托·缺档如实：jjPrice 未取到不猜价、不造股数；账户现金缺失同样不造数', () => {
  const orders = buildSimOrders({
    date: '2026-12-01',
    picks: [{ code: '000001', name: '平安银行', suggestWeight: 0.1, auction: null }],
  }, 1000000);
  assert.equal(orders[0].submitPrice, null);
  assert.equal(orders[0].qty, null);
  assert.match(orders[0].priceCaliber, /jjPrice 未取到/);
  const noCash = buildSimOrders(PICKS, null);
  assert.ok(noCash.every((o) => o.qty == null), '现金未取到时数量显示 —，不伪造仓位');
});

test('模拟委托·文案：是委托记录而不是买入信号，三票齐全且带【模拟】/不涉及真实账户', () => {
  const { orders, reports, messages } = buildSimOrderPush(PICKS, ACCOUNT);
  const t = messages[0];
  assert.equal(reports.length, 1, '一份委托记录汇总，一条企微消息');
  assert.equal(orders.length, 3);
  assert.ok(t.startsWith('【模拟】📋【推荐票·模拟委托记录】2026-12-01'), t);
  for (const p of PICKS.picks) assert.ok(t.includes(`${p.code} ${p.name}`), t);
  assert.ok(t.includes('1,900股 @101.99'), t);
  assert.ok(t.includes('模拟待撮合') && t.includes('止损 -8%'), t);
  assert.ok(t.includes('不涉及真实账户'), t);
  assert.ok(!t.includes('【实盘跟单'), '用户纠正：不要推买入信号，要推模拟委托记录');
  assert.ok(!/NaN|undefined|Infinity/.test(t), t);
  const empty = buildSimOrderMessage(PICKS, []);
  assert.ok(empty.includes('当日无有效推荐票') && empty.includes('合计 0 笔'), empty);
});

test('模拟委托·dry-run：只打印预览，不发 HTTP、不落任何状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-order-dry-'));
  const picksFile = join(dir, 'picks.json');
  const accountFile = join(dir, 'account.json');
  writeFileSync(picksFile, JSON.stringify(PICKS));
  writeFileSync(accountFile, JSON.stringify(ACCOUNT));
  let called = false;
  const logs = [];
  try {
    const out = await runSimOrderPush({
      picksFile, accountFile, dryRun: true,
      fetchImpl: async () => { called = true; return okResp; },
      log: (s) => logs.push(String(s)),
    });
    assert.equal(called, false, 'dry-run 绝不触网');
    assert.equal(out.result, null);
    assert.ok(logs[0].includes('只预览，未发企微'));
    assert.ok(logs.some((s) => s.startsWith('【模拟】📋【推荐票·模拟委托记录】')));
    assert.deepEqual(readdirSync(dir).sort(), ['account.json', 'picks.json']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('模拟委托·真发但不去重不落盘：同内容重跑照推，正文仍是同一份记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-order-live-'));
  const picksFile = join(dir, 'picks.json');
  const accountFile = join(dir, 'account.json');
  writeFileSync(picksFile, JSON.stringify(PICKS));
  writeFileSync(accountFile, JSON.stringify(ACCOUNT));
  const texts = [];
  const logs = [];
  const fetchImpl = async (_url, init) => {
    texts.push(JSON.parse(init.body).text.content);
    return okResp;
  };
  try {
    const opts = { picksFile, accountFile, env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl, log: (s) => logs.push(String(s)) };
    const r1 = await runSimOrderPush(opts);
    const r2 = await runSimOrderPush(opts);
    assert.equal(r1.result.pushed, 1);
    assert.equal(r2.result.pushed, 1, 'stateFile:null → 同内容重跑照推');
    assert.equal(texts.length, 2);
    assert.ok(texts.every((t) => t.startsWith('【模拟】📋【推荐票·模拟委托记录】')), texts[0]);
    assert.deepEqual(readdirSync(dir).sort(), ['account.json', 'picks.json'], '不写账户/去重状态/任何新文件');
    assert.ok(logs.some((s) => s.includes('不写账户、不记去重指纹、不进 EOD')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('模拟委托·静态边界：记录生成同源、只读账户、stateFile:null，无真实下单入口', () => {
  const src = readFileSync(new URL('../scripts/sim_order_push.mjs', import.meta.url), 'utf8');
  const shared = readFileSync(new URL('../src/sim_order_shared.js', import.meta.url), 'utf8');
  assert.ok(/sim_order_shared\.js/.test(src), '与页面共用记录生成器');
  assert.ok(/stateFile:\s*null/.test(src), '绕开生产去重指纹');
  assert.ok(/auction\.jjPrice/.test(shared), '买价唯一来源 jjPrice 在共享模块');
  const codeOnly = src.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  assert.ok(!/writeFileSync|savePushState\(|paper_daily|submitOrder|placeOrder/.test(codeOnly), '不得写账户/下真单/挂 EOD');
});
