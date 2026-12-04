// 5分钟动态退出链路守卫（2026-12-04）
// 防三类回归：① 重档入库撑爆 git；② 采集/验证两端与门槛脱钩；③ 未过门槛被写成策略结论。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideStatus } from '../scripts/validate_minute5_exit.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

const passedStats = () => ({
  days: 90,
  months: 6,
  groups: [{
    group: 'first', rule: { id: 'r1_conservative', primary: true },
    n: 500, q: 0.01, trainUp: 55, testUp: 54,
    dayMedianPositiveRate: 70, monthPositiveRate: 70,
  }],
});

test('minute5: 重档必须 gitignore，轻量索引必须入契约并进 R2 白名单', () => {
  assert.match(read('.gitignore'), /^data\/\.minute5\/$/m, '分钟重档必须 gitignore，否则 6 个月会撑爆 git');
  assert.match(read('scripts/check_contract.mjs'), /['"]minute5_index['"]/, '索引必须登记契约');
  assert.ok(read('schemas/minute5_index.schema.json').includes('HYPOTHESIS_ONLY'), '契约必须锁住门槛前状态');
  assert.match(read('scripts/sync_to_r2.mjs'), /'data\/\.minute5'/, 'R2 必须备份重档，Pi 单机会丢');
  assert.match(read('scripts/sync_to_r2.mjs'), /'data\/minute5_index\.json'/, '索引必须同步 R2');
});

test('minute5: 采集必须接 EOD 且可手动补跑，顺序在 archive 刷新后、pi_push 前', () => {
  const run = read('pi_run.sh');
  const eodStart = run.indexOf('  eod|supplement)');
  const pushInEod = run.indexOf('bash scripts/pi_push.sh', eodStart);
  const fetchInEod = run.indexOf('node scripts/fetch_minute5.mjs', eodStart);
  assert.ok(eodStart > 0, 'pi_run.sh 必须有 eod|supplement 分支');
  assert.ok(fetchInEod > eodStart && fetchInEod < pushInEod, '采集必须在 EOD 推送前');
  assert.match(run, /minute5\)[\s\S]*fetch_minute5\.mjs[\s\S]*pi_push\.sh/, '必须有 minute5 手动补跑模式');
});

test('minute5: 门槛未满或任一子项不过只能是 HYPOTHESIS_ONLY', () => {
  assert.equal(decideStatus(passedStats()).status, 'STRATEGY_CANDIDATE');
  const short = passedStats(); short.days = 89;
  assert.equal(decideStatus(short).status, 'HYPOTHESIS_ONLY');
  const lowQ = passedStats(); lowQ.groups[0].q = 0.06;
  assert.equal(decideStatus(lowQ).status, 'HYPOTHESIS_ONLY');
  const weakTest = passedStats(); weakTest.groups[0].testUp = 48;
  assert.equal(decideStatus(weakTest).status, 'HYPOTHESIS_ONLY');
  const unstable = passedStats(); unstable.groups[0].dayMedianPositiveRate = 44;
  assert.equal(decideStatus(unstable).status, 'HYPOTHESIS_ONLY');
  const optimistic = passedStats(); optimistic.groups[0].rule.primary = false;
  assert.equal(decideStatus(optimistic).status, 'HYPOTHESIS_ONLY', '止盈优先诊断口径不得参与验收');
});

test('minute5: Pi 主源必须有腾讯回退，且覆盖率必须拒绝 NaN 空档', () => {
  const fetch = read('scripts/fetch_minute5.mjs');
  assert.match(fetch, /ifzq\.gtimg\.cn\/appstock\/app\/kline\/mkline/, 'Pi 东财不可达，必须有腾讯 m5 主源');
  assert.match(fetch, /push2his\.eastmoney\.com/, '东财 fqt=1 备源不能丢，保持探索口径可核');
  assert.match(fetch, /if \(!\(coverage >= MIN_COVERAGE\)\)/, '覆盖率 NaN 必须走拒绝分支，不能落空档');
});

test('minute5: 里程碑提醒必须按索引 days 数组计数，不能拿对象长度糊弄', () => {
  const ms = read('scripts/milestone_reminder.mjs');
  assert.match(ms, /minute5-90d-shortline-retest/, '必须有 90 日到期提醒');
  assert.match(ms, /Array\.isArray\(j\?\.days\) \? j\.days\.length : 0/, '天数必须取 days 数组长度');
});
