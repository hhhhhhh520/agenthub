/**
 * §4.1：流程分析页共享的状态/违规标签（G1 单会话视图、G3 DFG、G4 变体跳转共用）。
 * 从 analytics/page.tsx 的本地常量抽出（G4 改造时聚合页换 import，消除两份定义漂移）。
 */

export const STATE_LABELS: Record<string, string> = {
  idle: "空闲",
  align_pm: "需求确认",
  align_arch: "架构拆解",
  align_qa: "对齐问答",
  exec: "执行中",
  done: "已完成",
}

export const VIOLATION_LABELS: Record<string, { text: string; color: string }> = {
  escalate: { text: "越界拦截", color: "bg-amber-500/15 text-amber-800 dark:text-amber-300" },
  escalate_but_legal: { text: "规则误拦", color: "bg-red-500/15 text-red-700 dark:text-red-300" },
  illegal_transition: { text: "异常跳转", color: "bg-red-500/15 text-red-700 dark:text-red-300" },
  malformed: { text: "异常记录", color: "bg-muted text-muted-foreground" },
}
