import { PDFDocument } from 'pdf-lib'
import { create } from 'qrcode'
import { code128Widths } from './code128'
import {
  expandSkuLabelJobs,
  skuLabelFileName,
  skuLabelSizeMm,
  type SkuLabelItem,
  type SkuLabelPrintOptions,
} from './skuLabelPrint'

const PX_PER_MM = 12
const FONT_SCALE = PX_PER_MM / 8

function todayText() {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function drawCode128(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, width: number, height: number) {
  const widths = code128Widths(text)
  const quiet = 8
  const modules = widths.reduce((sum, item) => sum + item, 0) + quiet * 2 || 1
  const unit = width / modules
  let cursor = x + quiet * unit
  widths.forEach((item, index) => {
    if (index % 2 === 0) ctx.fillRect(cursor, y, Math.max(item * unit, 0.5), height)
    cursor += item * unit
  })
}

function drawQr(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number) {
  const modules = create(text || '0', { errorCorrectionLevel: 'M' }).modules
  const quiet = 2
  const dim = modules.size + quiet * 2
  const cell = size / dim
  for (let row = 0; row < modules.size; row += 1) {
    for (let col = 0; col < modules.size; col += 1) {
      if (modules.get(row, col)) ctx.fillRect(x + (col + quiet) * cell, y + (row + quiet) * cell, cell, cell)
    }
  }
}

function drawLabel(
  ctx: CanvasRenderingContext2D,
  job: { code: string; lines: string[]; qr: boolean },
  x: number,
  y: number,
  width: number,
  height: number,
  fontSize: number,
) {
  ctx.fillStyle = '#fff'
  ctx.fillRect(x, y, width, height)
  ctx.fillStyle = '#000'
  const pad = 1.5 * PX_PER_MM
  const codeHeight = Math.min(height * 0.52, 18 * PX_PER_MM)
  const codeTop = y + pad
  if (job.qr) {
    const size = Math.min(width - pad * 2, codeHeight)
    drawQr(ctx, job.code, x + (width - size) / 2, codeTop, size)
  } else {
    drawCode128(ctx, job.code, x + pad, codeTop, width - pad * 2, codeHeight)
  }
  const scaledFont = Math.max(10, Math.round(fontSize * FONT_SCALE))
  const subFont = Math.max(9, Math.round((fontSize - 2) * FONT_SCALE))
  ctx.textAlign = 'center'
  ctx.font = `${scaledFont}px Arial, sans-serif`
  let textY = codeTop + codeHeight + scaledFont + 2
  ctx.fillText(job.code, x + width / 2, textY, width - pad * 2)
  ctx.font = `${subFont}px Arial, sans-serif`
  for (const line of job.lines) {
    textY += scaledFont
    if (textY > y + height - 2) break
    ctx.fillText(line, x + width / 2, textY, width - pad * 2)
  }
}

export function renderSkuLabelPreview(item: SkuLabelItem, options: SkuLabelPrintOptions) {
  const jobs = expandSkuLabelJobs([item], { ...options, action: options.action === 'printQr' || options.action === 'exportQr' ? 'exportQr' : 'exportPdf' }, todayText())
  const job = jobs[0]
  const size = skuLabelSizeMm(options.size === 'A4(3)' || options.size === 'A4(4)' ? '70x30' : options.size)
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(size.width * PX_PER_MM)
  canvas.height = Math.round(size.height * PX_PER_MM)
  const ctx = canvas.getContext('2d')
  if (!ctx || !job) return ''
  drawLabel(ctx, job, 0, 0, canvas.width, canvas.height, options.fontSize)
  return canvas.toDataURL('image/png')
}

export async function buildConfiguredSkuLabelPdf(items: SkuLabelItem[], options: SkuLabelPrintOptions) {
  const jobs = expandSkuLabelJobs(items, options, todayText())
  const page = skuLabelSizeMm(options.size)
  const doc = await PDFDocument.create()
  const labelW = options.size.startsWith('A4') ? 180 : page.width
  const labelH = options.size.startsWith('A4') ? Math.floor(270 / page.perPage) : page.height
  for (let index = 0; index < jobs.length; index += page.perPage) {
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(page.width * PX_PER_MM)
    canvas.height = Math.round(page.height * PX_PER_MM)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法生成标签画布')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    const slice = jobs.slice(index, index + page.perPage)
    slice.forEach((job, offset) => {
      const top = options.size.startsWith('A4')
        ? (8 + offset * (labelH + 4)) * PX_PER_MM
        : 0
      const left = options.size.startsWith('A4') ? 15 * PX_PER_MM : 0
      drawLabel(ctx, job, left, top, labelW * PX_PER_MM, labelH * PX_PER_MM, options.fontSize)
    })
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('标签图片生成失败')), 'image/png')
    })
    const image = await doc.embedPng(await png.arrayBuffer())
    const pdfPage = doc.addPage([page.width * 72 / 25.4, page.height * 72 / 25.4])
    pdfPage.drawImage(image, { x: 0, y: 0, width: pdfPage.getWidth(), height: pdfPage.getHeight() })
  }
  return doc.save()
}

export async function downloadConfiguredSkuLabelPdf(items: SkuLabelItem[], options: SkuLabelPrintOptions) {
  const bytes = await buildConfiguredSkuLabelPdf(items, options)
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = skuLabelFileName()
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function printConfiguredSkuLabels(items: SkuLabelItem[], options: SkuLabelPrintOptions) {
  const bytes = await buildConfiguredSkuLabelPdf(items, options)
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
  const win = window.open(url, '_blank')
  if (!win) {
    URL.revokeObjectURL(url)
    throw new Error('浏览器拦截了打印窗口，请允许弹出窗口后重试')
  }
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
