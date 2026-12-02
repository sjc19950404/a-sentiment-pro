#!/usr/bin/env node
// 场景二：宏观/行业新闻 → 板块情绪因子（V1）。
//   收盘后（或周末）抓取新浪滚动新闻（finance.sina.com.cn/roll，服务端渲染 UTF-8，本机可达），
//   用 GLM 把每条新闻映射到 A 股板块/概念 + 情绪方向 + 强度，再聚合成「板块情绪因子」
//   落盘 data/macro-sector-sentiment-latest.json；消费端 src/macro_sector_sentiment.js 经
//   src/engine/write.js 注入 signals.sectorSentiment。
//
// 数据流（照 fetch_llm_sentiment 三段式）：
//   本脚本（盘后/周末跑）→ data/macro-sector-sentiment-latest.json
//   → src/macro_sector_sentiment.js（纯函数转换 + 板块归一）
//   → src/engine/write.js sectorSentimentFn（只读 + 新鲜度守卫）→ signals.sectorSentiment
//
// 纪律（与 fetch_llm_sentiment 一致）：
//   · 缺 LLM 配置 → 打印指引退出非 0（诚实「未生成」，不落空档冒充中性）；
//   · 已配置但新闻抓取失败 / GLM 调用失败 / 超时 / 非法 JSON → 兜底落「获取失败，默认中性」档并退出 0，
//     绝不阻塞 EOD 主流程（pi_build 中本步骤即容错 step）。
//   · asOfDate 必须等于档案最新交易日（防伪：周末的新闻是为下一交易日蓄势，但证据锚点仍是最近交易日）。
//
// 用法：
//   node scripts/fetch_macro_sector_sentiment.mjs [--mock] [--limit 60] [--out data/macro-sector-sentiment-latest.json]
//   环境变量（真实模式）：LLM_API_URL / LLM_API_KEY / LLM_MODEL
import { safeJson } from '../src/safe_json.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { atomicWriteJSON } from '../src/fsutil.js';
import { decodeArchive } from '../src/lhb_codec.js';
import { bjStamp } from '../src/time.js';
import { fetchWithRetry, todayBeijing } from '../src/util.js';
import { loadEnv } from '../src/loadenv.js';
import { stableHash, loadCache, saveCache, findSameDayOther } from '../src/llm_cache.js';
loadEnv(); // 幂等加载 .env（standalone / EOD 均可直接拿到 LLM_API_*）

const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const hasFlag = (k) => args.includes(k);
const MOCK = hasFlag('--mock');
const LIMIT = Math.max(10, (parseInt(argOf('--limit', '60'), 10) || 60));
const OUT = argOf('--out') ? new URL(argOf('--out'), import.meta.url) : new URL('../data/macro-sector-sentiment-latest.json', import.meta.url);

// ── 0. 板块/概念口径（供 GLM 选词 + 聚合归一；与 A 股常用板块对齐）─────────────
const SECTORS = [
  '券商', '保险', '银行', '地产', '白酒', '食品饮料', '医药', 'CXO', '创新药', '中药', '医疗器械',
  '半导体', '芯片', '消费电子', '苹果产业链', 'AI', '算力', 'CPO', '光模块', 'PCB', '数据中心', '服务器',
  '机器人', '工业母机', '低空经济', '商业航天', '卫星互联网', '固态电池', '锂电', '储能', '光伏', '风电', '氢能源',
  '新能源汽车', '汽车', '智能驾驶', '军工', '航发', '船舶', '化工', '化肥', '农药', '钢铁', '煤炭', '有色', '铜', '铝', '黄金', '稀土',
  '石油', '石化', '燃气', '电力', '火电', '水电', '核电', '绿电', '基建', '建材', '水泥', '工程机械', '家电', '纺织服装',
  '农业', '种业', '猪周期', '传媒', '游戏', '出版', '教育', '计算机', '软件', '信创', '网络安全', '通信', '运营商', '6G',
  '物流', '快递', '港口', '航空', '航运', '旅游', '免税', '零售', '美容护理',
];

