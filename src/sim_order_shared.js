// 推荐票「模拟委托记录」唯一出处（浏览器工作台 + 企微推送脚本共用）。
//
// 2026-12-02 用户纠正：企微要推的是**推荐票的模拟委托记录**，不是泛泛的买入信号，
// 也不是 paper 账户里的历史委托。这里只读 reco_picks_latest.json + 模拟账户可用现金，
// 生成一份"如果按建议仓位下单"的模拟委托记录；不写账户、不撮合、不产生真实交易。
//
// 买价仍按用户拍板取 auction.jjPrice（9:25 竞价匹配价）；缺档如实标注，不猜价。
// 仓位取 suggestWeight；数量 = 可用现金 × 建议仓位 ÷ 匹配价，向下取整到 100 股。
// 状态固定 sim_pending（模拟待撮合），真实 T+1 收盘撮合纪律在文案里如实说明。

const SIM_PREFIX = '【模拟】';
const STOP_LABEL = '-8%';

const finite = (v) => (v == null || v === '' || !Number.isFinite(+v)) ? null : +v;
const money = (v) => Number.isFinite(+v) ? (+v).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—';
const qtyText = (v) => Number.isFinite(+v) && +v > 0 ? (+v).toLocaleString('en-US') : '—';

/**
 * 把当日推荐票投影成模拟委托记录（纯函数，零 IO）。
 * @param {object} raw reco_picks_latest.json 解析结果
 * @param {number} cash 模拟账户可用现金（只读，用于建议仓位换算股数）
 * @returns {Array<object>} 模拟委托记录
 */
export function buildSimOrders(raw, cash) {
  const picks = Array.isArray(raw && raw.picks) ? raw.picks : [];
  const date = String((raw && raw.date) || '');
  const available = finite(cash);
  return picks
    .filter((p) => p && /^\d{6}$/.test(String(p.code || '')))
    .map((p, i) => {
      const jj = finite(p.auction && p.auction.jjPrice);
      const price = (jj != null && jj > 0) ? jj : null;
      const w = finite(p.suggestWeight);
      const weight = (w != null && w > 0) ? w : 0.1;
      const budget = (available != null && available > 0) ? available * weight : null;
      const qty = (price != null && budget != null) ? Math.floor(budget / price / 100) * 100 : null;
      return {
        id: `SIM-${date || 'nodate'}-${i + 1}`,
        date,
        code: String(p.code),
        name: p.name || String(p.code),
        side: 'buy',
        sideLabel: '买入',
        qty: (qty != null && qty > 0) ? qty : null,
        submitPrice: price,
        weight,
        status: 'sim_pending',
        statusLabel: '模拟待撮合',
        reason: '推荐票模拟委托',
        priceCaliber: price != null ? '9:25 竞价匹配价 jjPrice' : 'jjPrice 未取到（T+1 按真实收盘价撮合）',
        stopLabel: STOP_LABEL,
      };
    });
}

/**
 * 把模拟委托记录渲染成企微正文（与页面表格同一批记录）。
 * @param {object} raw reco_picks_latest.json 解析结果
 * @param {Array<object>} orders buildSimOrders 的产物
 * @param {{cash?:number}} opts
 */
export function buildSimOrderMessage(raw, orders, { cash } = {}) {
  const date = String((raw && raw.date) || '—');
  const lines = [
    `${SIM_PREFIX}📋【推荐票·模拟委托记录】${date}`,
    `模拟账户可用现金：${money(cash)} 元（只读，不写账本）`,
  ];
  const list = Array.isArray(orders) ? orders : [];
  if (!list.length) {
    lines.push('当日无有效推荐票（picks 空或代码非 6 位）。');
  } else {
    list.forEach((o, i) => {
      lines.push(`${i + 1}. ${o.code} ${o.name} ${o.sideLabel} ${qtyText(o.qty)}股 @${o.submitPrice != null ? money(o.submitPrice) : '未取到'}（${o.priceCaliber}）`);
      lines.push(`   仓位 ${(o.weight * 100).toFixed(0)}%｜${o.statusLabel}｜止损 ${o.stopLabel}`);
    });
  }
  lines.push(`合计 ${list.length} 笔模拟委托；数量按建议仓位×可用现金换算，T+1 按真实收盘价撮合。`);
  lines.push('说明：仅为推荐票模拟委托记录，不涉及真实账户，不构成投资建议。');
  return lines.join('\n');
}

export { SIM_PREFIX, STOP_LABEL };
