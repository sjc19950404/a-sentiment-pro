// ── 推送文本渲染 · 纯函数层（零 Node 依赖，2026-10-07 抽取）────────────────
//
// 从 src/ai_report_push.js 抽出：PUSH_CONSTS + renderPushText + 行内格式助手。
//   动机：Cloudflare Worker 推送代理（决议 2 的「复制 → 云端推送」）与页面
//   即时轨都要渲染推送文案，而 ai_report_push.js import 了 node:fs/crypto/path
//   ——静态依赖会整棵进 bundle。本模块**零 import**，Node/Worker/浏览器三端
//   通用；Node 侧由 ai_report_push.js re-export，既有 import 路径零改动。
//
// 渲染纪律：缺失用 — 而非 0（与报告 null 纪律一致）；四类各一版 + 通用尾注。
export const PUSH_CONSTS = {
  STATE_TTL_MS: 30 * 86400 * 1000, // 指纹记忆 30 天（对齐 scripts/alert_channel.mjs SEEN_TTL）
  STATE_CAP: 400,                  // 状态文件条目上限（防无限增长）
  MSG_CAP: 2000,                   // 企微 text ~2048 字节，留余量
  FRESH_WINDOW_MS: 15 * 60 * 1000, // --latest 新鲜度窗口：只推"本次运行刚生成"的报告
  WEBHOOK_ENV: 'OPS_WEBHOOK',      // 复用现有运维通道 secret
  // 盘前"数据截至"附注阈值（自然日）：gap>3 才附"假期无更新"。周末 gap=3 不附——
  // 每周一都带"假期"字样是周性噪音，且"数据截至 X 收盘"基础行已消歧（2026-10-07
  // 用户提议 >1 天附注，按噪音权衡定 3，一行可改；调 1 即恢复用户原提议）。
  STALE_NOTE_GAP_DAYS: 3,
};

// ── 全中文渲染（2026-10-10 用户指令「群推送不用英文」）──────────────────────
// 契约英文枚举只在渲染层翻译，数据层键值不动（决议 7 契约稳定）；未收录的
//   枚举原样透出（不猜）；event:* 未知事件统一「事件触发」。
const POSITION_LABELS = { aggressive: '进攻', neutral: '中性', defensive: '防守', wait: '观望' };
const TRIGGER_LABELS = {
  manual: '手动触发',
  test_push: '测试推送',
  dispatch: '延迟补推',
  'event:circuit_breaker': '熔断警报',
  'event:trend_switch': '趋势切换',
};
const zhLabel = (v, map) => (v == null ? '—' : (map[v] ?? (String(v).startsWith('event:') ? '事件触发' : v)));

/**
 * OPS_WEBHOOK secret 值清洗（2026-10-10 线上真实踩坑根治）。
 * 背景：secret 经管道写入时混入两个 U+FEFF（BOM），Worker fetch 报
 *   Invalid URL → 502，GitHub Actions 判校验失败。消费端（Worker
 *   push_proxy / CI ai_report_push）读 secret 一律过本函数——无论写入
 *   路径怎么污染，读到的都是干净 URL（写入侧另有 scripts/set_ops_webhook.mjs
 *   固化码位验证，双层防御）。
 * 规则：剥零宽家族（BOM/零宽空格/方向覆盖/软连字符）→ 剥首尾控制与空白；
 *   内部仍残留控制字符 = 重度污染，拒绝（静默修复会掩盖问题）；
 *   须以 https:// 开头（企微 webhook 纪律），否则 null。
 * 消费端契约：raw 为空 → 走「未配置」静默分支；raw 非空但清洗后 null →
 *   明确报「值非法」，**不得**降级为静默跳过（那是静默丢推送）。
 */
export function sanitizeWebhookUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let s = raw.replace(/[\uFEFF\u200B-\u200F\u202A-\u202E\u2060\u00AD]/g, '');
  s = s.replace(/^[\u0000-\u0020\u007F]+|[\u0000-\u0020\u007F]+$/g, '');
  if (/[\u0000-\u001F\u007F]/.test(s)) return null;
  return /^https:\/\//.test(s) ? s : null;
}

