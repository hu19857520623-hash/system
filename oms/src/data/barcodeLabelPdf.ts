import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import { create } from 'qrcode'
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

function drawQr(page: PDFPage, text: string, x: number, y: number, size: number) {
  const modules = create(String(text || '').trim() || '0', { errorCorrectionLevel: 'M' }).modules
  const n = modules.size
  const quiet = 1
  const dim = n + quiet * 2
  const cell = size / dim
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) {
      if (!modules.get(row, col)) continue
      page.drawRectangle({
        x: x + (col + quiet) * cell,
        y: y + (dim - 1 - (row + quiet)) * cell,
        width: cell,
        height: cell,
        color: rgb(0, 0, 0),
      })
    }
  }
}

function drawSkuLabelPage(page: PDFPage, code: string, fontBold: PDFFont) {
  const padX = mm(2)
  const padBottom = mm(1)
  const textSize = 7
  const textReserve = mm(5)
  const qrSize = Math.min(mm(22), PAGE_W - padX * 2, PAGE_H - mm(1.5) - padBottom - textReserve)
  const qrX = (PAGE_W - qrSize) / 2
  const qrY = padBottom + textReserve
  drawQr(page, code, qrX, qrY, qrSize)

  let size = textSize
  const maxWidth = PAGE_W - padX * 2
  const natural = fontBold.widthOfTextAtSize(code, size)
  if (natural > maxWidth) size = size * (maxWidth / natural)
  const textW = fontBold.widthOfTextAtSize(code, size)
  page.drawText(code, {
    x: Math.max(padX, (PAGE_W - textW) / 2),
    y: padBottom + mm(1),
    size,
    font: fontBold,
    color: rgb(0, 0, 0),
  })
}

export async function buildBarcodeLabelsPdf(inputs: BarcodeLabelInput[]): Promise<Uint8Array> {
  const codes = expandBarcodeLabelCodes(inputs)
  if (!codes.length) throw new Error('没有可下载的 SKU 标签')

  const doc = await PDFDocument.create()
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold)
  for (const code of codes) {
    const page = doc.addPage([PAGE_W, PAGE_H])
    drawSkuLabelPage(page, code, fontBold)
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