// ── 1. 抓新浪滚动新闻（服务端渲染，UTF-8）──────────────────────────────────
const SINA_ROLL = 'https://finance.sina.com.cn/roll/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';

function parseSinaRoll(html) {
  const m = html.match(/<ul class="seo_data_list">([\s\S]*?)<\/ul>/);
  if (!m) return [];
  const re = /<a href="([^"]*(\d{4}-\d{2}-\d{2})[^"]*)"[^>]*target="_blank">([^<]{4,80})<\/a>/g;
  const out = [];
  let x;
  while ((x = re.exec(m[1]))) {
    out.push({ date: x[2], headline: x[3].trim(), url: x[1] });
  }
  return out;
}

async function fetchSinaRoll() {
  const html = await fetchWithRetry(SINA_ROLL, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' },
    timeout: 20000,
    read: async (r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      // roll 页为 UTF-8；兜底按 GBK 再解一次避免偶尔编码漂移
      const u = new TextDecoder('utf-8').decode(buf);
      if ((u.match(/[一-龥]/g) || []).length < 50) return new TextDecoder('gbk').decode(buf);
      return u;
    },
  }, 3, 1500);
  return parseSinaRoll(html);
}

// ── 1b. 离线 mock（无网络/无 GLM 也能验证聚合与落盘形状）────────────────────
function buildMockEvents() {
  // 预置一批带板块/方向/强度的事件，确定性验证聚合逻辑（不调 GLM）
  return [
    { headline: '公募、外资密集出手！持续布局港股创新药', date: '2026-10-24', sectors: ['创新药', 'CXO'], direction: 'positive', intensity: 0.7, reason: '资金流入创新药' },
    { headline: '美股科技巨头一份财报，引爆AI股抛售潮', date: '2026-10-24', sectors: ['AI', '算力', '半导体'], direction: 'negative', intensity: 0.8, reason: '美股科技利空传导' },
    { headline: '市场一夜不平静：金价跌破4000美元，油价大涨', date: '2026-10-24', sectors: ['黄金', '石油', '航空'], direction: 'negative', intensity: 0.6, reason: '金价跌利空黄金、油价涨利空航空' },
    { headline: '国产机器人出口迎爆发式增长', date: '2026-10-24', sectors: ['机器人'], direction: 'positive', intensity: 0.7, reason: '出口高增' },
    { headline: '飞天茅台零售均价小涨 洋河梦之蓝M6+三连跌创月新低', date: '2026-10-24', sectors: ['白酒'], direction: 'negative', intensity: 0.5, reason: '批价下行' },
    { headline: '一油轮在霍尔木兹海峡附近遇袭 船舶单周通航量下降', date: '2026-10-24', sectors: ['军工', '航运', '石油'], direction: 'positive', intensity: 0.6, reason: '地缘紧张' },
    { headline: '报道：美国将部分外交人员及其家属撤离中东驻地', date: '2026-10-24', sectors: ['军工'], direction: 'positive', intensity: 0.4, reason: '地缘升温' },
    { headline: '道指跌超650点！芯片股反弹', date: '2026-10-24', sectors: ['半导体'], direction: 'positive', intensity: 0.4, reason: '芯片反弹' },
  ];
}

// ── 2. GLM 分类（OpenAI 兼容协议）────────────────────────────────────────
function glmConfig() {
  const API_URL = process.env.LLM_API_URL
    || ((process.env.LLM_MODEL || '').startsWith('glm') ? 'https://open.bigmodel.cn/api/paas/v4' : '');
  return { API_URL, API_KEY: process.env.LLM_API_KEY || '', MODEL: process.env.LLM_MODEL || '' };
}

