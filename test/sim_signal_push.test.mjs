import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSimBuyReports, runSimSignalPush } from '../scripts/sim_signal_push.mjs';

const RAW = {
  date: '2026-12-01',
  picks: [
    { code: '002281', name: '光迅科技', suggestWeight: 0.2, auction: { jjPrice: 101.99 } },
    { code: '603009', name: '北特科技', suggestWeight: 0.2, auction: { jjPrice: 51.02 } },
  ],
};
const okResp = { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };

test('模拟跟单·定价：买价取 jjPrice、仓位取 suggestWeight、止损 -8%，消息带【模拟】前缀', () => {
  const reports = buildSimBuyReports(RAW);
  assert.equal(reports.length, 2);
  const t0 = reports[0].payload.text;
  assert.ok(t0.startsWith('【模拟】🚀【实盘跟单·买入】2026-12-01'), t0);
  assert.ok(t0.includes('买价：101.99（9:25 竞价匹配价 jjPrice）'), t0);
  assert.ok(t0.includes('仓位：总资金20%'), t0);
  assert.ok(t0.includes('止损：-8%无条件'), t0);
  assert.ok(t0.includes('不涉及真实账户'), t0);
  assert.ok(!t0.includes('（含滑点）') && !t0.includes('买价：≈'), '竞价匹配价不得冒充含滑点价');
  assert.ok(reports.every((r) => r.report_type === 'signal_sync'), '沿用既有 signal_sync 渲染出口');
});

test('模拟跟单·缺档兜底：无 auction.jjPrice 时沿用既有文案，不猜价不造 NaN', () => {
  const reports = buildSimBuyReports({
    date: '2026-12-01',
    picks: [{ code: '000001', name: '平安银行', suggestWeight: 0.1, auction: null }],
  });
  assert.equal(reports.length, 1);
  const t = reports[0].payload.text;
  assert.ok(t.includes('买价：预估未取到（T+1 按真实收盘价撮合）'), t);
  assert.ok(!/NaN|undefined|Infinity/.test(t), t);
});

test('模拟跟单·dry-run：只打印预览，不发 HTTP、不落任何状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-push-dry-'));
  const p = join(dir, 'picks.json');
  writeFileSync(p, JSON.stringify(RAW));
  let called = false;
  const logs = [];
  try {
    const out = await runSimSignalPush({
      dataFile: p, dryRun: true,
      fetchImpl: async () => { called = true; return okResp; },
      log: (s) => logs.push(String(s)),
    });
    assert.equal(called, false, 'dry-run 绝不触网');
    assert.equal(out.result, null);
    assert.ok(logs[0].includes('只预览，未发企微'));
    assert.equal(logs.filter((s) => s.startsWith('【模拟】')).length, 2);
    assert.deepEqual(readdirSync(dir), ['picks.json'], 'dry-run 不落状态文件');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('模拟跟单·真发但不去重不落盘：同内容重跑照推，不写账户/去重状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-push-live-'));
  const p = join(dir, 'picks.json');
  writeFileSync(p, JSON.stringify(RAW));
  const texts = [];
  const logs = [];
  const fetchImpl = async (_url, init) => {
    texts.push(JSON.parse(init.body).text.content);
    return okResp;
  };
  try {
    const opts = { dataFile: p, env: { OPS_WEBHOOK: 'https://x.test' }, fetchImpl, log: (s) => logs.push(String(s)) };
    const r1 = await runSimSignalPush(opts);
    const r2 = await runSimSignalPush(opts);
    assert.equal(r1.result.pushed, 2, '首轮 2 条');
    assert.equal(r2.result.pushed, 2, '同内容重跑仍推 2 条（stateFile:null，绕开生产指纹）');
    assert.equal(texts.length, 4);
    assert.ok(texts.every((t) => t.startsWith('【模拟】')), '企微正文必须带【模拟】');
    assert.deepEqual(readdirSync(dir), ['picks.json'], '不写账户/去重状态/任何新文件');
    assert.ok(logs.some((s) => s.includes('不写账户、不记去重指纹、不进 EOD')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('模拟跟单·静态边界：只读 jjPrice、固定 -8%、stateFile:null，无账户写入口', () => {
  const src = readFileSync(new URL('../scripts/sim_signal_push.mjs', import.meta.url), 'utf8');
  assert.ok(/auction\.jjPrice/.test(src), '买价唯一来源是 auction.jjPrice');
  assert.ok(/STOP_LABEL = '-8%'/.test(src), '止损固定 -8%');
  assert.ok(/stateFile:\s*null/.test(src), '必须绕开生产去重指纹');
  const codeOnly = src.split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
  assert.ok(!/account\.json|savePushState\(|paper_daily|fork\(/.test(codeOnly), '不得触碰账户/落状态/自动建仓');
});
