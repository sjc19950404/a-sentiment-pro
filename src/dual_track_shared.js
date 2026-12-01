// 双轨统计面「搬运助手」唯一出处（Node 生产链 + 浏览器工作台共用）。
//
// ⚠ 这里不重算任何双轨数字：只把 tools/backtest/paper_dual_track.mjs 产出的
//   data/paper/dual_track_latest.json::summary 原样投影成渲染需要的字段。
//   src/dual_track.js（signals 注入侧）与 s-page-paper.js（工作台侧）共用本模块，
//   避免两处各自实现造成第二套口径（R4 事故源）。

/**
 * summary.total 面 → cum 块的提取。summary 是审计面 optional（门禁失败时账本
 * 仍会写出供尸检），缺席 → 各位 null（未生成语义，绝不补 0）。
 * @param {object} summary dual_track_latest.json::summary（可缺席）
 * @returns {{trackA:number|null, trackB:number|null, trackC:object|null}} 累计收益面
 */
export function cumFromSummary(summary) {
  const s = (summary && typeof summary === 'object') ? summary : {};
  const tot = (o) => (o && Number.isFinite(o.total)) ? o.total : null;
  const tc = (s.trackC && typeof s.trackC === 'object') ? s.trackC : null;
  return {
    trackA: tot(s.trackA),
    trackB: tot(s.trackB),
    trackC: tc ? { '0.3': tot(tc['0.3']), '0.4': tot(tc['0.4']), '0.5': tot(tc['0.5']) } : null,
  };
}

/**
 * 渲染所需统计面（maxDd/sharpe/episodes/census）。check_contract.mjs 对 stats
 * 做与 cum 同样的现算一致性比对，防止搬运失真。
 */
export function statsFromSummary(summary) {
  const s = (summary && typeof summary === 'object') ? summary : {};
  const trk = (o) => (o && typeof o === 'object') ? {
    total: Number.isFinite(o.total) ? o.total : null,
    maxDd: Number.isFinite(o.maxDd) ? o.maxDd : null,
    sharpe: Number.isFinite(o.sharpe) ? o.sharpe : null,
  } : null;
  const tc = (s.trackC && typeof s.trackC === 'object') ? s.trackC : null;
  return {
    trackA: trk(s.trackA),
    trackB: trk(s.trackB),
    trackC: tc ? {
      '0.3': trk(tc['0.3']) && { ...trk(tc['0.3']), episodes: tc['0.3'].episodes ?? null },
      '0.4': trk(tc['0.4']) && { ...trk(tc['0.4']), episodes: tc['0.4'].episodes ?? null },
      '0.5': trk(tc['0.5']) && { ...trk(tc['0.5']), episodes: tc['0.5'].episodes ?? null },
    } : null,
    regimeCensus: (s.regimeCensus && typeof s.regimeCensus === 'object') ? s.regimeCensus : null,
    shiftEpisodes: Number.isFinite(s.shiftEpisodes) ? s.shiftEpisodes : null,
    activeDays: Number.isFinite(s.activeDays) ? s.activeDays : null,
  };
}