const SYSTEM = `你是 A 股宏观/行业新闻分析师。我会给你一批财经新闻标题（含日期，来自滚动新闻），请逐条判断它对 A 股板块/概念的影响。

要求：
1. sectors：从给定「板块列表」中选择最相关的 1~3 个板块；若新闻对 A 股无明确板块影响，填 []。
2. direction：positive=利好、negative=利空、neutral=中性（无关或尚不确定）。
3. intensity：影响强度 0~1（轻微 0.2~0.4，中等 0.5~0.7，重大 0.8~1）。
4. reason：一句话说明影响逻辑（≤40 字）。

映射提示（务必代入）：美股科技/AI 财报利空 → AI/算力/半导体/消费电子 利空；美股科技强 → 上述 利好；
油价大涨 → 石油石化/航运 利好、航空 利空；金价大跌 → 黄金 利空；地缘紧张/冲突 → 军工/石油 利好；
创新药政策或资金流入 → 创新药/CXO 利好；白酒批价下行 → 白酒 利空；机器人/低空经济政策或出口高增 → 对应板块 利好；
央行降准降息/财政扩张 → 券商/地产/基建 利好；监管处罚/立案 → 相关个股或板块 利空。

只输出一个 JSON 数组（不要任何其他文字），元素：
{"headline":"原标题","date":"YYYY-MM-DD","sectors":["板块"],"direction":"positive|negative|neutral","intensity":0.0,"reason":""}`;

// 2026-12-03 加固：GLM 偶尔漏转义长标题里的引号 → 原实现「一处坏、整批 10 条废」，
//   12-02 21:00 补抓即因此降级。先严格解析；失败时按平衡括号切出顶层 {...} 逐个严格解析，
//   只保留真合法条目——不补齐字段、不猜值、不重试 LLM（不增加任何 Token 成本）。
//   partial=true 仍计入 degraded，绝不把抢救出的残缺样本冒充全量情绪。
export function parseGlmClassificationArray(chat) {
  const text = String(chat || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const bracket = text.match(/\[[\s\S]*\]/);
  for (const c of bracket ? [bracket[0], text] : [text]) {
    try {
      const parsed = JSON.parse(c);
      if (Array.isArray(parsed)) return { items: parsed, partial: false, dropped: 0 };
    } catch { /* 试下一个候选 */ }
  }
  const chunks = [];
  let start = -1, depth = 0, inStr = false, esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (start < 0) {
      if (ch === '{') { start = i; depth = 1; inStr = false; esc = false; }
      continue;
    }
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { chunks.push(text.slice(start, i + 1)); start = -1; }
    }
  }
  const items = [];
  let dropped = 0;
  for (const chunk of chunks) {
    try { items.push(JSON.parse(chunk)); } catch { dropped += 1; }
  }
  if (!items.length) throw new Error('分类响应 JSON 损坏且无可抢救条目');
  return { items, partial: true, dropped };
}

