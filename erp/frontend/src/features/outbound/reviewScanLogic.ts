export interface ReviewStationItem {
  id: number
  productId: number
  sku: string
  customerSku?: string | null
  barcode?: string | null
  platformBarcode?: string | null
  platformBarcodes?: string[]
  productName: string
  spec?: string
  imageUrl?: string | null
  qty: number
  pickedQty: number
  needsRelabel: boolean
  unitIndices: number[]
  labelCount: number
  oldBarcode?: string | null
  relabelScannedAt?: string
}

export interface ReviewStationOrder {
  id: number
  outboundNo: string
  warehouseCode: string
  customerCode: string
  customerName: string
  platform: string
  fbaWarehouse: string
  takealotBookingRef: string
  status: string
  workStatus: string
  statusLabel: string
  needsRelabel: boolean
  relabelConfirmedAt: string
  reviewedAt: string
  relabelPrintCount: number
  remark: string
  totalQty: number
  items: ReviewStationItem[]
}

export type ReviewScanMatchResult =
  | { kind: 'matched'; item: ReviewStationItem; normalizedCode: string }
  | { kind: 'new_label_rescan'; item: ReviewStationItem; normalizedCode: string }
  | { kind: 'ambiguous'; items: ReviewStationItem[]; normalizedCode: string }
  | { kind: 'not_in_order'; normalizedCode: string }

export type ReviewScanApplyResult =
  | { outcome: 'relabel_ok'; nextQty: number; unitIndex: number }
  | { outcome: 'no_relabel_ok'; nextQty: number; unitIndex: null }
  | { outcome: 'overscan'; expectedQty: number }
  | { outcome: 'missing_label'; unitIndex: number }

export function normalizeReviewCode(raw: string | null | undefined): string {
  return String(raw || '').trim().toUpperCase()
}

function uniquePrimaryCodes(item: ReviewStationItem): string[] {
  const codes = [item.sku, item.customerSku, item.barcode]
    .map(normalizeReviewCode)
    .filter(Boolean)
  return [...new Set(codes)]
}

function platformCodes(item: ReviewStationItem): string[] {
  const codes = [item.platformBarcode, ...(item.platformBarcodes || [])]
    .map(normalizeReviewCode)
    .filter(Boolean)
  return [...new Set(codes)]
}

/**
 * Matches a scanned barcode against items in the current outbound order:
 * 1. Matches unique product code (`sku`, `customerSku`, `barcode`).
 * 2. If ambiguous across multiple SKUs in the same order, refuses to guess.
 * 3. For `needsRelabel = false` items, also accepts their bound platform barcode (e.g. pre-labeled 990 code).
 * 4. For `needsRelabel = true` items, detects accidental scanning of the new 990 platform label.
 */
export function matchReviewScan(
  items: ReviewStationItem[],
  rawCode: string,
): ReviewScanMatchResult {
  const normalizedCode = normalizeReviewCode(rawCode)
  if (!normalizedCode) {
    return { kind: 'not_in_order', normalizedCode }
  }

  const primaryMatches = items.filter(item => uniquePrimaryCodes(item).includes(normalizedCode))
  if (primaryMatches.length === 1) {
    return { kind: 'matched', item: primaryMatches[0], normalizedCode }
  }
  if (primaryMatches.length > 1) {
    return { kind: 'ambiguous', items: primaryMatches, normalizedCode }
  }

  // Fallback to platform barcodes (e.g., 990...)
  const noRelabelPlatformMatches = items.filter(
    item => !item.needsRelabel && platformCodes(item).includes(normalizedCode),
  )
  if (noRelabelPlatformMatches.length === 1) {
    return { kind: 'matched', item: noRelabelPlatformMatches[0], normalizedCode }
  }
  if (noRelabelPlatformMatches.length > 1) {
    return { kind: 'ambiguous', items: noRelabelPlatformMatches, normalizedCode }
  }

  const relabelNewLabelMatch = items.find(
    item => item.needsRelabel && platformCodes(item).includes(normalizedCode),
  )
  if (relabelNewLabelMatch) {
    return { kind: 'new_label_rescan', item: relabelNewLabelMatch, normalizedCode }
  }

  return { kind: 'not_in_order', normalizedCode }
}

