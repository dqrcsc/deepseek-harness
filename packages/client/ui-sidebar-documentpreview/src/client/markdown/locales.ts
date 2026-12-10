/** Markdown implementation labels and primitive chrome. */
export const zh = {
  'viewer.label': 'Markdown',
  'summary.title': '上下文摘要',
  'summary.expired': '此预览已失效，重新加载页面后不再保留之前窗口打开的内容',
  'code.copy': '复制',
  'code.copied': '已复制',
  'footnotes': '脚注',
  'toc.button': '目录 ({count})',
  'toc.title': '文档大纲',
  'mermaid.title': 'Mermaid 图表',
  'mermaid.zoomIn': '放大图表',
  'mermaid.zoomOut': '缩小图表',
  'mermaid.zoomReset': '重置缩放',
  'mermaid.exportSvg': '导出 SVG',
  'mermaid.exportPng': '导出 PNG',
  'mermaid.viewSource': '源码',
  'mermaid.viewDiagram': '图表',
} satisfies Record<string, string>

/** Markdown namespace keys. */
export type MarkdownPreviewKey = keyof typeof zh

/** English labels, paired with the Chinese key set. */
export const en = {
  'viewer.label': 'Markdown',
  'summary.title': 'Context summary',
  'summary.expired': 'This preview is no longer available. Content from a previous window is not kept after reload.',
  'code.copy': 'Copy',
  'code.copied': 'Copied',
  'footnotes': 'Footnotes',
  'toc.button': 'Outline ({count})',
  'toc.title': 'Document outline',
  'mermaid.title': 'Mermaid diagram',
  'mermaid.zoomIn': 'Zoom in diagram',
  'mermaid.zoomOut': 'Zoom out diagram',
  'mermaid.zoomReset': 'Reset',
  'mermaid.exportSvg': 'Export SVG',
  'mermaid.exportPng': 'Export PNG',
  'mermaid.viewSource': 'Source',
  'mermaid.viewDiagram': 'Diagram',
} satisfies Record<MarkdownPreviewKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Markdown document renderer and its code/footnote controls. */
    documentMarkdown: MarkdownPreviewKey
  }
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'viewer.label': 'Markdown',
  'summary.title': 'コンテキストの要約',
  'summary.expired': 'このプレビューは利用できなくなりました。以前のウィンドウで開いた内容は再読み込み後に保持されません。',
  'code.copy': 'コピー',
  'code.copied': 'コピーしました',
  'footnotes': '脚注',
  'toc.button': '目次 ({count})',
  'toc.title': 'ドキュメント構成',
  'mermaid.title': 'Mermaid 図',
  'mermaid.zoomIn': '拡大',
  'mermaid.zoomOut': '縮小',
  'mermaid.zoomReset': 'リセット',
  'mermaid.exportSvg': 'SVG 保存',
  'mermaid.exportPng': 'PNG 保存',
  'mermaid.viewSource': 'ソース',
  'mermaid.viewDiagram': '図を表示',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'viewer.label': 'Markdown',
  'summary.title': 'Resumen del contexto',
  'summary.expired': 'Esta vista previa ya no está disponible. El contenido de una ventana anterior no se conserva al recargar.',
  'code.copy': 'Copiar',
  'code.copied': 'Copiado',
  'footnotes': 'Notas a pie de página',
  'toc.button': 'Índice ({count})',
  'toc.title': 'Esquema del documento',
  'mermaid.title': 'Diagrama Mermaid',
  'mermaid.zoomIn': 'Acercar',
  'mermaid.zoomOut': 'Alejar',
  'mermaid.zoomReset': 'Restablecer',
  'mermaid.exportSvg': 'Exportar SVG',
  'mermaid.exportPng': 'Exportar PNG',
  'mermaid.viewSource': 'Código',
  'mermaid.viewDiagram': 'Diagrama',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'viewer.label': 'Markdown',
  'summary.title': 'Résumé du contexte',
  'summary.expired': 'Cet aperçu n’est plus disponible. Le contenu d’une fenêtre précédente n’est pas conservé après un rechargement.',
  'code.copy': 'Copier',
  'code.copied': 'Copié',
  'footnotes': 'Notes de bas de page',
  'toc.button': 'Plan ({count})',
  'toc.title': 'Plan du document',
  'mermaid.title': 'Diagramme Mermaid',
  'mermaid.zoomIn': 'Zoomer',
  'mermaid.zoomOut': 'Dézoomer',
  'mermaid.zoomReset': 'Réinitialiser',
  'mermaid.exportSvg': 'Exporter SVG',
  'mermaid.exportPng': 'Exporter PNG',
  'mermaid.viewSource': 'Source',
  'mermaid.viewDiagram': 'Diagramme',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'viewer.label': 'Markdown',
  'summary.title': 'Kontextzusammenfassung',
  'summary.expired': 'Diese Vorschau ist nicht mehr verfügbar. Inhalte aus einem früheren Fenster bleiben nach dem Neuladen nicht erhalten.',
  'code.copy': 'Kopieren',
  'code.copied': 'Kopiert',
  'footnotes': 'Fußnoten',
  'toc.button': 'Gliederung ({count})',
  'toc.title': 'Dokumentgliederung',
  'mermaid.title': 'Mermaid-Diagramm',
  'mermaid.zoomIn': 'Vergrößern',
  'mermaid.zoomOut': 'Verkleinern',
  'mermaid.zoomReset': 'Zurücksetzen',
  'mermaid.exportSvg': 'SVG exportieren',
  'mermaid.exportPng': 'PNG exportieren',
  'mermaid.viewSource': 'Quelltext',
  'mermaid.viewDiagram': 'Diagramm',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'viewer.label': 'Markdown',
  'summary.title': 'Сводка контекста',
  'summary.expired': 'Этот просмотр больше недоступен. Содержимое из предыдущего окна не сохраняется после перезагрузки.',
  'code.copy': 'Копировать',
  'code.copied': 'Скопировано',
  'footnotes': 'Сноски',
  'toc.button': 'Оглавление ({count})',
  'toc.title': 'Структура документа',
  'mermaid.title': 'Диаграмма Mermaid',
  'mermaid.zoomIn': 'Увеличить',
  'mermaid.zoomOut': 'Уменьшить',
  'mermaid.zoomReset': 'Сбросить',
  'mermaid.exportSvg': 'Экспорт SVG',
  'mermaid.exportPng': 'Экспорт PNG',
  'mermaid.viewSource': 'Исходник',
  'mermaid.viewDiagram': 'Схема',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'viewer.label': 'Markdown',
  'summary.title': 'Resumo do contexto',
  'summary.expired': 'Esta visualização não está mais disponível. O conteúdo de uma janela anterior não é mantido após recarregar.',
  'code.copy': 'Copiar',
  'code.copied': 'Copiado',
  'footnotes': 'Notas de rodapé',
  'toc.button': 'Sumário ({count})',
  'toc.title': 'Estrutura do documento',
  'mermaid.title': 'Diagrama Mermaid',
  'mermaid.zoomIn': 'Ampliar',
  'mermaid.zoomOut': 'Reduzir',
  'mermaid.zoomReset': 'Redefinir',
  'mermaid.exportSvg': 'Exportar SVG',
  'mermaid.exportPng': 'Exportar PNG',
  'mermaid.viewSource': 'Código',
  'mermaid.viewDiagram': 'Diagrama',
} satisfies Record<keyof typeof en, string>