async function callGLM(items, { API_URL, API_KEY, MODEL }, newsDate) {
  // 军规#3：写死当前时间，防止 GLM 用训练记忆替今日判断（防穿越）
  const user = `当前时间：${newsDate}（以下为当日滚动新闻，请据此而非训练记忆判断）。\n\n板块列表：${SECTORS.join('、')}\n\n新闻（编号. [日期] 标题）：\n`
    + items.map((it, i) => `${i + 1}. [${it.date}] ${it.headline}`).join('\n');
  const chat = await fetchWithRetry(`${API_URL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: user },
      ],
      temperature: 0.2,
      max_tokens: 1500,
    }),
    timeout: 90000,
    read: async (r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await safeJson(r);
      const text = j?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new Error('返回无 content');
      return text;
    },
  }, 3, 2000);
  let parsed;
  try {
    parsed = parseGlmClassificationArray(chat);
  } catch (e) {
    console.error(`[macro-sent] ⚠ 分类响应完全无法解析：${e.message}；原始片段：${chat.slice(0, 240).replace(/\s+/g, ' ')}`);
    throw e;
  }
  if (parsed.partial) {
    console.error(`[macro-sent] ⚠ 批次响应部分损坏：抢救 ${parsed.items.length} 条 / 丢弃 ${parsed.dropped} 条（本批仍按 degraded 计）；原始片段：${chat.slice(0, 240).replace(/\s+/g, ' ')}`);
  }
  return parsed;
}

// ── 2b. GLM 生成「游资复盘黑话」（场景二·暗黑系口吻，纯情绪吐槽，不涉建议）──
const BLACKTALK_SYSTEM = `你是 A 股游资圈摸爬滚打十年的老炮，说话市井、接地气、带情绪节奏感。
任务：根据今天板块情绪快照，写一句「盘后游资复盘暗语」给散户提个醒。
要求：
1. ≤50 字，可带 1~2 个 emoji，口语化、像群里老哥吐槽，不要书面官话。
2. 必须且只能基于给出的「多头主线 / 空头压制 / 宏观情绪」来写；只可使用上面列出的板块名，严禁引入任何未列出的板块或个股（防训练记忆穿越）。
3. 纯情绪节奏吐槽，严禁给出具体买卖建议或个股代码。
4. 可以泼冷水（题材高潮次日易分歧、别上头、控制仓位），但别制造恐慌。

只输出一个 JSON 对象（不要任何其他文字、不要 Markdown 代码块）：{"blackTalk":"..."}`;

async function callBlackTalk(ctx, { API_URL, API_KEY, MODEL }, newsDate) {
  const user = `当前时间：${newsDate}（据此而非训练记忆）。
今日板块情绪快照：
- 宏观情绪：${ctx.macroLabel}（分 ${ctx.macroSentiment}）
- 多头主线：${ctx.topBull || '无'}
- 空头压制：${ctx.topBear || '无'}
- 涉及板块 ${ctx.sectorCount} 个

写一句游资复盘暗语：`;
  const chat = await fetchWithRetry(`${API_URL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: BLACKTALK_SYSTEM },
        { role: 'user', content: user },
      ],
      temperature: 0.85,
      max_tokens: 200,
    }),
    timeout: 60000,
    read: async (r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await safeJson(r);
      const text = j?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new Error('返回无 content');
      return text;
    },
  }, 3, 2000);
  // 解析：优先整段 JSON 对象；否则抓首个 {...}；再退而求其次当裸字符串。
  const cleaned = chat.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try { const o = JSON.parse(cleaned); if (o && typeof o.blackTalk === 'string' && o.blackTalk.trim()) return o.blackTalk.trim(); } catch { /* fallthrough */ }
  const m = cleaned.match(/\{[\s\S]*?\}/);
  if (m) { try { const o = JSON.parse(m[0]); if (o && typeof o.blackTalk === 'string' && o.blackTalk.trim()) return o.blackTalk.trim(); } catch { /* fallthrough */ } }
  const bare = cleaned.replace(/^["']|["']$/g, '');
  return bare.length ? bare : null;
}

// ── 3. 聚合为板块情绪因子 ───────────────────────────────────────────────
function aggregate(events) {
  const dirSign = (d) => (d === 'positive' ? 1 : d === 'negative' ? -1 : 0);
  const bySector = new Map();
  let signedSum = 0, nAll = 0, intensitySum = 0, nSector = 0;
  for (const e of events) {
    const s = dirSign(e.direction);
    const it = Number(e.intensity);
    const intens = Number.isFinite(it) ? Math.max(0, Math.min(1, it)) : 0.3;
    nAll += 1;
    if (s !== 0) { signedSum += s * intens; intensitySum += intens; nSector += 1; }
    for (const sec of (Array.isArray(e.sectors) ? e.sectors : [])) {
      if (!sec) continue;
      const g = bySector.get(sec) || { sector: sec, signedSum: 0, count: 0, bullish: 0, bearish: 0, neutral: 0, headlines: [] };
      g.signedSum += s * intens;
      g.count += 1;
      if (e.direction === 'positive') g.bullish += 1;
      else if (e.direction === 'negative') g.bearish += 1;
      else g.neutral += 1;
      if (g.headlines.length < 4) g.headlines.push(e.headline);
      bySector.set(sec, g);
    }
  }
  const clamp = (x) => Math.max(-1, Math.min(1, x));
  const sectors = [...bySector.values()]
    .map((g) => {
      const score = g.count ? clamp(g.signedSum / g.count) : 0;
      return {
        sector: g.sector,
        score: Math.round(score * 100) / 100,
        score100: Math.round((score + 1) * 50),
        newsCount: g.count, bullish: g.bullish, bearish: g.bearish, neutral: g.neutral,
        headlines: g.headlines,
      };
    })
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || b.newsCount - a.newsCount);

  const overall = nAll ? clamp(signedSum / nAll) : 0;
  const label = overall > 0.15 ? '偏多' : overall < -0.15 ? '偏空' : '中性';
  const confidence = nSector ? Math.round((intensitySum / nSector) * 100) / 100 : 0;
  const topBull = sectors.filter((s) => s.score > 0.2).slice(0, 5)
    .map((s) => `${s.sector}(+${s.score})`).join('、') || '无';
  const topBear = sectors.filter((s) => s.score < -0.2).slice(0, 5)
    .map((s) => `${s.sector}(${s.score})`).join('、') || '无';
  const reason = `利好板块：${topBull}；利空板块：${topBear}`;
  return {
    macro: { sentiment: Math.round(overall * 100) / 100, score100: Math.round((overall + 1) * 50), label, confidence, reason },
    sectors,
    topBull,
    topBear,
  };
}

