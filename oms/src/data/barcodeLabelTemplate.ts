import { getCustomerSkuDisplay } from './skuCode'
import { code128Svg } from './code128'
import { pageNotice } from '../utils/pageConfirm'

export type LabelCodeType = 'qr' | 'barcode'

/** 50×30mm 客户 SKU 标签：文字和二维码均使用客户 SKU。 */

export interface BarcodeLabelInput {
  code: string
  copies?: number
}

function escapeHtml(value: string) {
  return value.replace(/[<>&"]/g, (char) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[char] || char
  ))
}

export function resolveBarcodeLabelCode(input: {
  sku: string
  customerCode?: string
  customerSku?: string
}): string {
  return getCustomerSkuDisplay({ internalSku: input.sku, customerSku: input.customerSku }, input.customerCode)
}

export const BARCODE_LABEL_STYLE = `@page{size:50mm 30mm;margin:0}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:#000;font-family:Arial,Helvetica,sans-serif}
body{display:block}
.label{width:50mm;height:30mm;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:1.5mm 2mm 1mm;overflow:hidden;page-break-after:always}
.barcode-wrap{flex:1 1 auto;display:flex;align-items:center;justify-content:center;width:100%;min-height:0;max-height:22mm}
.barcode-wrap svg{width:22mm;height:22mm;display:block}
.barcode-wrap svg:not(.qr){width:44mm;height:14mm}
.code{margin:0.8mm 0 0;padding:0;font:700 8px/1.15 Arial,Helvetica,sans-serif;text-align:center;letter-spacing:.02em;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
@media print{html,body{width:50mm;height:30mm}.label{page-break-inside:avoid}}`

export function buildBarcodeLabelArticle(code: string, svgMarkup: string) {
  return `<article class="label"><div class="barcode-wrap">${svgMarkup}</div><p class="code">${escapeHtml(code)}</p></article>`
}

export function buildBarcodeLabelHtml(articles: string, title = '条码标签') {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${BARCODE_LABEL_STYLE}</style></head><body>${articles}</body></html>`
}

export async function renderBarcodeSvg(code: string, codeType: LabelCodeType = 'qr') {
  if (codeType === 'barcode') {
    if (!/^[\x20-\x7e]+$/.test(code.trim())) throw new Error('条形码仅支持英文、数字及英文符号，请选择二维码')
    return code128Svg(code)
  }
  const { create } = await import('qrcode')
  const payload = String(code || '').trim() || '0'
  const modules = create(payload, { errorCorrectionLevel: 'M' }).modules
  const quiet = 4
  const n = modules.size
  const dim = n + quiet * 2
  const rects: string[] = []
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (modules.get(y, x)) {
        rects.push(`<rect x="${x + quiet}" y="${y + quiet}" width="1" height="1"/>`)
      }
    }
  }
  const label = payload.replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[ch] || ch))
  return `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="${label}">${rects.join('')}</svg>`
}

export async function buildBarcodeLabelsHtml(inputs: BarcodeLabelInput[], title = '条码标签', codeType: LabelCodeType = 'qr') {
  const articles: string[] = []
  for (const item of inputs) {
    const code = String(item.code || '').trim()
    if (!code) continue
    const svg = await renderBarcodeSvg(code, codeType)
    const article = buildBarcodeLabelArticle(code, svg)
    const copies = Math.max(1, Math.min(Number(item.copies) || 1, 500))
    for (let i = 0; i < copies; i += 1) articles.push(article)
  }
  return buildBarcodeLabelHtml(articles.join(''), title)
}

export async function printBarcodeLabels(inputs: BarcodeLabelInput[], title = '条码标签', codeType: LabelCodeType = 'qr') {
  if (!inputs.length) {
    pageNotice('没有可打印的标签')
    return false
  }
  const win = window.open('', '_blank', 'width=520,height=640')
  if (!win) {
    pageNotice('浏览器拦截了打印窗口，请允许弹出窗口后重试')
    return false
  }
  let html: string
  try { html = await buildBarcodeLabelsHtml(inputs, title, codeType) }
  catch (error) { win.close(); throw error }
  win.document.write(html)
  win.document.close()
  win.focus()
  window.setTimeout(() => win.print(), 200)
  return true
}

export function downloadBarcodeLabelHtml(inputs: BarcodeLabelInput[], filename: string) {
  void buildBarcodeLabelsHtml(inputs, filename).then((html) => {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename.endsWith('.html') ? filename : `${filename}.html`
    anchor.click()
    URL.revokeObjectURL(url)
  })
}