// 北京时区（UTC+8）格式化采集时间（generated_at ISO → YYYY-MM-DD HH:MM；缺失 → —）。
// 2026-10-12 用户指令：每条推送标注数据采集的日期和时间，从今起长期生效。
// 该字段已排除在去重指纹（fingerprintOf/stableOf）之外，加注不影响防风暴判定。
const formatBJ = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const bj = new Date(d.getTime() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
};
const pct = (v, digits = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(digits)}%`);
// 幅度口径（回撤等按定义非负的量）：不带正负号——pct 的「非负加 +」会把回撤渲染成
// 「+0.76%」，读起来像收益（2026-11-29 读者误判实证，顺手修渲染）
const pctMag = (v, digits = 2) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(digits)}%`);
const txt = (v) => (v == null ? '—' : String(v));
const overseas = (p, key) => {
  const it = (p.overseas || []).find((q) => q && q.key === key);
  if (!it) return '—';
  // 富时A50 夜盘未收（抓取时点早于北京 05:15）→ 显式标注，绝不取盘中瞬时价冒充收盘
  if (it.nightOpen) return '夜盘未收';
  const v = pct(it?.chgPct);
  // 陈旧但保留（validateExternal 混合策略）：强制追加历史缓存标注，杜绝误读为今日。
  return it?.cacheNote ? `${v}${it.cacheNote}` : v;
};
// 估值展示：PE 优先、PB 回退、双缺 → —（fundamentals 键常驻 null 占位，
// 数据源接入后自动展示——决议 8「键常驻，不改 schema」口径）。
const valoOf = (c) => {
  const f = c?.fundamentals || {};
  // 全中文（2026-10-10）：PE/PB → 市盈率/市净率（中文财经标准用语）
  if (f.pe != null) return `市盈率 ${f.pe}`;
  if (f.pb != null) return `市净率 ${f.pb}`;
  return '—';
};
// 百分数值口径（9.99 = +9.99%）直拼——不过 pct()（那是分数口径 ×100）。
const pctRaw = (v) => v != null && Number.isFinite(+v) ? `${+v >= 0 ? '+' : ''}${+v}%` : '—';
// 候选池清单展开（2026-10-09 用户指令）：纯数字摘要升级为逐股清单，正文 Top 10。
//   字段口径：代码/名称/入选理由/盘中涨幅是 buildCandidatePool 真实字段；
//   综合得分（c.score）数据层暂无——按「缺失用 —，不造数」纪律占位，
//   接入后自动展示。排序沿用数据层既定口径（buildCandidatePool 按连板数
//   降序），渲染层不重排。
const poolBlock = (sim, o = {}) => {
  const pool = Array.isArray(sim?.candidate_pool) ? sim.candidate_pool : [];
  // 0 只显式报（2026-10-09 用户指令）：绝不静默省略候选池段、绝不凑数塞垃圾。
  //   emptyNote（2026-10-10 双池拆分）：连板池与趋势池各自的缺席话术。
  if (!pool.length) return [`${o.poolLabel ?? '候选池'} 0 只 · ${o.emptyNote ?? '今日无符合条件标的（宁缺毋假）'}`];
  const top = pool.slice(0, o.topN ?? 10); // 正文展示 Top N（默认 10；双池后盘中各 5——防 2000 字节闸截断丢整池）
  const label = o.poolLabel ?? '候选池';
  const sortLabel = o.sortLabel ?? '按连板数排序';
  // 紧凑模式（任务二盘中候选池）：口径进标题行、个股行只留代码/名称/得分/题材/
  //   入选要点/估值/盘中——10 只 CJK 展开后字符闸挡不住字节超限，行内瘦身必要。
  const compact = !!o.compact;
  // ⚠ 标题与标的必须一致（2026-10-10 用户指令）：criteria 必须逐字等于该池的实际
  //   筛选条件——连板池标题绝不出现「涨幅3-7%/未涨停」（连板池不套这两条），
  //   趋势池标题含全四条。标题冒充口径 = 推送造假。
  const criteria = o.criteria ? ` · ${o.criteria}` : '';
  const lines = [`${label} ${pool.length} 只（${sortLabel}，前 ${top.length} 名${criteria}）：`];
  // 封单额格式化（连板池专用，P0）：东财 fund 原值（元）→ 亿/万可读；缺席 → 段落省略
  //   （宁缺毋假，不造数）；负值原样（异常信号如实展示）。
  const fmtSeal = (v) => v == null ? null
    : v >= 1e8 ? `封单 ${(v / 1e8).toFixed(2)} 亿`
      : v >= 1e4 ? `封单 ${Math.round(v / 1e4)} 万`
        : `封单 ${Math.round(v)} 元`;
  top.forEach((c, i) => {
    const theme = Array.isArray(c?.themes) ? c.themes.filter(Boolean).join('/') : (c?.themes || null);
    const intr = c?.intraday_chg != null && Number.isFinite(+c.intraday_chg)
      ? ` · 盘中 ${pctRaw(c.intraday_chg)}` : '';
    const score = c?.score != null ? c.score : '—';
    // 连板池独立展示（P0 双池物理拆分）：梯队分（连板高度0.6+主力0.4，与趋势池量价
    //   评分物理独立）+ 封单质量（东财 fund 真实额）——趋势池条目两字段缺席自然省略。
    const streakBits = [
      c?.streak_score != null ? `梯队分 ${c.streak_score}` : null,
      fmtSeal(Number.isFinite(+c?.seal_amount) ? +c.seal_amount : null),
    ].filter(Boolean).join(' · ');
    // 数据完整度标记（2026-10-09 用户指令）：题材/估值/资金三要素清点，行尾直标——
    //   ✅ 齐全 / ⚠️ 缺X（缺啥标啥）。仅盘中候选池（任务二）携带该字段。
    const comp = c?.data_completeness;
    const mark = !comp ? '' : comp.level === 'full' ? ' · ✅' : ` · ⚠️ 缺${(comp.missing || []).join('/')}`;
    if (compact) {
      // 连板池行（streakMode）：梯队分 + 封单（与趋势池综合得分物理独立，绝不混渲染）；
      //   趋势池行：综合得分（量价/资金流口径）。
      const scoreBit = o.streakMode
        ? (c?.streak_score != null ? `梯队分 ${c.streak_score}` : '梯队分 —')
        : `得分 ${score}`;
      const sealBit = o.streakMode && Number.isFinite(+c?.seal_amount) ? ` · ${fmtSeal(+c.seal_amount)}` : '';
      lines.push(` ${i + 1}. ${txt(c?.code)} ${txt(c?.name)} · ${scoreBit} · `
        + `${theme ? `题材：${theme} · ` : ''}${c?.selection_reason || '入选理由 —'}${sealBit} · ${valoOf(c)}${intr}${mark}`);
    } else {
      lines.push(` ${i + 1}. ${txt(c?.code)} ${txt(c?.name)} · ${c?.streak_score != null ? `梯队分 ${c.streak_score}` : `得分 ${score}`} · `
        + `${theme ? `题材：${theme} · ` : ''}${c?.selection_reason ? `入选：${c.selection_reason}` : '入选理由 —'}`
        + `${c?.seal_amount != null ? ` · ${fmtSeal(+c.seal_amount)}` : ''}`
        + ` · 估值 ${valoOf(c)}${intr}`);
    }
  });
  return lines;
};
const simBlock = (p, o = {}) => {
  const sim = p.simulation_stock;
  if (!sim?.sentiment_cycle) return [];
  const sc = sim.sentiment_cycle;
  // 全中文（2026-10-10）：英文枚举不进文案——phase_label 缺席（映射外状态）→
  //   「未知周期」占位（warning_signals 已如实披露 raw 值，推送层不重复英文化）。
  const phase = sc.phase_label ?? '未知周期';
  // 实时情绪（2026-10-10 用户指令「情绪标签不能只输出 recover/发酵期」）：盘中报告
  //   优先渲染 rolling.emotion 六状态（当日涨停池明细现算）；缺席回落昨收口径五期标签
  //   ——两行互斥不并存，读者不会把昨收标签误当今日状态。
  const le = sim.live_emotion && sim.live_emotion.emotion ? sim.live_emotion : null;
  const phaseLine = le
    ? `情绪周期(盘中实时): ${le.emotion === 'no_data' ? '无数据' : le.emotion} · 强度 ${le.score != null ? le.score : '—'}`
    : `情绪周期: ${phase}`;
  // 收盘倒计时降级（2026-10-10 用户指令）：距收盘<30分钟 → 趋势池标签换「明日观察池」，
  //   口径行同步换降级说明——标题=语义（明日观察，不作当日买入依据），不冒充当日趋势口径。
  const degraded = sim.trend_pool_mode === 'tomorrow_watch';
  const label = degraded ? '明日观察池' : (o.poolLabel ?? '候选池');
  // 双池（2026-10-10 拆分）：盘中实时报告带连板池（streak_pool 是数组才渲染——
  //   盘后 pain 连板口径报告无此字段，行为不变）。连板池在前（情绪核心），
  //   趋势池在后；两块标题各自携带自己的筛选口径（标题与标的必须一致）。
  const streak = Array.isArray(sim.streak_pool) ? sim.streak_pool : null;
  const counts = streak
    ? `连板池 ${streak.length} · ${label} ${sim.candidate_pool?.length ?? 0} 只`
    : `${label} ${sim.candidate_pool?.length ?? 0} 只`;
  // 置信度显式标签（2026-10-10 用户指令）：三态，与 push_verification 台账同源——
  //   不发明新数据，只把已有审计结论显式化。opts.confidence 由调用方派生（intraday
  //   分支从 report.push_verification 算），缺席（盘后/旧档）则不渲染，行为不变。
  const confTag = o.confidence ? ` · 置信度 ${o.confidence}` : '';
  return [`${phaseLine} · 建议仓位: ${zhLabel(sim.position_suggestion, POSITION_LABELS)} · ${counts}${confTag}`,
    ...(streak ? poolBlock({ candidate_pool: streak }, {
      poolLabel: '连板池', sortLabel: '按梯队分排序', compact: !!o.compact, topN: o.topN, streakMode: true,
      // 连板池口径（P0 双池物理拆分，标题=实际筛选逐字一致）：白名单 = 昨日涨停
      //   （lbc≥2 蕴含）且今日非一字（fbt>09:25）。「涨幅3-7%/未涨停」绝不出现——
      //   连板本就意味着当日涨停（10-09 实盘事故：趋势池文案套连板股，严重自相矛盾）。
      criteria: '连板≥2 · 今日非一字 · 量比>2 · 主力净流入为正',
      emptyNote: '今日无符合条件连板标的（宁缺毋假）',
    }) : []),
    ...poolBlock(sim, degraded ? {
      ...o,
      poolLabel: '明日观察池',
      criteria: '原四条件筛选·距收盘不足30分钟自动降级（明日观察，不作当日买入依据）',
    } : o)];
};
// 任务一（2026-10-09 拆分）：盘前观察清单——昨收口径只呈现事实，不含操作建议。
//   数据源物理隔离：只读昨收档（pain 连板梯队），与任务二（盘中实时候选池）互不掺和。
const watchlistBlock = (p) => {
  const w = p.watchlist;
  if (!w) return [];
  const lines = [];
  if (Array.isArray(w.ladder) && w.ladder.length) {
    lines.push(`今日观察清单（昨收口径 · ${w.ladder.length} 只，不含操作建议）：`);
    w.ladder.forEach((s, i) => {
      lines.push(` ${i + 1}. ${txt(s.code)} ${txt(s.name)} · ${s.lb != null ? `${s.lb} 连板` : '—'}`
        + ` · ${s.kept == null ? '晋级 —' : s.kept ? '晋级成功' : '晋级失败'} · 当日 ${pctRaw(s.chg)}`
        + `${s.appearances != null ? ` · 上榜 ${s.appearances} 次` : ''}`);
    });
  } else {
    lines.push('今日观察清单：昨收连板梯队缺席（数据源未就绪，不造数）');
  }
  // 最高连板/炸板率不在此渲染——case 体已有带 sim→watchlist 回退的同一行，避免重复。
  return lines;
};

