import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import config from '../src/config.js';
import { COSTS, ROUND_COST, ROUND_COST_PCT } from '../src/cost_model.js';
import { V52_PARAMS } from '../src/backtest.js';
import { SHARED } from '../src/backtest_params.js';
import { expectedReturn } from '../src/predict.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

test('成本口径：运行时常量与 config.json 三处镜像逐位相等（不是各写一遍）', () => {
  const raw = JSON.parse(read('config.json'));
  // 只比成本三字段：params.live.costModel 还带 priceLimit.enabled 开关元数据，
  //   它不是成本数值，不应让"逐位相等"误红（也不该让开关混进成本常量）。
  const onlyCosts = (o) => ({ comm: o.comm, stamp: o.stamp, slip: o.slip });
  assert.deepEqual(COSTS, onlyCosts(config.params.live.costModel));
  assert.deepEqual(COSTS, onlyCosts(config.params.train.costModel));
  assert.deepEqual(COSTS, onlyCosts(raw.backtest.costs));
});

test('成本口径：回测参数与选股回放门面都读同一份常量', () => {
  assert.deepEqual({ comm: V52_PARAMS.comm, stamp: V52_PARAMS.stamp, slip: V52_PARAMS.slip }, COSTS);
  assert.deepEqual(SHARED.COSTS, COSTS);
  assert.equal(SHARED.ROUND_COST, ROUND_COST);
  assert.equal(ROUND_COST, 0.0015, '往返口径 = 佣金双边 + 印花 + 滑点双边 = 0.15%');
  assert.equal(ROUND_COST_PCT, 0.15);
});

test('成本口径：策略裁决的 0.15%/次 必须引用 ROUND_COST，不得再写字面量', () => {
  const src = read('tools/backtest/strategy_verdict.mjs');
  assert.match(src, /costBps:\s*ROUND_COST/, '裁决门槛漂回硬编码');
  assert.doesNotMatch(src, /costBps:\s*0\.0015/);
});

test('成本口径：predict 期望值注明税前中位 + 往返成本 + 研究未证伪纪律', () => {
  const e = expectedReturn({ code: '600001', isZt: true, streak: 2, turnoverPct: 8 });
  assert.equal(e.roundTripCostPct, ROUND_COST_PCT);
  assert.match(e.warn, /税前/);
  assert.match(e.warn, /0\.15%/);
  assert.match(e.researchCaveat, /未证明.*alpha|未证明.*可交易/);
  assert.match(e.researchCaveat, /不构成投资建议/);
});
