// GLM 板块情绪批次解析加固回归（2026-12-03）：
//   一处坏 JSON 不得再让整批 10 条新闻作废；抢救只保留严格合法条目，且必须标 partial
//   让下游继续 degraded——绝不把残缺样本冒充全量，也不重试 LLM（不增加成本）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGlmClassificationArray } from '../scripts/fetch_macro_sector_sentiment.mjs';

const good = (headline, direction = 'positive') =>
  `{"headline":"${headline}","date":"2026-12-02","sectors":["基建"],"direction":"${direction}","intensity":0.6,"reason":"订单回暖"}`;

test('GLM 分类：标准响应严格解析，不标 partial', () => {
  const r = parseGlmClassificationArray(`[${good('A')}]`);
  assert.equal(r.partial, false);
  assert.equal(r.dropped, 0);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].headline, 'A');
});

test('GLM 分类：一条坏 JSON 不再整批废，合法条目逐个抢救且标 partial', () => {
  const bad = '{"headline":"坏条目","sectors":["AI"],"direction:negative"}'; // 缺键值分隔符
  const r = parseGlmClassificationArray(`[${good('A')},${bad},${good('C', 'negative')}]`);
  assert.equal(r.partial, true, '部分损坏必须显式标记，供下游判 degraded');
  assert.equal(r.dropped, 1);
  assert.deepEqual(r.items.map((x) => x.headline), ['A', 'C'], '只留严格合法条目，不猜不补');
});

test('GLM 分类：字符串内大括号不误切对象边界', () => {
  const nested = '{"headline":"政策 {A} 落地","sectors":[],"direction":"neutral","reason":"含括号"}';
  const bad = '{"headline":"坏","direction:positive"}';
  const r = parseGlmClassificationArray(`[${nested},${bad}]`);
  assert.equal(r.partial, true);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].headline, '政策 {A} 落地');
});

test('GLM 分类：markdown 代码块与前后废话不影响严格解析', () => {
  const raw = `好的：\n\`\`\`json\n[${good('A')}]\n\`\`\`\n以上。`;
  const r = parseGlmClassificationArray(raw);
  assert.equal(r.partial, false);
  assert.equal(r.items[0].headline, 'A');
});

test('GLM 分类：无可抢救条目时抛错，不伪造数据', () => {
  assert.throws(() => parseGlmClassificationArray('这是一段完全不是 JSON 的回复'));
});
