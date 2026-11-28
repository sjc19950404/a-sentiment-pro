// 交易成本常量（2026-11-28 口径统一）
//
// 背景：三处曾各写一遍——backtest.js 的 comm/stamp/slip、strategy_verdict.mjs 的
//   0.15%/次、predict.js 的历史分组中位收益（完全不提成本）。核账后三者其实是同一
//   口径的粗/细两种写法：comm×2 + stamp + slip×2 = 0.15% 往返。
//
// 本模块是**运行时唯一常量源**，且必须逐位等于 config.json 的
//   params.live.costModel / params.train.costModel / 顶层 backtest.costs；
//   门禁 test/cost_model.test.mjs 锁死这份等价关系。改成本必须同时过参数治理
//   （scripts/promote_params.mjs）与本模块，否则测试红——这正是"单一事实源"的可执行形态。
//
// 刻意零依赖、零 IO：predict.js 在浏览器 bundle 里，不能让它去 import config.js
//   （config.js 在浏览器用 top-level await fetch，会给 bundle 引入额外时序面）。
export const COSTS = Object.freeze({
  comm: 0.0003, // 佣金，双边，按成交额
  stamp: 0.0005, // 印花税，仅卖出
  slip: 0.0002, // 滑点，双向
});

const rawRoundTrip = COSTS.comm * 2 + COSTS.stamp + COSTS.slip * 2;
/** 一次完整往返（买入+卖出）的成本比例，消除浮点尾差后为 0.0015。 */
export const ROUND_COST = Math.round(rawRoundTrip * 1e10) / 1e10;
/** 同一口径的百分数表达（0.15），供报告文案使用，避免各处自己乘 100 又漂移。 */
export const ROUND_COST_PCT = Math.round(ROUND_COST * 10000) / 100;
