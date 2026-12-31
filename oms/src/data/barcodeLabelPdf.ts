import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import { code128Widths } from './code128'
import type { BarcodeLabelInput } from './barcodeLabelTemplate'
import { pageNotice } from '../utils/pageConfirm'

const PT_PER_MM = 72 / 25.4
const PAGE_W = 50 * PT_PER_MM
const PAGE_H = 30 * PT_PER_MM

function mm(value: number) {
  return value * PT_PER_MM
}

function expandBarcodeLabelCodes(inputs: BarcodeLabelInput[]) {
  const codes: string[] = []
  for (const item of inputs) {
    const code = String(item.code || '').trim()
    if (!code) continue
    const copies = Math.max(1, Math.min(Number(item.copies) || 1, 500))
    for (let i = 0; i < copies; i += 1) codes.push(code)
  }
  return codes
}

function drawCode128(page: PDFPage, text: string, x: number, y: number, width: number, height: number) {
  const widths = code128Widths(text)
  const quiet = 10
  const modules = widths.reduce((sum, item) => sum + item, 0) + quiet * 2 || 1
  const unit = width / modules
  let cursor = x + quiet * unit
  widths.forEach((item, index) => {
    const barWidth = item * unit
    if (index % 2 === 0) {
      page.drawRectangle({
        x: cursor,
        y,
        width: Math.max(barWidth, 0.3),
        height,
        color: rgb(0, 0, 0),
      })
    }
    cursor += barWidth
  })
}

function drawSkuLabelPage(page: PDFPage, code: string, font: PDFFont) {
  const padX = mm(2)
  drawCode128(page, code, padX, mm(8), PAGE_W - padX * 2, mm(16))

  let size = 9
  const maxWidth = PAGE_W - padX * 2
  const natural = font.widthOfTextAtSize(code, size)
  if (natural > maxWidth) size = size * (maxWidth / natural)
  const textW = font.widthOfTextAtSize(code, size)
  page.drawText(code, {
    x: Math.max(padX, (PAGE_W - textW) / 2),
    y: mm(2.4),
    size,
    font,
    color: rgb(0, 0, 0),
  })
}

export async function buildBarcodeLabelsPdf(inputs: BarcodeLabelInput[]): Promise<Uint8Array> {
  const codes = expandBarcodeLabelCodes(inputs)
  if (!codes.length) throw new Error('没有可下载的 SKU 标签')

  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const code of codes) {
    const page = doc.addPage([PAGE_W, PAGE_H])
    drawSkuLabelPage(page, code, font)
  }
  return doc.save({ useObjectStreams: true })
}

function barcodeLabelPdfUrl(bytes: Uint8Array) {
  return URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
}

export async function downloadBarcodeLabelsPdf(inputs: BarcodeLabelInput[], filename: string) {
  if (!inputs.length) {
    pageNotice('没有可下载的 SKU 标签')
    return
  }
  const url = barcodeLabelPdfUrl(await buildBarcodeLabelsPdf(inputs))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${filename.replace(/\.(html|pdf)$/i, '')}.pdf`
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
