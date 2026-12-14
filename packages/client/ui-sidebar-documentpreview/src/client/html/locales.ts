/** Locale-owned HTML implementation name and iframe status text. */
export const zh = {
  title: 'HTML',
  frame: 'HTML 文档预览',
  loading: '文档渲染中...',
  failed: '无法预览这份 HTML 文档',
  'viewport.label': '视口尺寸',
  'viewport.desktop': '桌面',
  'viewport.tablet': '平板',
  'viewport.mobile': '手机',
  openNewTab: '新标签页全屏打开',
  boxAnnotate: '框选批注',
  boxPlaceholder: '描述该区域的修改要求…（Enter 保存）',
  boxSave: '保存批注',
  boxCancel: '取消',
} satisfies Record<string, string>

/** HTML renderer dictionary keys. */
export type HtmlPreviewKey = keyof typeof zh

/** English dictionary with the same keys as the Chinese dictionary. */
export const en = {
  title: 'HTML',
  frame: 'HTML document preview',
  loading: 'Rendering document...',
  failed: 'This HTML document could not be previewed.',
  'viewport.label': 'Viewport preset',
  'viewport.desktop': 'Desktop',
  'viewport.tablet': 'Tablet',
  'viewport.mobile': 'Mobile',
  openNewTab: 'Open in new tab',
  boxAnnotate: 'Box annotate',
  boxPlaceholder: 'Describe what to change in this area… (Enter to save)',
  boxSave: 'Save',
  boxCancel: 'Cancel',
} satisfies Record<HtmlPreviewKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** HTML preview selection and status text. */
    documentHtml: HtmlPreviewKey
  }
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'title': 'HTML',
  'frame': 'HTMLドキュメントのプレビュー',
  'loading': 'ドキュメントをレンダリング中...',
  'failed': 'このHTMLドキュメントをプレビューできませんでした。',
  'viewport.label': 'ビューポート',
  'viewport.desktop': 'デスクトップ',
  'viewport.tablet': 'タブレット',
  'viewport.mobile': 'モバイル',
  openNewTab: '新しいタブで開く',
  boxAnnotate: '領域注釈',
  boxPlaceholder: 'この領域の修正内容を入力…（Enter で保存）',
  boxSave: '保存',
  boxCancel: 'キャンセル',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  title: 'HTML',
  frame: 'Vista previa del documento HTML',
  loading: 'Representando documento...',
  failed: 'No se pudo obtener una vista previa de este documento HTML.',
  'viewport.label': 'Vista',
  'viewport.desktop': 'Escritorio',
  'viewport.tablet': 'Tableta',
  'viewport.mobile': 'Móvil',
  openNewTab: 'Abrir en nueva pestaña',
  boxAnnotate: 'Anotar área',
  boxPlaceholder: 'Describe el cambio en esta zona… (Enter para guardar)',
  boxSave: 'Guardar',
  boxCancel: 'Cancelar',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  title: 'HTML',
  frame: 'Aperçu du document HTML',
  loading: 'Rendu du document...',
  failed: "Ce document HTML n'a pas pu être prévisualisé.",
  'viewport.label': 'Format',
  'viewport.desktop': 'Bureau',
  'viewport.tablet': 'Tablette',
  'viewport.mobile': 'Mobile',
  openNewTab: 'Ouvrir dans un onglet',
  boxAnnotate: 'Annoter une zone',
  boxPlaceholder: 'Décrivez la modification souhaitée… (Entrée pour enregistrer)',
  boxSave: 'Enregistrer',
  boxCancel: 'Annuler',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  title: 'HTML',
  frame: 'Vorschau des HTML-Dokuments',
  loading: 'Dokument wird gerendert...',
  failed: 'Dieses HTML-Dokument konnte nicht in der Vorschau angezeigt werden.',
  'viewport.label': 'Ansicht',
  'viewport.desktop': 'Desktop',
  'viewport.tablet': 'Tablet',
  'viewport.mobile': 'Mobil',
  openNewTab: 'In neuem Tab öffnen',
  boxAnnotate: 'Bereich markieren',
  boxPlaceholder: 'Änderung für diesen Bereich beschreiben… (Enter zum Speichern)',
  boxSave: 'Speichern',
  boxCancel: 'Abbrechen',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  title: 'HTML',
  frame: 'Предварительный просмотр HTML-документа',
  loading: 'Оформление документа...',
  failed: 'Этот HTML-документ не удалось просмотреть.',
  'viewport.label': 'Экран',
  'viewport.desktop': 'ПК',
  'viewport.tablet': 'Планшет',
  'viewport.mobile': 'Телефон',
  openNewTab: 'Открыть в новой вкладке',
  boxAnnotate: 'Выделить область',
  boxPlaceholder: 'Опишите правку для этой области… (Enter для сохранения)',
  boxSave: 'Сохранить',
  boxCancel: 'Отмена',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  title: 'HTML',
  frame: 'Pré-visualização do documento HTML',
  loading: 'Renderizando documento...',
  failed: 'Este documento HTML não pôde ser visualizado.',
  'viewport.label': 'Visualização',
  'viewport.desktop': 'Desktop',
  'viewport.tablet': 'Tablet',
  'viewport.mobile': 'Celular',
  openNewTab: 'Abrir em nova aba',
  boxAnnotate: 'Marcar área',
  boxPlaceholder: 'Descreva a alteração nesta área… (Enter para salvar)',
  boxSave: 'Salvar',
  boxCancel: 'Cancelar',
} satisfies Record<keyof typeof en, string>
