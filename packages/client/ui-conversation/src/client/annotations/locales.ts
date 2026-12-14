/** Locale-owned formatting templates for serialized review annotations. */

/** Chinese templates for serialized review annotations. */
export const zh = {
  page: '第 {page}{total} 页',
  diffSideOld: '旧',
  diffSideNew: '新',
  wholeDocument: '整份文稿',
  regionFallback: '框选区域',
  viewportDesktop: '桌面视图',
  viewportTablet: '平板视图',
  viewportMobile: '移动视图',
  promptHeader: '请根据以下批注意见修改对应文稿/产物：',
} as const

/** English templates for serialized review annotations. */
export const en = {
  page: 'Page {page}{total}',
  diffSideOld: 'old',
  diffSideNew: 'new',
  wholeDocument: 'Whole document',
  regionFallback: 'Selected region',
  viewportDesktop: 'desktop',
  viewportTablet: 'tablet',
  viewportMobile: 'mobile',
  promptHeader: 'Please revise the corresponding artifacts based on the review annotations below:',
} as const
