/**
 * Lazily-loaded Mermaid rendering runtime and SVG/PNG export helpers.
 * Only downloaded by the browser when a Markdown document actually contains a `mermaid` code block.
 */
import 'mermaid/dist/mermaid.min.js'
import DOMPurify from 'dompurify'

interface GlobalMermaidApi {
  initialize(config: Record<string, unknown>): void
  render(id: string, definition: string): Promise<{ readonly svg: string }>
}

let initializedTheme: 'dark' | 'default' | null = null
let renderSeq = 0

function resolveMermaidGlobal(): GlobalMermaidApi | undefined {
  const candidate: unknown = Reflect.get(globalThis, 'mermaid')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  if (typeof Reflect.get(candidate, 'render') !== 'function') return undefined
  return candidate as GlobalMermaidApi
}

/**
 * Render one Mermaid diagram definition into sanitized SVG markup.
 * @param definition - Mermaid DSL source.
 * @param dark - whether dark UI theme is active.
 * @returns sanitized inline SVG markup.
 */
export async function renderMermaidSvg(definition: string, dark: boolean): Promise<string> {
  const api = resolveMermaidGlobal()
  if (api === undefined) throw new Error('Mermaid runtime unavailable')
  const theme = dark ? 'dark' : 'default'
  if (initializedTheme !== theme) {
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme,
    })
    initializedTheme = theme
  }
  renderSeq += 1
  const { svg } = await api.render(`reins-mmd-${String(renderSeq)}`, definition)
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['foreignObject'],
  })
}

/**
 * Trigger a browser download of raw SVG markup.
 * @param svg - rendered SVG markup.
 * @param fileName - suggested download filename.
 */
export function downloadMermaidSvg(svg: string, fileName = 'diagram.svg'): void {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  setTimeout(() => { URL.revokeObjectURL(url) }, 30_000)
}

/**
 * Rasterize rendered SVG markup onto a 2x HiDPI canvas and trigger a PNG download.
 * @param svg - rendered SVG markup.
 * @param fileName - suggested download filename.
 */
export async function downloadMermaidPng(svg: string, fileName = 'diagram.png'): Promise<void> {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const image = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
      const img = new Image()
      img.onload = () => { resolveImg(img) }
      img.onerror = () => { rejectImg(new Error('Failed to decode SVG for PNG export')) }
      img.src = url
    })
    const width = Math.max(1, Math.ceil(image.naturalWidth || 800))
    const height = Math.max(1, Math.ceil(image.naturalHeight || 600))
    const scale = 2
    const canvas = document.createElement('canvas')
    canvas.width = width * scale
    canvas.height = height * scale
    const ctx = canvas.getContext('2d')
    if (ctx === null) throw new Error('Canvas 2D context unavailable')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.scale(scale, scale)
    ctx.drawImage(image, 0, 0, width, height)
    const pngBlob = await new Promise<Blob | null>((resolveBlob) => {
      canvas.toBlob(resolveBlob, 'image/png')
    })
    if (pngBlob === null) throw new Error('PNG encoding failed')
    const pngUrl = URL.createObjectURL(pngBlob)
    const link = document.createElement('a')
    link.href = pngUrl
    link.download = fileName
    link.click()
    setTimeout(() => { URL.revokeObjectURL(pngUrl) }, 30_000)
  } finally {
    URL.revokeObjectURL(url)
  }
}
