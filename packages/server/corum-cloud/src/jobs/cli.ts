/**
 * `pnpm job:run` 的入口 —— **本阶段刻意是桩**。
 *
 * 归属：`src/jobs/**` 由 **BE-7**（进程内 job 调度基建）独占实现。本阶段（BE-1/BE-2）
 * 只把脚本入口与依赖一次钉稳，**不实现**以下任何一项：
 *   · tick 循环与 PG advisory lock（多实例互斥）
 *   · 三条 job 骨架：`auth/purge-due`、`stats/purge-events`、`stats/refresh-weekly`
 *   · `--dry-run` 的「将处理 N 行」输出
 *
 * 退出码 2 = 「入口存在但功能未实现」：CI 或人工脚本可据此区分「没跑起来」与「还没做」。
 */
process.stderr.write(
  '[job:run] jobs 模块尚未实现（BE-7 负责 src/jobs/**：advisory lock、三条 job 骨架、--dry-run）。\n',
)
process.exit(2)