export function applyReviewScan(
  item: ReviewStationItem,
  currentScannedQty: number,
): ReviewScanApplyResult {
  const current = Math.max(0, Math.floor(currentScannedQty || 0))
  if (current >= item.qty) {
    return { outcome: 'overscan', expectedQty: item.qty }
  }
  const nextQty = current + 1
  if (!item.needsRelabel) {
    return { outcome: 'no_relabel_ok', nextQty, unitIndex: null }
  }
  const unitIndex = item.unitIndices[current] ?? nextQty
  if (!item.unitIndices.includes(unitIndex)) {
    return { outcome: 'missing_label', unitIndex }
  }
  return { outcome: 'relabel_ok', nextQty, unitIndex }
}

export function isOutboundOrderCodeCandidate(raw: string): boolean {
  const code = normalizeReviewCode(raw)
  return /^(OB|OUT|TKL-OB|CK)[-A-Z0-9]{4,}$/.test(code)
}

export type PrintJobStatus = 'pending' | 'printing' | 'submitted' | 'failed' | 'awaiting_confirm'

export interface ReviewPrintJob {
  id: string
  orderId: number
  itemId: number
  sku: string
  unitIndex: number
  reprint: boolean
  status: PrintJobStatus
  error?: string
}

export class ReviewPrintQueue {
  private jobs: ReviewPrintJob[] = []
  private running = false

  snapshot() {
    return this.jobs.map(job => ({ ...job }))
  }

  hasBlockingFailure() {
    return this.jobs.some(job => job.status === 'failed' || job.status === 'pending' || job.status === 'printing')
  }

  enqueue(job: Omit<ReviewPrintJob, 'status'>) {
    const existing = this.jobs.find(row => row.id === job.id && row.status !== 'failed')
    if (existing) return existing
    const next: ReviewPrintJob = { ...job, status: 'pending' }
    this.jobs.push(next)
    return next
  }

  async run(worker: (job: ReviewPrintJob) => Promise<void>) {
    if (this.running) return
    this.running = true
    try {
      for (const job of this.jobs) {
        if (job.status !== 'pending' && job.status !== 'failed') continue
        job.status = 'printing'
        try {
          await worker(job)
          job.status = 'submitted'
          job.error = undefined
        } catch (error) {
          job.status = 'failed'
          job.error = error instanceof Error ? error.message : '打印失败'
          throw error
        }
      }
    } finally {
      this.running = false
    }
  }
}

let silentPrintFrame: HTMLIFrameElement | null = null

/**
 * Triggers PDF printing inside a hidden iframe.
 * When Chrome is launched with `--kiosk-printing`, this prints directly to the default
 * thermal label printer with zero print-dialog interruption.
 */
export function printPdfBlobUrl(blobUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      resolve()
      return
    }
    if (!silentPrintFrame || !silentPrintFrame.isConnected) {
      silentPrintFrame = document.createElement('iframe')
      silentPrintFrame.style.position = 'fixed'
      silentPrintFrame.style.right = '0'
      silentPrintFrame.style.bottom = '0'
      silentPrintFrame.style.width = '1px'
      silentPrintFrame.style.height = '1px'
      silentPrintFrame.style.border = '0'
      silentPrintFrame.style.opacity = '0'
      silentPrintFrame.style.pointerEvents = 'none'
      document.body.appendChild(silentPrintFrame)
    }
    const frame = silentPrintFrame
    let settled = false
    const finish = (err?: unknown) => {
      if (settled) return
      settled = true
      frame.onload = null
      frame.onerror = null
      if (err) reject(err)
      else resolve()
    }
    const timer = window.setTimeout(() => finish(new Error('打印结果待确认：浏览器未能在时限内完成打印提交')), 8000)
    frame.onload = () => {
      window.clearTimeout(timer)
      try {
        frame.contentWindow?.focus()
        frame.contentWindow?.print()
        finish()
      } catch (error) {
        finish(error)
      }
    }
    frame.onerror = () => {
      window.clearTimeout(timer)
      finish(new Error('标签 PDF 加载失败，无法打印'))
    }
    frame.src = blobUrl
  })
}
