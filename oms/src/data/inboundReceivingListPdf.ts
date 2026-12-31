import { PDFDocument } from 'pdf-lib'
import { code128Widths } from './code128'
import type { InboundReceivingListDoc, InboundReceivingListSku } from './inboundReceivingList'

const PX_PER_MM = 6
const PAGE_W = 210 * PX_PER_MM
const PAGE_H = 297 * PX_PER_MM
const MARGIN = 10 * PX_PER_MM
const CONTENT_W = PAGE_W - MARGIN * 2
const COLS = [10, 62, 22, 32, 16, 24, 24].map(mm => mm * PX_PER_MM)
const FONT = '12px "Microsoft YaHei","PingFang SC",Arial,sans-serif'
const FONT_BOLD = '700 12px "Microsoft YaHei","PingFang SC",Arial,sans-serif'

function formatWeight(value?: number | null) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return ''
  return n.toFixed(3)
}

function formatDims(sku: InboundReceivingListSku) {
  const l = Number(sku.lengthCm)
  const w = Number(sku.widthCm)
  const h = Number(sku.heightCm)
  if (![l, w, h].every(n => Number.isFinite(n) && n > 0)) return ''
  return `${l.toFixed(2)}*${w.toFixed(2)}*${h.toFixed(2)}`
}

function truncateName(name: string, max = 16) {
  const text = String(name || '').trim()
  return text.length <= max ? text : `${text.slice(0, max)}...`
}

function drawCode128(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, width: number, height: number) {
  const widths = code128Widths(text)
  const modules = widths.reduce((sum, item) => sum + item, 0) || 1
  const unit = width / modules
  let cursor = x
  widths.forEach((item, index) => {
    if (index % 2 === 0) ctx.fillRect(cursor, y, Math.max(item * unit, 0.6), height)
    cursor += item * unit
  })
}

function skuGroupHeight(sku: InboundReceivingListSku) {
  const boxes = Math.max(1, sku.boxes.length)
  const info = sku.firstArrival ? 22 * PX_PER_MM : 16 * PX_PER_MM
  return Math.max(info, boxes * 8 * PX_PER_MM)
}

function drawHeader(ctx: CanvasRenderingContext2D, doc: InboundReceivingListDoc, pageNo: number, pageCount: number) {
  const inboundNo = String(doc.inboundNo || '').trim()
  ctx.fillStyle = '#000'
  drawCode128(ctx, inboundNo || 'inbound', MARGIN, MARGIN, 68 * PX_PER_MM, 14 * PX_PER_MM)
  ctx.font = '700 28px "Microsoft YaHei","PingFang SC",Arial,sans-serif'
  ctx.textAlign = 'center'
  ctx.fillText('入库清单', PAGE_W / 2, MARGIN + 10 * PX_PER_MM)
  ctx.font = FONT
  ctx.textAlign = 'right'
  ctx.fillText(`${pageNo}/${pageCount} P`, PAGE_W - MARGIN, MARGIN + 4 * PX_PER_MM)

  const meta = [
    [`入库单: ${inboundNo}`, `创建时间: ${doc.createdAt || ''}`],
    [`交货仓库/目的仓库: ${doc.shipWarehouse || 'TKL'}/${doc.destWarehouse || 'TKL'}`, `客户代码: ${doc.customerCode || ''}`],
    [`跟踪号: ${doc.trackingNo || ''}`, `参考号: ${doc.referenceNo || ''}`],
    [`关税类型: ${doc.dutyType || ''}`, `报关类型: ${doc.customsType || ''}`],
    [`备注: ${doc.remark || ''}`, ''],
  ]
  ctx.textAlign = 'left'
  ctx.font = FONT
  meta.forEach((row, index) => {
    const y = MARGIN + 20 * PX_PER_MM + index * 5 * PX_PER_MM
    ctx.fillText(row[0], MARGIN, y)
    ctx.fillText(row[1], MARGIN + CONTENT_W / 2, y)
  })
  return MARGIN + 48 * PX_PER_MM
}

function drawTableHeader(ctx: CanvasRenderingContext2D, y: number) {
  const labels = ['NO.', 'Sku Information', '产品单重 / KG', '长*宽*高 / CM', '箱号', '预期数', '收货数']
  let x = MARGIN
  ctx.font = FONT_BOLD
  ctx.textAlign = 'center'
  labels.forEach((label, index) => {
    ctx.strokeRect(x, y, COLS[index], 10 * PX_PER_MM)
    const lines = label.split(' / ')
    if (lines.length === 2) {
      ctx.fillText(lines[0], x + COLS[index] / 2, y + 4 * PX_PER_MM)
      ctx.fillText(`/ ${lines[1]}`, x + COLS[index] / 2, y + 8 * PX_PER_MM)
    } else {
      ctx.fillText(label, x + COLS[index] / 2, y + 6.5 * PX_PER_MM)
    }
    x += COLS[index]
  })
  return y + 10 * PX_PER_MM
}

