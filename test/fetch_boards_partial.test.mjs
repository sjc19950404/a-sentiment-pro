// 2026-12-15 根治回归：行业日K 部分覆盖不得再 throw（否则整日回退 + 误报 fetch-failed）。
// 复刻 12-14 18:46 实录：90 个板块中仅 49 个当日 K 线已发布 → 旧逻辑 rows<50 直接 throw，
// 身处 fetchLive 的 Promise.all 里连带废弃其余四源当日真值。本套 mock 锁死三场景：
//   ① 49/90 部分覆盖 → 返回 49 条真实板块、不抛；
//   ② 全量覆盖 → 全部返回；
//   ③ 板块列表拉取不全（<50）→ 返回空明细、不抛。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchBoards } from '../src/sources.js';

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

const boardListHtml = (codes) => codes
  .map((c, i) => `<a href="http://q.10jqka.com.cn/thshy/detail/code/${c}/" target="_blank">B${i}</a>`)
  .join('\n');

function installMock({ totalBoards, withDate }) {
  const codes = Array.from({ length: totalBoards }, (_, i) => String(881001 + i));
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/thshy/')) {
      return { ok: true, arrayBuffer: async () => Buffer.from(boardListHtml(codes), 'utf8') };
    }
    if (u.includes('d.10jqka.com.cn/v6/line/')) {
      const code = u.match(/48_(\d{6})/)?.[1];
      const idx = codes.indexOf(code);
      const hasDate = idx >= 0 && idx < withDate;
      const data = hasDate
        ? `20261213,1,2,3,100;20261214,1,2,3,${101 + idx}`
        : '20261213,1,2,3,100';
      return { ok: true, text: async () => 'D(' + JSON.stringify({ data }) + ')' };
    }
    return realFetch(url); // 未预期域段直连（避免假绿）
  };
}

test('场景① 49/90 部分覆盖 → 返回 49 条真实板块，不抛（根治核心回归）', async () => {
  installMock({ totalBoards: 90, withDate: 49 });
  const rows = await fetchBoards('2026-12-14');
  assert.equal(rows.length, 49, '只返回当日真实取到的板块，不补造缺失的 41 个');
  assert.ok(rows.every((r) => typeof r.name === 'string' && Number.isFinite(r.change_pct)), '字段齐全且数值合法');
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i - 1].change_pct >= rows[i].change_pct, '按涨幅降序');
  }
});

test('场景② 全量覆盖 → 全部返回，不误判', async () => {
  installMock({ totalBoards: 60, withDate: 60 });
  const rows = await fetchBoards('2026-12-14');
  assert.equal(rows.length, 60);
});

test('场景③ 板块列表拉取不全（<50）→ 返回空明细，不抛', async () => {
  installMock({ totalBoards: 20, withDate: 20 });
  const rows = await fetchBoards('2026-12-14');
  assert.deepEqual(rows, []);
});

test('源码守卫：致命 throw 已移除，部分覆盖披露仍在', () => {
  const src = readFileSync(new URL('../src/sources.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('行业日K 成功过少'), '旧致命 throw 文案不得复现');
  assert.ok(!src.includes('板块列表异常: \' + boards.length'), '旧列表 throw 不得复现');
  assert.ok(src.includes('industry_partial('), 'buildDay 部分覆盖披露必须保留');
});