function getAsOfDate() {
  try {
    const arch = decodeArchive(JSON.parse(readFileSync(new URL('../data/archive.json', import.meta.url), 'utf8')));
    const days = (arch.all_days || []).filter((d) => d && d.trade_date);
    if (days.length) return days[days.length - 1].trade_date;
  } catch { /* 无档案 → 退回今天 */ }
  return todayBeijing();
}

function writePayload({ asOfDate, newsDate, model, macro, sectors, events, scanned, scannedOk, source, degraded, blackTalk, cachedFrom, note }) {
  const payload = {
    kind: 'macro-sector-sentiment-latest',
    version: 1,
    asOfDate,                 // 证据锚点 = 档案最近交易日（防伪）
    newsDate,                 // 新闻实际日期
    generatedAt: bjStamp(),
    cachedFrom: cachedFrom || null,   // 缓存复用时=LLM 结论首次生成时刻（可复现审计）
    model: degraded ? null : model,
    macro,
    sectors,
    events,                   // 全量逐条判定（审计用）
    scanned,
    scannedOk: scannedOk ?? scanned,  // 实际成功分类条数（部分失败时 < scanned）
    source,
    degraded: !!degraded,
    blackTalk: degraded ? null : (blackTalk || null),
    note: note || (degraded
      ? '新闻抓取/GLM 获取失败兜底档（中性占位，不冒充真实情绪）。'
      : '板块情绪因子：新闻→GLM 映射板块/方向/强度→聚合。消费端按 signals.sectorSentiment 注入；'
        + 'score∈[-1,1]，score100∈[0,100]，仅作参考，不独立生成买卖信号。'),
  };
  atomicWriteJSON(fileURLToPath(OUT), JSON.stringify(payload, null, 1));
  return payload;
}

