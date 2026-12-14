import { zoomEn, zoomJa, zoomEs, zoomFr, zoomDe, zoomRu, zoomPt, zoomZh } from '../zoom/locales.ts'

/** Locale-owned image renderer labels and status text. */
export const zh = {
  ...zoomZh,
  title: '图片',
  preview: '图片预览：{name}',
  loading: '文档渲染中...',
  failed: '无法显示这张图片',
  unsupported: '图片预览需要完整文件内容',
  boxAnnotate: '框选批注',
  boxPlaceholder: '描述该区域的修改要求…（Enter 保存）',
  boxSave: '保存批注',
  boxCancel: '取消',
} satisfies Record<string, string>

/** Image renderer dictionary keys. */
export type ImagePreviewKey = keyof typeof zh

/** English dictionary with the same keys as the Chinese dictionary. */
export const en = {
  ...zoomEn,
  title: 'Image',
  preview: 'Image preview: {name}',
  loading: 'Rendering document...',
  failed: 'This image could not be displayed.',
  unsupported: 'Image preview requires the complete file contents.',
  boxAnnotate: 'Box annotate',
  boxPlaceholder: 'Describe what to change in this area… (Enter to save)',
  boxSave: 'Save',
  boxCancel: 'Cancel',
} satisfies Record<ImagePreviewKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Image preview selection, accessible name, and status text. */
    sidebarImage: ImagePreviewKey
  }
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  ...zoomJa,
  'title': '画像',
  'preview': '画像プレビュー: {name}',
  'loading': 'ドキュメントをレンダリング中...',
  'failed': 'この画像を表示できませんでした。',
  'unsupported': '画像プレビューには完全なファイル内容が必要です。',
  'boxAnnotate': '領域注釈',
  'boxPlaceholder': 'この領域の修正内容を入力…（Enter で保存）',
  'boxSave': '保存',
  'boxCancel': 'キャンセル',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  ...zoomEs,
  title: 'Imagen',
  preview: 'Vista previa de la imagen: {name}',
  loading: 'Representando documento...',
  failed: 'Esta imagen no se pudo mostrar.',
  unsupported: 'La vista previa de la imagen requiere el contenido completo del archivo.',
  boxAnnotate: 'Anotar área',
  boxPlaceholder: 'Describe el cambio en esta zona… (Enter para guardar)',
  boxSave: 'Guardar',
  boxCancel: 'Cancelar',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  ...zoomFr,
  title: 'Images',
  preview: "Aperçu de l'image : {name}",
  loading: 'Rendu du document...',
  failed: "Cette image n'a pas pu être affichée.",
  unsupported: "L'aperçu de l'image nécessite le contenu complet du fichier.",
  boxAnnotate: 'Annoter une zone',
  boxPlaceholder: 'Décrivez la modification souhaitée… (Entrée pour enregistrer)',
  boxSave: 'Enregistrer',
  boxCancel: 'Annuler',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  ...zoomDe,
  title: 'Bild',
  preview: 'Bildvorschau: {name}',
  loading: 'Dokument wird gerendert...',
  failed: 'Dieses Bild konnte nicht angezeigt werden.',
  unsupported: 'Für die Bildvorschau ist der vollständige Dateiinhalt erforderlich.',
  boxAnnotate: 'Bereich markieren',
  boxPlaceholder: 'Änderung für diesen Bereich beschreiben… (Enter zum Speichern)',
  boxSave: 'Speichern',
  boxCancel: 'Abbrechen',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  ...zoomRu,
  title: 'Изображение',
  preview: 'Предварительный просмотр изображения: {name}',
  loading: 'Оформление документа...',
  failed: 'Это изображение не может быть отображено.',
  unsupported: 'Для предварительного просмотра изображения требуется полное содержимое файла.',
  boxAnnotate: 'Выделить область',
  boxPlaceholder: 'Опишите правку для этой области… (Enter для сохранения)',
  boxSave: 'Сохранить',
  boxCancel: 'Отмена',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  ...zoomPt,
  title: 'Imagem',
  preview: 'Visualização da imagem: {name}',
  loading: 'Renderizando documento...',
  failed: 'Esta imagem não pôde ser exibida.',
  unsupported: 'A visualização da imagem requer o conteúdo completo do arquivo.',
  boxAnnotate: 'Marcar área',
  boxPlaceholder: 'Descreva a alteração nesta área… (Enter para salvar)',
  boxSave: 'Salvar',
  boxCancel: 'Cancelar',
} satisfies Record<keyof typeof en, string>
