#!/usr/bin/env bash
# pi_build.sh — 盘后完整数据管道（镜像 daily.yml 的 build job；非交易日脚本内部自动跳过）
# 调用：bash scripts/pi_build.sh
# 失败语义：GATE 步骤（日历 / 管道 / 龙虎榜口径守卫 / 契约守卫）失败 → 退出非 0 → 调用方中止推送。
#          其余步骤容错（失败不阻断，与 CI 的 continue-on-error 一致）。
set -uo pipefail

REPO_DIR="${REPO_DIR:-/opt/a-sentiment-pro}"
cd "$REPO_DIR" || exit 1
export MODE=live
# 2026-10-30 加固：限制 Node 堆上限，防止 EOD 大档处理被 OOM-killer 静默杀进程（与 pi_run.sh 同源）。
export NODE_OPTIONS="--max-old-space-size=1024"
# OPS_WEBHOOK 由 pi_run.sh 从 .env 导出；缺失则脚本内部静默跳过运维告警。

step() { echo "── $(date '+%T') $* ──"; }
gate() { # $1=步骤名  $2=命令；失败即退出
  step "$1"; if ! eval "$2"; then echo "❌ $1 失败，中止管道"; exit 1; fi
}

# 1 交易日历（必须最先，管道靠它判开市日）
gate "fetch_calendar"        "node scripts/fetch_calendar.mjs"
# 2 预跑管道（当日入档，供 pain/breadth 取当天）
gate "pipeline(early)"       "node src/pipeline.js"
# 3 亏钱效应（容错）
step "fetch_pain";           node scripts/fetch_pain.mjs || true
# 4 多维宽度（容错）
# 2026-11-03 修复：breadth 的"目标日"取自本地 kline 缓存各票最后一根 K 线的众数日期；
#   缓存目录 data/.breadth_kline 是未提交的本地档，若不带 --force 则命中即跳过 → 缓存永远停在
#   最后一次重建日（此前卡 10-26），breadth 面板随之冻结。必须 --force 每轮重建，否则必滞后。
step "fetch_breadth";        node scripts/fetch_breadth.mjs --shards 8 --force || echo "⚠ 广度抓取失败（不阻断，下轮自愈）"
# 4.5 双轨账本重放已移至 step 8（backtest）之后——见下方说明。
#   2026-12-01 修复：账本门禁①②对账 data/backtest.json::v52/v53，若先于 backtest 跑，
#   用的是刚入库的当日 archive、比的却是上一轮锚点，新交易日一入库就判真漂移并 exit 1；
#   `|| true` 吞掉失败 → 账本停更（11-27 实证）→ signals.dualTrack=null → 双轨披露"未生成"。
#   CI daily.yml 的顺序本来就是 backtest→dual_track，此处对齐；脚本自身会自愈 signals
#   的 dualTrack 段，晚于 pipeline(main) 不影响落盘。
# 4.6 LLM 舆情因子（容错；须在主管道写 signals-latest 之前——write.js 的 llmFn 在 buildSignals
#   时读 data/llm-sentiment-latest.json 注入 signals.llm）。fetch 脚本：缺配置 → 退出非 0 不落档
#   （简报八节显示「未生成」）；已配置但失败/超时/非法 JSON → 兜底落「获取失败，默认中性」档。
#   两种情形均不阻塞主管道（此处 step 容错）。
step "fetch_llm_sentiment";  node scripts/fetch_llm_sentiment.mjs || echo "⚠ LLM 舆情未落档（缺配置或调用失败），简报八节显示未生成/获取失败"
# 4.7 板块情绪因子（场景二）：抓新浪滚动新闻 + GLM 分类聚合 → data/macro-sector-sentiment-latest.json。
#   须在主管道写 signals-latest 之前（write.js 的 sectorSentimentFn 在 buildSignals 时读该档注入
#   signals.sectorSentiment）。fail-open：缺配置 → 退出非 0 不落档（简报显示「未生成」）；
#   已配置但新闻抓取/调用失败 → 兜底落「获取失败，默认中性」档。不阻断主管道。
step "fetch_macro_sector_sentiment"; node scripts/fetch_macro_sector_sentiment.mjs || echo "⚠ 板块情绪未落档（缺配置/网络/调用失败），简报显示未生成（fail-open）"
# 4.8 妖股逻辑推演（方向 C）：取连板梯队 + 复用场景二板块情绪 grounding → GLM 推演
#   → data/llm-dragon-logic-latest.json。须在主管道写 signals-latest 之前（write.js 的
#   dragonLogicFn 在 buildSignals 时读该档注入 signals.dragonLogic）。fail-open 同 4.6/4.7。
step "fetch_dragon_logic"; node scripts/fetch_dragon_logic.mjs || echo "⚠ 妖股逻辑未落档（缺配置/网络/调用失败），简报显示未生成（fail-open）"
# 5 主管道（live 嵌入 signals-latest）
gate "pipeline(main)"        "node src/pipeline.js"
# 6 新鲜度
step "freshness";            node scripts/freshness.mjs || true
# 7 外围行情（隔夜美股/汇率/商品）
step "fetch_global";         node scripts/fetch_global.mjs || true
# 8 回测档（必须先于 dual_track：账本门禁①②对账本步产出的 backtest.json 锚点）
step "backtest";             node scripts/backtest.mjs || true
# 8.5 双轨账本重放（对齐 CI daily.yml：backtest → dual_track）
#   2026-12-01 修复：此前放在 step 4.5，账本用当日 archive 算、却跟上一轮 backtest 锚点对账，
#   样本窗差一天即门禁失败；`|| true` 静默吞错导致账本从 11-27 起锁死、双轨披露消失。
#   移到本步后锚点与样本同轮；失败仍容错不阻断主链，但显式 WARN，下轮自愈。
step "dual_track";           node tools/backtest/paper_dual_track.mjs || echo "⚠ 双轨账本重放失败（不改主链；下轮 backtest 重锚后自愈）"
# 10 策略收益回测
step "backtest_strategies";  node scripts/backtest_strategies.mjs || true
# 11 版本回归验证
step "version_regression";   node scripts/version_regression.mjs || true
# 12 模拟交易标的池
step "fetch_universe";       node scripts/fetch_universe.mjs || true
# 2026-11-03 补齐：市值档 data/mcap-latest.json 此前未进 EOD 管道（仅靠手动跑，长期停 09-30）。
#   现并入 pipeline 定期刷新；失败不阻断（best-effort）。
step "fetch_mcap";          node scripts/fetch_mcap.mjs || echo "⚠ 市值抓取失败（不阻断，下轮自愈）"
# 13 recalc LHB daily
step "recalc_lhb";           node scripts/recalc_lhb_daily.mjs || true
# 14 龙虎榜口径守卫（GATE）
gate "audit_lhb_caliber"     "node scripts/audit_lhb_caliber.mjs"
# 15 行业离群跨源核验（容错）
step "verify_industry_outliers"; node scripts/verify_industry_outliers.mjs || true
# 16 单元测试（容错，不阻断 Pi 推送）
step "unit_tests";           node --test --test-reporter=spec 2>/dev/null || true
# 17 前后端契约守卫（GATE）
gate "check_contract"        "node scripts/check_contract.mjs"
# 18 跨源一致性互证（容错）
step "fetch_crosscheck";     node scripts/fetch_crosscheck.mjs || true
# 19 K线分片增量
step "kline_all";            node ui/fetch_kline_all.mjs || true
# 19.5 涨停池历史入库（2026-10-23 修复：Pi 迁移漏步——ztpool_history 自 10-16 断更，
#   老龙头 ≥10 交易日冷却链断裂、Daily Data Health 门禁常红、窗口连板计算无历史可用）。
#   daily_fetch 自带交易日闸门（非交易日自动跳过）、幂等入库与端到端断言，失败自行
#   企微告警；此处刻意容错——archive 已落盘，涨停池当天可人工补跑，不该阻断主管道。
step "daily_fetch (ztpool入库)"; node scripts/daily_fetch.mjs || echo "⚠ ztpool 入库失败（已告警），可当日人工补跑：node scripts/daily_fetch.mjs"
# 20.7 切片重建（确定性安全网，2026-10-24 加）：pipeline(early) 写 signals-latest 时账本
#   必为昨日（stale 守卫如实置 null 并告警），依赖 pipeline(main) 前的 dual_track 补新鲜账本；
#   但那晚 push 瞬断会让"已写盘的新鲜账本"被 git reset --hard 回滚到 origin/main 旧值，下次
#   盘前时段 signals 就缺 dualTrack（10-23 即此）。这里固定用最终账本重建 signals-latest 与
#   切片，保证落盘/推送的 signals 永远是当日 dualTrack（与 CI daily.yml 同源、幂等、纯本地）。
#   失败不阻断——既有切片仍在，仅当次缺双轨披露，下轮自愈。
step "split_archive (切片重建)"; node scripts/split_archive.mjs || echo "⚠ 切片重建失败（不阻断，已有切片在）"
# 20.74 真实公告爬虫（V5.3 P2）：为排雷机提供真实公告源（东方财富官方公告接口，连板梯队 topN）。
#   fail-open：host 不可达/返回空 → 公告源为空 → 排雷机扫不到票 → 空黑名单（不误伤正常交易）。
step "fetch_announcements";  node scripts/fetch_announcements.mjs || echo "⚠ 公告爬虫未落档（网络限制/失败），本次排雷不封禁（fail-open）"
# 20.74b 公告关键词避雷扫描（2026-11-10 #6，用户拍板）：零成本兜底层——纯标题词库匹配
#   （high红线/mid观察/澄清豁免），落独立档 data/ann_risk_scan.json；与下方 LLM 排雷互补
#   （LLM 判语境可失效，词库扫描永远在）。sidecar fail-open：失败不阻断、不封禁。
step "ann_risk_scan";         node scripts/scan_announcements.mjs || echo "⚠ 关键词避雷扫描失败（fail-open，不影响排雷主链）"
# 20.74c 题材共现图谱（2026-11-10 #3，用户拍板）：轻量共现统计（同日活跃题材对→Jaccard 边），
#   落独立档 data/theme_graph.json；主线判定唯一出处仍是 main_theme_history（本模块只补关联维度）。
#   sidecar fail-open：失败不阻断。
step "theme_graph";           node scripts/theme_graph.mjs || echo "⚠ 题材图谱生成失败（fail-open，继续）"
# 20.74e 终端内联防呆（2026-11-10，实测教训）：index.html 里的研究工作台是 terminal.js 的
#   **生成副本**——只改源不重生成 = 页面永远不生效（当日题材关联卡踩过一次）。
#   每次 build 自动重生成，杜绝「改源忘生成」；生成失败不影响主链（fail-open）。
step "terminal_inline";       node scripts/build_terminal_inline.mjs || echo "⚠ 终端内联重生成失败（fail-open，页面维持上一版）"
# 20.74d 风险预算只读预演（2026-11-10 #5，用户拍板）：预算分配计算落 data/risk_budget_preview.json
#   仅供人工对照——**决策链不读取本档**；预算表经拍板+预演期后才接 riskGuard 单一闸口。
#   sidecar fail-open：失败不阻断。
step "budget_preview";        node scripts/risk_budget_preview.mjs || echo "⚠ 预算预演失败（fail-open，继续）"
# 20.74f 首板晋级观察档（2026-11-11 用户拍板 A+B1）：分层晋级率基率+今日候选+昨日对账，
#   落独立档 data/first_board_watch.json；**只记账不下单**——不生成委托/不进建仓（B2 接闸须拍板）；
#   推送观察段（buildFirstBoardBrief）读本档，纯信息「基率非预测」。sidecar fail-open。
# 20.74g 跌停池采集（2026-11-11 拍板 B：跌停反包监控的数据底座）——getTopicDTPool 按日幂等落档，
#   历史深度有限逐日攒；dt_rebound_alert.mjs（盘中每分钟）读本档昨日跌停池跑反包状态机。
step "fetch_dtpool";          node scripts/fetch_dtpool.mjs || echo "⚠ 跌停池采集失败（fail-open，继续）"
step "first_board_watch";     node scripts/first_board_watch.mjs || echo "⚠ 首板观察档失败（fail-open，继续）"
# 20.75 晚间公告排雷（V5.3 P2）：自动建仓前先扫描连板梯队/标的池公告，让 GLM 判定重大利空，
#   产出 data/llm_risk_blacklist.json；paper_daily 建仓前据此拒买（正向封禁，空表=fail-open）。
#   fail-open：缺 LLM 配置 → 退出非 0 不落档（本次不封禁）；已配置但无公告源/调用失败 → 空表。
#   两种情形均不阻断 EOD（不封禁 = 不误伤正常交易，与 fetch_llm_sentiment 同容错纪律）。
step "llm_risk_scan";        node scripts/llm_risk_scan.mjs || echo "⚠ 排雷扫描未落档（缺配置/无公告源/调用失败），本次不封禁（fail-open）"
# 20.8 纸面交易"最后一公里"（V5.3 P2）：每日结算（盯市 + T+1 解冻 + -8% 硬止损）+ 连板断板清仓
#   + 自动建仓（主线选股 topN@10%，仅当情绪档位允许新建且 regime 非盖帽）。落盘 data/paper/account.json
#   与 review-latest.json，供 build_ai_report 复盘段读取。缺档/失败均容错，不阻塞 EOD。
#
#   出场纪律 v1（PAPER_EXIT=strict_v1）已设为线上模拟默认：尸检证明它把净值从 -14% 翻到 +22%、胜率 17%→51%
#   （隔日强制了结连板 + 移动止盈 + 硬止损-5% + 亏损不过三 + 跌停逃生）。要回退到原 -8% 止损，删掉此行即可。
export PAPER_EXIT=strict_v1
step "paper_daily";          node scripts/paper_daily.mjs "$@" || echo "⚠ 纸面交易自动步失败（不阻断，下轮自愈）"
# 21 渲染 UI → dist/（供隧道服务；dist/ 已 gitignore，不参与推送）
step "build_ui";             node scripts/build_ui.mjs || { echo "⚠ build_ui 失败，但数据已落盘"; }
# 21/22 盘后 + 周报
step "report post_market";   node scripts/build_ai_report.mjs --type post_market || true
step "report weekly";        node scripts/build_ai_report.mjs --type weekly || true
# 23 盘前报告（供盘后汇总推送补齐）
step "report pre_market";    node scripts/build_ai_report.mjs --type pre_market || true

echo "✅ pi_build 完成"