/**
 * 报告 → 企微 text 消息（简版；完整 JSON/页面视图不进推送）。
 * 四类各自的行集 + 候选池清单 + 通用免责尾注（工程健康告警不进决策正文）。
 */
export function renderPushText(report) {
  const p = report?.payload || {};
  const lines = [];
  switch (report?.report_type) {
    case 'pre_market':
      lines.push(`【AI 盘前 · 今日观察清单】${report.date}`);
      { // 数据截至标注（2026-10-07 拍板 · 2026-10-13 修正）：盘前报告恒为**上一交易日
        // 收盘口径**，但头部日期现为生成当日日历日（envelope.date=bjDate），与数据日不同，
        // 读者易误读。故本行点破真实数据日 = payload.date（signals.meta.tradeDate，上一交易日
        // 收盘）；间隔超 3 个自然日（节后首日/小长假）再附"假期无更新"——休市期情绪面本不
        // 产生，非漏抓。间隔按自然日近似（UTC 日界，仅作标注用）。
        const dataDay = Date.parse(`${(p.date || report.date)}T00:00:00Z`);
        const genDay = Date.parse(report.generated_at);
        const gap = Number.isFinite(dataDay) && Number.isFinite(genDay)
          ? Math.floor((genDay - dataDay) / 86400000) : null;
        lines.push(`数据截至 ${txt(p.date || report.date)} 收盘${gap != null && gap > PUSH_CONSTS.STALE_NOTE_GAP_DAYS ? `（距生成 ${gap} 天，假期无更新）` : ''}`);
      }
      { lines.push(...watchlistBlock(p)); }
      lines.push(`前日盈亏 ${pct(p.pnl_daily)} · 累计 ${pct(p.pnl_cumulative)} · 前日净值 ${p.prev_nav != null ? p.prev_nav.toFixed(4) : '—'}`);
      lines.push(`隔夜: 富时A50期货夜盘 ${overseas(p, 'a50')} · 费半 ${overseas(p, 'sox')} · 净敞口分歧 ${txt(p.overnight_exposure?.posGap)}`);
      { // S3-5 外围收盘全景（overnight_exposure 扩展段，聚合一行不逐条罗列）：
        // 任一在场才推（数据源挂/老档无此段 → 整行省略，不留一排 — 的噪音行）。
        // ★ 美股收盘态守卫（2026-10-13 拍板）：非收盘态绝不以陈旧/空值冒充收盘，
        //   改显「美股未收盘·不取盘中」，杜绝把盘前占位读成"外围没动"。
        const oe = p.overnight_exposure || {};
        // 仅当 usReady 显式为 false（快照判定美股未收盘）才改显「美股未收盘·不取盘中」；
        // 字段缺失（老档/旧 fixture）按原行为聚合展示，避免误报。
        // C2（2026-11-09 审计）：盘前 usReady=false 但 prevSessionClose=true 时，
        //   数值是**上一交易日收盘**（quote 层已保证 state=ok 才给值）——照常展示并标「昨收」，
        //   不再一律改显「美股未收盘·不取盘中」（否则 A 股盘后报告的外围永远空白）。
        if (oe.usReady !== false || oe.usPrevSessionClose) {
          const us = oe.us_close || {}, cn = oe.cn_overnight || {};
          if ([us.dji, us.spx, us.ixic, cn.hxc, cn.fxi, oe.cnh_chgPct].some((v) => v != null)) {
            lines.push(`外围收盘: 道 ${pct(us.dji)} · 标普 ${pct(us.spx)} · 纳指 ${pct(us.ixic)}`
              + ` · 金龙 ${pct(cn.hxc)} · 中国大盘ETF ${pct(cn.fxi)} · 离岸人民币 ${pct(oe.cnh_chgPct)}`
              + (oe.usReady === false ? '（美股为上一交易日收盘·今日未收盘）' : ''));
          }
        } else {
          lines.push(`外围收盘: 美股未收盘·不取盘中${oe.usReason ? `（${oe.usReason}）` : ''}`);
        }
      }
      lines.push(`最高连板 ${txt(p.simulation_stock?.sentiment_cycle?.highest_chain ?? p.watchlist?.max_lb)} · 炸板率 ${pct(p.simulation_stock?.sentiment_cycle?.broken_limit_ratio ?? p.watchlist?.broken_limit_ratio)}`);
      break;
    case 'intraday':
      lines.push(`【AI 盘中 · 候选池】${report.date}${report.trigger !== 'schedule' ? ` · ${zhLabel(report.trigger, TRIGGER_LABELS)}` : ''}`);
      // ①（2026-10-27）：盘面快照始终展示（大盘情绪分/涨跌家数/涨停跌停/最高连板），防御期也汇报盘面温度
      if (p.market_context) {
        const hc = p.market_context.highest_chain != null ? p.market_context.highest_chain : (p.watchlist?.max_lb ?? '—');
        const emo = (p.regime && p.regime.score != null) ? p.regime.score : null; // 大盘情绪分（0-100）
        // 2026-10-28 紧急修复：涨跌家数/涨停跌停必须取实时 intraday 快照；若快照滞后/缺失（限流等），
        //   breadth_stale=true → 显式提示“暂不可用（数据滞后）”，绝不输出昨收陈旧值糊弄老板。
        const ud = p.market_context.up_down;
        const udTxt = ud ? `涨跌 ${txt(ud)}` : '涨跌家数：暂不可用（数据滞后，未取实时）';
        const zdt = p.market_context.zt_dt;
        const zdtTxt = zdt ? `涨停/跌停 ${txt(zdt)}` : '涨停/跌停：暂不可用（数据滞后）';
        lines.push(`盘面：情绪 ${emo != null ? Math.round(emo) : '—'} · ${udTxt} · ${zdtTxt} · 最高连板 ${txt(hc)}`);
        // 2026-10-29 兜底源显式披露：盘面/候选宇宙由上次成功快照补全时，让老板一眼看到哪次是兜底出来的
        //   （数据真实性不可糊弄：兜底源本身也是真实抓取值，只标注来源，不冒充实时）。
        const fb = p.market_context?.fallbackUsed;
        if (Array.isArray(fb) && fb.length) {
          lines.push(`盘面数据：兜底自 ${formatBJ(p.market_context?.fallbackFromAt || report.generated_at)} 快照（${fb.join('/')} 由上次成功快照补全，宁缺毋假不冒充实时）`);
        }
      }
      { // 双池推送（P0 双池物理拆分）：连板池白名单（昨日涨停+今日非一字）独立评分
        //   独立模板；趋势池黑名单（滤昨日涨停/今日涨停/一字板）保留四条件描述——
        //   标题=标的一票一致，标题冒充口径 = 推送造假（10-09 实盘事故教训）。
        //   topN=5 ×2 池（2000 字节闸整行回退会砍池尾行，各收 5 防假象）。
        // 置信度（P0 收紧）：结构剔除恒发生（快照无关）——applied 且剔除发生 →
        //   「⛔结构违背剔除 N 只」；applied 零剔除 → 高；有台账未应用（时点核验
        //   跳过且无结构问题）→ 低；无台账（未经校验链）→ 不渲染（不冒充已校验）。
        const pvConf = report.push_verification;
        const rmAll = pvConf ? [...(pvConf.trend?.removed || []), ...(pvConf.streak?.removed || [])] : [];
        const confidence = pvConf?.applied
          ? (rmAll.length ? `高（⛔结构/时点校验剔除 ${rmAll.length} 只后通过）` : '高（逐只核验通过）')
          : pvConf ? '低（时点核验缺席，结构预筛已过）' : null;
        lines.push(...simBlock(p, { poolLabel: '趋势池', sortLabel: '按综合得分排序', compact: true, topN: 5, criteria: '涨幅3-7% · 量比>2 · 未涨停未一字 · 主力净流入为正（已滤昨日涨停）', confidence }));
      }
      { // 推送前校验台账（P0）：结构违背（⛔）与时点漂移（⚠）分标；有剔除或降级才渲染。
        //   applied 不再是渲染闸——跨拍结构剔除同样 applied=true 但必须可见。
        const pv = report.push_verification;
        if (pv) {
          const rm = [...(pv.trend?.removed || []), ...(pv.streak?.removed || [])];
          const bits = [];
          if (rm.length) {
            const structN = rm.filter((x) => x?.kind === 'structural').length;
            const head = structN ? `⛔ 结构违背剔除 ${structN} 只` + (rm.length > structN ? `（另时点剔除 ${rm.length - structN} 只）` : '') : `⚠ 时点剔除 ${rm.length} 只`;
            bits.push(`${head}（${rm.slice(0, 3).map((x) => `${x.code ?? '?'} ${x.reason}`).join(' · ')}${rm.length > 3 ? ' 等' : ''}）`);
          }
          if (pv.mode_degraded) bits.push(`趋势池→明日观察池（距收盘 ${pv.minutes_to_close ?? '—'} 分钟）`);
          if (bits.length) lines.push(`推送前校验（快照 ${pv.snapshotAtBJ ?? '—'}）：${bits.join('；')}`);
        }
      }
      // ①（2026-10-27）：候选池缺席（模拟选股关闭/无主线）→ 极简盘面快报。
      //   冰点(ice)/过热(climax) 期 → "防守期，继续空仓看戏"；其余状态中性观察（不冒充防守姿态）。
      const poolEmpty = !p.simulation_stock || !(Array.isArray(p.simulation_stock.candidate_pool) ? p.simulation_stock.candidate_pool.length : false);
      if (poolEmpty) {
        const regimeKey = p.regime && (p.regime.key || (p.regime.tag && p.regime.tag.key));
        lines.push(regimeKey === 'ice' || regimeKey === 'climax' ? '防守期，继续空仓看戏' : '暂无符合标准的候选标的，继续观察');
      }
      lines.push(`运行回撤 ${pct(p.drawdown_vs_threshold?.dd_now)} · 距回撤档位 ${p.drawdown_vs_threshold?.distance_pp != null ? `${p.drawdown_vs_threshold.distance_pp} 个百分点` : '—'}（${p.drawdown_vs_threshold?.basis ?? '—'}）`);
      lines.push(`昨收口径: 当日 ${pct(p.pnl_daily)} · 累计 ${pct(p.pnl_cumulative)} · 富时A50期货夜盘 ${overseas(p, 'a50')}`);
      break;
    case 'post_market':
      lines.push(`【AI 报告 · 盘后】${report.date}`);
      lines.push(`当日盈亏 ${pct(p.pnl_daily)} · 累计 ${pct(p.pnl_cumulative)} · 收盘回撤 ${pct(p.close_drawdown)}`);
      if (p.market_context) lines.push(`市场: 涨跌 ${txt(p.market_context.up_down)} · 涨停/跌停 ${txt(p.market_context.zt_dt)} · 亏钱效应 ${txt(p.market_context.pain)}`);
      if (p.backtest_deviation) lines.push(`对比回测 v52: 偏差 ${pct(p.backtest_deviation.delta)}`);
      { lines.push(...simBlock(p)); }
      break;
    case 'weekly':
      lines.push(`【AI 报告 · 周报】截至 ${report.date}`);
      lines.push(`周收益 ${pct(p.week_return)} · 周最大回撤 ${pctMag(p.max_drawdown_week)} · 盈利日占比 ${pct(p.profit_trade_ratio)}`);
      lines.push(`趋势切换 ${txt(p.trend_switch_hits)} 次 · 胜率 ${p.win_rate != null ? pct(p.win_rate) : '—（剧本口径，绑定缺席则无值）'}`);
      if (p.trend_switch_effect?.shadow_note) lines.push(p.trend_switch_effect.shadow_note);
      // 翻档质量台账状态行（2026-11-29 拍板，降级版）：一行、带「样本不足」免责，
      // 绝不把小样本归属渲染成结论字段
      if (p.shift_ledger?.line) lines.push(p.shift_ledger.line);
      break;
    case 'signal_sync':
      // 实盘跟单指令：极简、独立成条，不附「采集时间 / 完整版见页面」等尾注（已在主流程保证），直接透出 payload.text
      return report?.payload?.text || '【实盘跟单指令】（内容为空）';
    case 'weekly_performance':
    case 'monthly_review':
      // 战绩报表（周度盈利战报 / 月度大复盘）：完整文本已在构建器拼好（含尾部免责），直接透出
      return report?.payload?.text || '【战绩汇报】（内容为空）';
    default:
      lines.push(`【AI 报告 · ${txt(report?.report_type)}】${txt(report?.date)}`);
  }
  // 外围陈旧告警（2026-10-12 用户指令）：validateExternal 混合策略产出的 meta 告警，
  // 全报告类型统一脚注——陈旧≥阈值已置空 / 当日失败保留值则提示历史缓存，二者皆在此点破。
  // 2026-10-19 修（fix 1）：原按 join 全量罗列 → 行字节数无上限；8 项外围全 stale 时
  //   单行 ~800B，顶爆企微 2048 字节上限，触发尾部整行回退截断，连带吞掉「数据采集时间」
  //   与免责尾行（违反 10-12「每条必标采集时间」）。折叠为「前 2 项 + 等 N 项」有界形态，
  //   保留陈旧告警本身、保住尾部必标行；完整清单于页面可见。
  if (Array.isArray(p.externalStale) && p.externalStale.length) {
    const MAX_STALE_SHOW = 2;
    const shown = p.externalStale.slice(0, MAX_STALE_SHOW).join('；');
    const more = p.externalStale.length > MAX_STALE_SHOW
      ? ` 等 ${p.externalStale.length} 项（完整清单见页面）` : '';
    lines.push(`⚠ 外围陈旧：${shown}${more}`);
  }
  // MA20 降级红警（2026-10-08 推送前校验 ①）：量能因子走中性 50 → 推送里显式
  //   标红，一眼识别「降级版」（当日成交额缺或量能历史不足；判据唯一出处
  //   ai_report.js envelope 的 ma20_degraded）。企微 text 消息不支持
  //   markdown <font color>，用 🔴 emoji 替代；文案短促不挤占 MSG_CAP。
  if (p.ma20_degraded) lines.push('🔴 20日均线降级版：量能因子按中性 50 计（当日成交额缺或量能历史不足）');
  // 采集时间（2026-10-12 用户指令：每条推送标注数据采集的日期和时间，从今起长期生效）：
  // 取自报告 generated_at，转北京时区展示；与「数据截至 X 收盘」（数据日）语义区分——
  // 前者是本条报告生成/采集时刻，后者是数据口径日。该字段已排除在去重指纹外，不影响防风暴。
  lines.push(`数据采集时间（北京）：${formatBJ(report.generated_at)}`);
  // 工程健康告警（缺失披露数/数据状态）已移出决策正文（2026-10-09 用户指令：
  // 运行监控归工程通道，不进面向决策的推送文案）；免责声明尾行保留。
  lines.push('完整版见页面 · 不构成投资建议');
  let text = lines.join('\n');
  // 双闸截断（2026-10-09 候选池展开后实测可超）：企微 text 实测上限 2048 字节（utf-8，
  //   服务端超限截断会丢尾部免责声明）。字符闸（MSG_CAP）保底；字节闸按**整行**回退
  //   ——从尾部删整行直到含标注 ≤ 2000 字节，绝不半行腰斩、绝不丢免责尾行语义。
  const BYTE_CAP = 2000;
  // 跨端字节长度：TextEncoder 是 Web 标准（Node ≥11 / Workers / 浏览器全局原生），
  //   原 Buffer.byteLength 仅 Node 可用——本模块承诺零 Node 依赖三端同构，
  //   2026-10-09 Workers 线上首跑即 ReferenceError 实测踩坑。
  const utf8Len = (s) => new TextEncoder().encode(s).length;
  if (utf8Len(text) > BYTE_CAP) {
    const suffix = '\n…（超长截断）';
    const parts = text.split('\n');
    const kept = [];
    for (const ln of parts) {
      if (utf8Len([...kept, ln].join('\n') + suffix) > BYTE_CAP) break;
      kept.push(ln);
    }
    text = (kept.length ? kept.join('\n') : parts[0].slice(0, 600)) + suffix;
  } else if (text.length > PUSH_CONSTS.MSG_CAP) {
    text = `${text.slice(0, PUSH_CONSTS.MSG_CAP - 20)}\n…（超长截断）`;
  }
  return text;
}

// ── 去重指纹（纯函数，Worker/CI/浏览器三端同构，2026-10-12 全系统审计 Fix 4）────────
// 稳定域与 ai_report_push.js::fingerprintOf 完全一致（report_type/date/trigger/status/
//   payload/missing_notes）；算法统一为 djb2+长度后缀——Worker 免费层无 node:crypto，
//   故以零依赖 djb2 为唯一实现，CI 侧弃用 sha256 以与 Worker 保持一致，消除"同一内容
//   因算法/存储各异而双推"的隐患（KV/文件存储隔离仍存，彻底消除需共享状态，超出本次范围）。
function stableOf(report) {
  return JSON.stringify({
    report_type: report?.report_type,
    date: report?.date,
    trigger: report?.trigger,
    status: report?.status,
    payload: report?.payload,
    missing_notes: report?.missing_notes,
  });
}

/** 内容指纹（djb2 双轮 + 长度后缀，16 hex）。非安全哈希，仅去重键用。 */
export function fingerprintOf(report) {
  const s = stableOf(report);
  let h1 = 5381; let h2 = 52711;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = (h1 * 33 + c) >>> 0;
    h2 = (h2 * 31 + c) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`.slice(0, 16) + `_${s.length.toString(16)}`;
}
