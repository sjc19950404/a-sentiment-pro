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

// 2026-12-28：列表页表格直取（日K域名 403 被封时的主路径）
function installListMock(pageSizes) {
  let k = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('d.10jqka.com.cn/v6/line/')) throw new Error('日K接口已被封，主路径不得访问');
    if (!u.includes('q.10jqka.com.cn/thshy/')) return realFetch(url);
    const p = Number(u.match(/\/page\/(\d+)\//)?.[1] || 1);
    const n = pageSizes[p - 1] || 0;
    const rows = [];
    for (let i = 0; i < n; i++) {
      const code = 881001 + k++;
      const zdf = (i + 1) * 0.1;
      rows.push(`<tr><td>${i + 1}</td><td><a href="http://q.10jqka.com.cn/thshy/detail/code/${code}/" target="_blank">行业${code}</a></td>`
        + `<td class="c-rise">${zdf.toFixed(2)}</td></tr>`);
    }
    const html = `<table><tbody>${rows.join('')}</tbody></table><span class="page_info">${p}/${pageSizes.length}</span>`;
    return { ok: true, arrayBuffer: async () => Buffer.from(html, 'utf8') };
  };
}

test('场景④ 列表页两页带当日涨跌幅 → 直取全量，不碰被封的日K接口', async () => {
  installListMock([50, 40]);
  const rows = await fetchBoards('2026-12-28');
  assert.equal(rows.length, 90);
  assert.ok(rows.every((r) => typeof r.name === 'string' && Number.isFinite(r.change_pct)));
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].change_pct >= rows[i].change_pct, '按涨幅降序');
});

test('场景⑤ 列表页表格不足 50 行 → 回退日K路径（兼容页面改版/旧形态）', async () => {
  installMock({ totalBoards: 90, withDate: 49 });
  // installMock 的列表页无表格行，属于回退场景；补一个 <50 行的表格场景
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('q.10jqka.com.cn/thshy/') && !String(url).includes('/page/')) {
      const links = Array.from({ length: 90 }, (_, i) =>
        `<a href="http://q.10jqka.com.cn/thshy/detail/code/${881001 + i}/" target="_blank">B${i}</a>`).join('');
      const html = links + '<table><tr><td>1</td><td><a href="http://q.10jqka.com.cn/thshy/detail/code/881001/" target="_blank">B0</a></td><td class="c-rise">1.00</td></tr></table><span class="page_info">1/1</span>';
      return { ok: true, arrayBuffer: async () => Buffer.from(html, 'utf8') };
    }
    return real(url);
  };
  const rows = await fetchBoards('2026-12-14');
  assert.equal(rows.length, 49, '表格不足 50 行时回退日K，仍按原口径取到 49 条');
});

test('源码守卫：致命 throw 已移除，部分覆盖披露仍在', () => {
  const src = readFileSync(new URL('../src/sources.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('行业日K 成功过少'), '旧致命 throw 文案不得复现');
  assert.ok(!src.includes('板块列表异常: \' + boards.length'), '旧列表 throw 不得复现');
  assert.ok(src.includes('industry_partial('), 'buildDay 部分覆盖披露必须保留');
});