function drawSkuGroup(ctx: CanvasRenderingContext2D, sku: InboundReceivingListSku, index: number, y: number) {
  const boxes = sku.boxes.length ? sku.boxes : [{ boxNo: 1, expectedQty: 0 }]
  const height = skuGroupHeight(sku)
  const boxH = height / boxes.length
  let x = MARGIN
  ctx.strokeRect(x, y, COLS[0], height)
  ctx.font = FONT
  ctx.textAlign = 'center'
  ctx.fillText(String(index + 1), x + COLS[0] / 2, y + height / 2 + 4)
  x += COLS[0]
  ctx.strokeRect(x, y, COLS[1], height)
  ctx.textAlign = 'left'
  ctx.fillText(`sku: ${sku.sku}`, x + 6, y + 5 * PX_PER_MM)
  ctx.fillText(`name: ${truncateName(sku.name)}`, x + 6, y + 9 * PX_PER_MM)
  ctx.beginPath()
  ctx.moveTo(x + 6, y + 10.2 * PX_PER_MM)
  ctx.lineTo(x + COLS[1] - 6, y + 10.2 * PX_PER_MM)
  ctx.stroke()
  ctx.fillText(`ref: ${sku.ref || ''}`, x + 6, y + 14 * PX_PER_MM)
  if (sku.firstArrival) ctx.fillText('首次到货', x + 6, y + 19 * PX_PER_MM)
  x += COLS[1]
  ctx.strokeRect(x, y, COLS[2], height)
  ctx.textAlign = 'center'
  ctx.fillText(formatWeight(sku.weightKg), x + COLS[2] / 2, y + height / 2 + 4)
  x += COLS[2]
  ctx.strokeRect(x, y, COLS[3], height)
  ctx.fillText(formatDims(sku), x + COLS[3] / 2, y + height / 2 + 4)
  x += COLS[3]
  boxes.forEach((box, boxIndex) => {
    const rowY = y + boxIndex * boxH
    let cellX = x
    ;[String(box.boxNo), box.expectedQty ? String(box.expectedQty) : '', box.receivedQty == null ? '' : String(box.receivedQty)].forEach((text, cellIndex) => {
      ctx.strokeRect(cellX, rowY, COLS[4 + cellIndex], boxH)
      ctx.fillText(text, cellX + COLS[4 + cellIndex] / 2, rowY + boxH / 2 + 4)
      cellX += COLS[4 + cellIndex]
    })
  })
  return y + height
}

function drawFooter(ctx: CanvasRenderingContext2D, doc: InboundReceivingListDoc) {
  const boxTotal = new Set(doc.skus.flatMap(sku => sku.boxes.map(box => box.boxNo))).size
  const y = PAGE_H - MARGIN - 8 * PX_PER_MM
  ctx.font = FONT
  ctx.textAlign = 'left'
  ctx.fillText(`客服备注: ${doc.csRemark || ''}`, MARGIN, y)
  ctx.fillText(`打印时间： ${doc.printedAt || ''}`, MARGIN, y + 5 * PX_PER_MM)
  ctx.textAlign = 'center'
  ctx.fillText(`总箱数: ${boxTotal}`, PAGE_W / 2, y + 2 * PX_PER_MM)
  ctx.textAlign = 'right'
  ctx.fillText('收货日期:____________', PAGE_W - MARGIN, y + 2 * PX_PER_MM)
}

function paginate(doc: InboundReceivingListDoc) {
  const pages: InboundReceivingListSku[][] = [[]]
  const usable = PAGE_H - MARGIN - 18 * PX_PER_MM - (MARGIN + 58 * PX_PER_MM)
  let used = 0
  for (const sku of doc.skus) {
    const height = skuGroupHeight(sku)
    if (pages[pages.length - 1].length && used + height > usable) {
      pages.push([])
      used = 0
    }
    pages[pages.length - 1].push(sku)
    used += height
  }
  return pages
}

function renderPage(doc: InboundReceivingListDoc, skus: InboundReceivingListSku[], pageNo: number, pageCount: number, startIndex: number) {
  const canvas = document.createElement('canvas')
  canvas.width = PAGE_W
  canvas.height = PAGE_H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法生成入库清单画布')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, PAGE_W, PAGE_H)
  ctx.fillStyle = '#000'
  ctx.strokeStyle = '#000'
  let y = drawHeader(ctx, doc, pageNo, pageCount)
  y = drawTableHeader(ctx, y)
  if (!skus.length) {
    ctx.strokeRect(MARGIN, y, CONTENT_W, 10 * PX_PER_MM)
    ctx.textAlign = 'center'
    ctx.font = FONT
    ctx.fillText('暂无明细', PAGE_W / 2, y + 6.5 * PX_PER_MM)
  } else {
    skus.forEach((sku, index) => {
      y = drawSkuGroup(ctx, sku, startIndex + index, y)
    })
  }
  drawFooter(ctx, doc)
  return canvas
}

export async function buildInboundReceivingListPdf(doc: InboundReceivingListDoc) {
  const pages = paginate(doc)
  const pdf = await PDFDocument.create()
  let startIndex = 0
  for (let index = 0; index < pages.length; index += 1) {
    const canvas = renderPage(doc, pages[index], index + 1, pages.length, startIndex)
    startIndex += pages[index].length
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('入库清单图片生成失败')), 'image/png')
    })
    const image = await pdf.embedPng(await png.arrayBuffer())
    const page = pdf.addPage([595.28, 841.89])
    page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() })
  }
  return pdf.save()
}

export function inboundReceivingListPdfName(inboundNo: string) {
  return `入库清单_${inboundNo || 'inbound'}.pdf`
}
