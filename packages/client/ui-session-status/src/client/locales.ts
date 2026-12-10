/** Locale dictionaries for browser desktop session notifications. */

/** Simplified Chinese notification strings. */
export const zh = {
  untitled: '未命名会话',
  attentionTitle: '待处理 · {name}',
  attentionApproval: '需要你审批操作',
  attentionPlanReview: '计划已就绪，等待你确认',
  attentionQuestion: '正在等待你的回复',
  completionSuccessTitle: '任务已完成 · {name}',
  completionFailureTitle: '任务失败 · {name}',
  completionSuccessBody: '后台回合已结束，点击查看结果',
  completionFailureBody: '后台回合执行出错，点击查看详情',
} as const

/** English notification strings. */
export const en: Record<keyof typeof zh, string> = {
  untitled: 'Untitled session',
  attentionTitle: 'Action needed · {name}',
  attentionApproval: 'Approval required to continue',
  attentionPlanReview: 'Plan is ready for your review',
  attentionQuestion: 'Waiting for your answer',
  completionSuccessTitle: 'Turn completed · {name}',
  completionFailureTitle: 'Turn failed · {name}',
  completionSuccessBody: 'Background turn finished. Click to view.',
  completionFailureBody: 'Background turn ended with an error. Click to inspect.',
}
