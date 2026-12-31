import { BadRequestException } from '@nestjs/common'
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import {
  buildBarcodeLabelArticle,
  buildBarcodeLabelHtml,
  normalizeBarcodeLabelCopies,
  resolveBarcodeLabelCode,
  type BarcodeLabelInput,
} from '@erp/shared/barcode-label'
import { code128Widths } from '@erp/shared/code128'
import { qrSvg } from './qr-code'

export type SkuLabelLine = {
  sku: string
  barcode?: string | null
  qty?: number | null
}

export function buildSkuLabelInputs(
  lines: SkuLabelLine[],
  customerCode?: string | null,
): BarcodeLabelInput[] {
  const inputs: BarcodeLabelInput[] = []
  for (const line of lines || []) {
    const code = resolveBarcodeLabelCode({
      sku: String(line.sku || ''),
      barcode: String(line.barcode || ''),
      customerCode: String(customerCode || ''),
    })
    if (!code) continue
    inputs.push({ code, copies: Math.max(1, Math.floor(Number(line.qty) || 0)) })
  }
  return inputs
}

/** 与商品主数据「打印 SKU 标签」同一模板：50×30mm 二维码 + 编码文本 */
export function buildSkuLabelsHtml(
  lines: SkuLabelLine[],
  options: { customerCode?: string | null; title?: string } = {},
) {
  const articles: string[] = []
  for (const item of buildSkuLabelInputs(lines, options.customerCode)) {
    const article = buildBarcodeLabelArticle(item.code, qrSvg(item.code))
    const copies = normalizeBarcodeLabelCopies(item.copies)
    for (let i = 0; i < copies; i += 1) articles.push(article)
  }
  return buildBarcodeLabelHtml(articles.join(''), options.title || 'SKU 标签')
}

const PT_PER_MM = 72 / 25.4
const PAGE_W = 50 * PT_PER_MM
const PAGE_H = 30 * PT_PER_MM

function mm(value: number) {
  return value * PT_PER_MM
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

function expandSkuLabelCodes(lines: SkuLabelLine[], customerCode?: string | null) {
  const codes: string[] = []
  for (const item of buildSkuLabelInputs(lines, customerCode)) {
    const copies = normalizeBarcodeLabelCopies(item.copies)
    for (let i = 0; i < copies; i += 1) codes.push(item.code)
  }
  return codes
}

function drawSkuLabelPage(page: PDFPage, code: string, font: PDFFont) {
  const padX = mm(2)
  const barcodeY = mm(8)
  const barcodeH = mm(16)
  drawCode128(page, code, padX, barcodeY, PAGE_W - padX * 2, barcodeH)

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

export async function buildSkuLabelsPdfBuffer(
  lines: SkuLabelLine[],
  options: { customerCode?: string | null } = {},
): Promise<Buffer> {
  const codes = expandSkuLabelCodes(lines, options.customerCode)
  if (!codes.length) throw new BadRequestException('没有可打印的 SKU 标签')

  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const code of codes) {
    const page = doc.addPage([PAGE_W, PAGE_H])
    drawSkuLabelPage(page, code, font)
  }
  return Buffer.from(await doc.save({ useObjectStreams: true }))
}