// ── 4. 主流程 ───────────────────────────────────────────────────────────
async function main() {
  const asOfDate = getAsOfDate();
  const { API_URL, API_KEY, MODEL } = glmConfig();

  let rawItems, source, newsDate;
  if (MOCK) {
    rawItems = buildMockEvents();
    source = 'mock';
    newsDate = asOfDate;
  } else {
    try {
      rawItems = (await fetchSinaRoll()).slice(0, LIMIT);
      source = 'sina-roll';
      newsDate = rawItems[0]?.date || asOfDate;
    } catch (e) {
      console.error(`[macro-sent] ⚠ 新闻抓取失败：${e && e.message ? e.message : e}——兜底落中性档（不阻塞 EOD）`);
      writePayload({ asOfDate, newsDate: asOfDate, model: MODEL, macro: { sentiment: 0, score100: 50, label: '中性', confidence: 0, reason: '新闻抓取失败，默认中性' }, sectors: [], events: [], scanned: 0, source: 'sina-roll', degraded: true });
      process.exit(0);
    }
  }
  console.log(`[macro-sent] 新闻源=${source} 抓取 ${rawItems.length} 条 | 模式=${MOCK ? 'mock（预置事件）' : 'real（新浪滚动）'}`);

  /* 【2026-11-20 缓存治根（拍板）】同日两次跑利好整个换血（11-19 实录：18:38 版
   * AI/算力 0.3x → 21:07 版白酒/食品 0.7）的根因=输入不确定（sina-roll 窗口条数/
   * 时点浮动）+LLM 无缓存——重跑即重新采样。以「数据日+新闻快照哈希」为键缓存
   * LLM 结论：同日同快照直接复读（可复现），FORCE 才真重跑。diff 进构建日志。 */
  const FORCE = process.argv.includes('--force');
  const newsHash = stableHash(rawItems.map((x) => ({ d: x.date, h: x.headline })));
  if (!MOCK && !FORCE) {
    const cached = loadCache('macro-sector', asOfDate, newsHash);
    if (cached && Array.isArray(cached.events) && cached.events.length) {
      const other = findSameDayOther('macro-sector', asOfDate, newsHash);
      if (other) console.log(`[macro-sent] ⚠ 同日已有异快照缓存（旧 ${other.hash} → 新 ${newsHash}）——新闻窗口漂移，本次以新快照缓存为准（diff 供排查）`);
      console.log(`[macro-sent] 缓存命中（${asOfDate}/${newsHash}，LLM 结论于 ${cached.cachedAt} 生成）——复读跳过 GLM，输出可复现`);
      const agg = aggregate(cached.events);
      const payload = writePayload({ asOfDate, newsDate, model: MODEL, macro: agg.macro, sectors: agg.sectors, events: cached.events, scanned: rawItems.length, source, degraded: false, blackTalk: cached.blackTalk ?? null, cachedFrom: cached.cachedAt });
      console.log(`[macro-sent] 宏观 ${payload.macro.label}(${payload.macro.sentiment}) | 板块 ${payload.sectors.length} 个 | 黑话=${payload.blackTalk ? '有' : '模板兜底'}（缓存复用）`);
      return;
    }
  }

  let events;
  let failedBatches = 0;   // 整批失败计数（下游据此判 degraded，不把部分结果冒充完整）
  let salvageBatches = 0;  // JSON 部分损坏但抢救成功的批次；同样按 degraded 计，不冒充全量
  if (MOCK) {
    events = rawItems;
  } else {
    if (!API_URL || !API_KEY || !MODEL) {
      console.error('[macro-sent] ⚠ 缺 LLM 配置，无法分类（退出非 0，不落空档）。请设置：');
      console.error('    LLM_API_URL / LLM_API_KEY / LLM_MODEL');
      process.exit(2);
    }
    events = [];
    const BATCH = 10;
    for (let i = 0; i < rawItems.length; i += BATCH) {
      const batch = rawItems.slice(i, i + BATCH);
      console.log(`[macro-sent] 分类批次 ${Math.ceil((i + 1) / BATCH)}/${Math.ceil(rawItems.length / BATCH)}…`);
      try {
        const { items: arr, partial } = await callGLM(batch, { API_URL, API_KEY, MODEL }, newsDate);
        if (partial) salvageBatches += 1;
        (Array.isArray(arr) ? arr : []).forEach((x) => {
          if (x && typeof x.headline === 'string') {
            events.push({
              headline: x.headline,
              date: x.date || asOfDate,
              sectors: Array.isArray(x.sectors) ? x.sectors.filter((s) => SECTORS.includes(s)) : [],
              direction: x.direction === 'positive' || x.direction === 'negative' ? x.direction : 'neutral',
              intensity: Number(x.intensity) || 0.3,
              reason: typeof x.reason === 'string' ? x.reason.slice(0, 60) : '',
            });
          }
        });
      } catch (e) {
        failedBatches += 1;
        console.error(`[macro-sent] ⚠ 批次分类失败：${e && e.message ? e.message : e}（继续，不阻塞；本轮降级）`);
      }
      await new Promise((r) => setTimeout(r, 1500)); // 错峰，降低 GLM 免费档限流/超时概率
    }
    if (!events.length) {
      console.error('[macro-sent] ⚠ 全部批次分类失败——兜底落中性档（不阻塞 EOD）');
      writePayload({ asOfDate, newsDate, model: MODEL, macro: { sentiment: 0, score100: 50, label: '中性', confidence: 0, reason: 'GLM 分类失败，默认中性' }, sectors: [], events: [], scanned: rawItems.length, source, degraded: true });
      process.exit(0);
    }
  }

  const { macro, sectors, topBull, topBear } = aggregate(events);
  // 游资复盘黑话：独立 GLM 小调用（不污染分类数组，守军规#2）；失败则沿用 SPA 模板兜底。
  let blackTalk = null;
  if (MOCK) {
    blackTalk = '题材轮得飞起，前排加速后排掉队，别追高接飞刀，留点子弹等分歧。';
  } else if (API_URL && API_KEY && MODEL) {
    try {
      const topBullCtx = sectors.filter((s) => s.score > 0.2).slice(0, 15).map((s) => `${s.sector}(+${s.score})`).join('、') || '无';
      const topBearCtx = sectors.filter((s) => s.score < -0.2).slice(0, 10).map((s) => `${s.sector}(${s.score})`).join('、') || '无';
      blackTalk = await callBlackTalk({
        macroLabel: macro.label, macroSentiment: macro.sentiment,
        topBull: topBullCtx, topBear: topBearCtx, sectorCount: sectors.length,
      }, { API_URL, API_KEY, MODEL }, newsDate);
    } catch (e) {
      console.error(`[macro-sent] ⚠ 黑话生成失败：${e && e.message ? e.message : e}（沿用模板兜底）`);
    }
  }
  // 降级显式化（2026-11-28）：任一分类批次失败 → degraded=true，
  // 下游按 degraded!==true 才采信，绝不把部分样本冒充全量情绪。缓存亦不固化失败档。
  const macroDegraded = failedBatches > 0 || salvageBatches > 0;
  const payload = writePayload({
    asOfDate, newsDate, model: MODEL, macro, sectors, events,
    scanned: rawItems.length, scannedOk: events.length, source,
    degraded: macroDegraded, blackTalk,
    note: macroDegraded
      ? `⚠ ${failedBatches} 个分类批次整批失败、${salvageBatches} 个批次部分损坏后抢救：板块情绪基于残缺样本（成功 ${events.length}/${rawItems.length} 条），不可作完整结论；已按 degraded 标记。`
      : undefined,
  });
  if (!macroDegraded) {
    /* 缓存 LLM 结论（同日同快照复读用；degraded 分支不缓存——失败兜底不可固化） */
    saveCache('macro-sector', asOfDate, newsHash, { events, blackTalk, macro });
    console.log(`[macro-sent] LLM 结论已缓存（${asOfDate}/${newsHash}）——同日重跑将复读`);
  } else {
    console.log(`[macro-sent] ⚠ 本轮降级（${failedBatches} 批整批失败 / ${salvageBatches} 批部分抢救），不写缓存，下轮重跑`);
  }
  console.log(`[macro-sent] 黑话：${blackTalk || '（模板兜底）'}`);
  console.log(`[macro-sent] ${asOfDate} 宏观情绪=${payload.macro.label}(${payload.macro.sentiment}) | 涉及板块 ${sectors.length} 个`);
  sectors.slice(0, 8).forEach((s) => console.log(`   ${s.sector}: ${s.score} (${s.newsCount}条, 多${s.bullish}/空${s.bearish})`));
  console.log(`[macro-sent] 写出 ${fileURLToPath(OUT)}`);
}

// 仅直接执行时跑主流程；被测试 import 时不触发抓取/LLM（2026-12-03 加固同批补）
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('[macro-sent] 致命错误：', e); process.exit(1); });
}

export { parseSinaRoll, SECTORS, aggregate, buildMockEvents };
