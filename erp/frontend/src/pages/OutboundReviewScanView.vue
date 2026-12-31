<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { userFacingError } from '@erp/shared/user-facing-error'
import { outboundApi, warehouseApi } from '@/api/client'
import { useAppStore } from '@/stores/app'
import {
  applyReviewScan,
  matchReviewScan,
  normalizeReviewCode,
  printPdfBlobUrl,
  ReviewPrintQueue,
  type ReviewStationItem,
  type ReviewStationOrder,
} from '@/features/outbound/reviewScanLogic'
import OutboundPackDialog from '@/components/outbound/OutboundPackDialog.vue'
import { playReviewScanSound, type ReviewScanTone } from '@/features/outbound/reviewScanSound'

interface QueueRow {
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
  skuCount: number
  relabelSkuCount: number
  relabelQty: number
  unitLabelCount: number
  totalQty: number
  skuSummary: string
  pickedAt: string
  createdAt: string
}

interface ScanBanner {
  tone: 'idle' | 'success' | 'info' | 'error' | 'warn'
  title: string
  detail: string
  timestamp: string
}

interface SavedOrderProgress {
  scannedByItemId: Record<number, number>
  lastCodeByItemId: Record<number, string>
  printedByItemId: Record<number, number>
  lastPrinted: { itemId: number; sku: string; unitIndex: number } | null
}

const app = useAppStore()
const route = useRoute()
const router = useRouter()

const warehouses = ref<Array<{ code: string; name: string }>>([])
const warehouseFilter = ref('all')
const queueKeyword = ref('')
const includeReviewed = ref(false)
const queueLoading = ref(false)
const queue = ref<QueueRow[]>([])

const stationLoading = ref(false)
const currentOrder = ref<ReviewStationOrder | null>(null)
const scanInput = ref('')
const scanInputRef = ref<HTMLInputElement | null>(null)

const soundEnabled = ref(true)
const autoPrintEnabled = ref(true)
const saving = ref(false)
const showPrinterHelp = ref(false)
const packVisible = ref(false)
const packOrder = ref<{ id: number; outboundNo?: string } | null>(null)
const printQueue = new ReviewPrintQueue()
const printFailed = ref(false)
const canDisableAutoPrint = computed(() => app.hasPerm('outbound.create'))

const scannedByItemId = ref<Record<number, number>>({})
const lastCodeByItemId = ref<Record<number, string>>({})
const printedByItemId = ref<Record<number, number>>({})
const lastPrinted = ref<{ itemId: number; sku: string; unitIndex: number } | null>(null)
const activeClientRequestId = ref('')
const scanLogs = ref<Array<{ time: string; code: string; tone: ScanBanner['tone']; message: string }>>([])

const banner = ref<ScanBanner>({
  tone: 'idle',
  title: '请扫描出库单号或从左侧点击待复核出库单',
  detail: '进入单据后，直接用扫码枪逐件扫描商品唯一原码：需换标自动静默打印客户标签，免换标仅核验计数',
  timestamp: '',
})

// Preloaded PDF Blob URL cache keyed by `${orderId}:${sku}:${unitIndex}`
const labelBlobCache = new Map<string, string>()
const preloadTotal = ref(0)
const preloadLoaded = ref(0)
const preloadFailed = ref(0)

// Global USB scanner buffer (catches scans even if input temporarily loses focus)
let globalScanBuffer = ''
let globalScanLastKeyAt = 0

const canSaveReview = computed(() =>
  app.hasPerm('outbound.pack') || app.hasPerm('outbound.relabel'),
)

const totalScannedQty = computed(() => {
  if (!currentOrder.value) return 0
  return currentOrder.value.items.reduce((sum, item) => sum + (scannedByItemId.value[item.id] || 0), 0)
})

const totalExpectedQty = computed(() => currentOrder.value?.totalQty || 0)

const totalPrintedCount = computed(() =>
  Object.values(printedByItemId.value).reduce((sum, n) => sum + (n || 0), 0),
)

const allItemsScanned = computed(() => {
  if (!currentOrder.value || !currentOrder.value.items.length) return false
  return currentOrder.value.items.every(item => (scannedByItemId.value[item.id] || 0) === item.qty)
})

const sortedItems = computed(() => {
  if (!currentOrder.value) return []
  // Keep unfinished SKUs at the top so the operator always sees what remains
  return [...currentOrder.value.items].sort((a, b) => {
    const aDone = (scannedByItemId.value[a.id] || 0) >= a.qty ? 1 : 0
    const bDone = (scannedByItemId.value[b.id] || 0) >= b.qty ? 1 : 0
    if (aDone !== bDone) return aDone - bDone
    return a.id - b.id
  })
})

function nowTimeText() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

function progressStorageKey(orderId: number) {
  const uid = app.authenticatedUser?.id || 0
  return `erp:outbound-review-scan:v1:${uid}:${orderId}`
}

function persistProgress() {
  if (!currentOrder.value) return
  try {
    const payload: SavedOrderProgress = {
      scannedByItemId: scannedByItemId.value,
      lastCodeByItemId: lastCodeByItemId.value,
      printedByItemId: printedByItemId.value,
      lastPrinted: lastPrinted.value,
    }
    localStorage.setItem(progressStorageKey(currentOrder.value.id), JSON.stringify(payload))
  } catch {
    // Ignore storage quota errors
  }
}

function restoreProgress(order: ReviewStationOrder, remote?: SavedOrderProgress) {
  scannedByItemId.value = {}
  lastCodeByItemId.value = {}
  printedByItemId.value = {}
  lastPrinted.value = null
  try {
    const raw = localStorage.getItem(progressStorageKey(order.id))
    const saved = (remote || (raw ? JSON.parse(raw) : null)) as SavedOrderProgress | null
    if (!saved) return
    const validIds = new Set(order.items.map(item => item.id))
    for (const item of order.items) {
      const qty = Math.min(item.qty, Math.max(0, Math.floor(Number(saved.scannedByItemId?.[item.id]) || 0)))
      if (qty > 0) scannedByItemId.value[item.id] = qty
      if (saved.lastCodeByItemId?.[item.id]) lastCodeByItemId.value[item.id] = saved.lastCodeByItemId[item.id]
      const printed = Math.max(0, Math.floor(Number(saved.printedByItemId?.[item.id]) || 0))
      if (printed > 0) printedByItemId.value[item.id] = printed
    }
    if (saved.lastPrinted && validIds.has(saved.lastPrinted.itemId)) {
      lastPrinted.value = saved.lastPrinted
    }
  } catch {
    // Ignore corrupted storage
  }
}

function clearSavedProgress(orderId: number) {
  try {
    localStorage.removeItem(progressStorageKey(orderId))
  } catch {
    // Ignore
  }
}

function releaseLabelCache() {
  for (const url of labelBlobCache.values()) {
    URL.revokeObjectURL(url)
  }
  labelBlobCache.clear()
  preloadTotal.value = 0
  preloadLoaded.value = 0
  preloadFailed.value = 0
}

function labelCacheKey(orderId: number, sku: string, unitIndex: number) {
  return `${orderId}:${sku}:${unitIndex}`
}

async function fetchUnitLabelBlobUrl(orderId: number, sku: string, unitIndex: number): Promise<string> {
  const key = labelCacheKey(orderId, sku, unitIndex)
  const cached = labelBlobCache.get(key)
  if (cached) return cached
  const file = await outboundApi.downloadSkuLabelUnit(orderId, sku, unitIndex)
  const blob = file.blob instanceof Blob ? file.blob : new Blob([file.blob], { type: 'application/pdf' })
  const url = URL.createObjectURL(blob)
  labelBlobCache.set(key, url)
  return url
}

async function preloadOrderLabels(order: ReviewStationOrder) {
  releaseLabelCache()
  const tasks: Array<{ sku: string; unitIndex: number }> = []
  for (const item of order.items) {
    if (!item.needsRelabel) continue
    for (const unitIndex of item.unitIndices) {
      tasks.push({ sku: item.sku, unitIndex })
    }
  }
  preloadTotal.value = tasks.length
  if (!tasks.length) return

  const orderId = order.id
  const concurrency = 4
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++]
      if (currentOrder.value?.id !== orderId) return
      try {
        await fetchUnitLabelBlobUrl(orderId, task.sku, task.unitIndex)
        if (currentOrder.value?.id === orderId) preloadLoaded.value += 1
      } catch {
        if (currentOrder.value?.id === orderId) preloadFailed.value += 1
      }
    }
  })
  await Promise.all(workers)
}

function focusScanInput() {
  nextTick(() => {
    scanInputRef.value?.focus()
  })
}

function setBanner(tone: ScanBanner['tone'], title: string, detail: string, sound?: ReviewScanTone, scannedCode?: string) {
  const time = nowTimeText()
  banner.value = { tone, title, detail, timestamp: time }
  if (sound) playReviewScanSound(sound, soundEnabled.value)
  if (scannedCode) {
    scanLogs.value.unshift({ time, code: scannedCode, tone, message: title })
    if (scanLogs.value.length > 30) scanLogs.value.length = 30
  }
}

async function loadWarehouses() {
  try {
    const res = await warehouseApi.list({ type: 'overseas' })
    const items = Array.isArray(res) ? res : (res?.items || [])
    warehouses.value = items.map((w: any) => ({ code: w.code, name: w.name || w.code }))
  } catch {
    warehouses.value = []
  }
}

async function loadQueue() {
  queueLoading.value = true
  try {
    const res = await outboundApi.reviewQueue({
      warehouseCode: warehouseFilter.value,
      keyword: queueKeyword.value.trim() || undefined,
      includeReviewed: includeReviewed.value ? 'true' : undefined,
    })
    queue.value = res?.items || []
  } catch (error) {
    ElMessage.error(userFacingError(error))
  } finally {
    queueLoading.value = false
  }
}

function onPackFromStation() {
  packVisible.value = false
  packOrder.value = null
  releaseLabelCache()
  currentOrder.value = null
  scannedByItemId.value = {}
  lastCodeByItemId.value = {}
  printedByItemId.value = {}
  lastPrinted.value = null
  setBanner('idle', '请扫描出库单号或从左侧点击待复核出库单', '装箱完成，等待下一单')
  void loadQueue()
  focusScanInput()
}

async function openOrderById(id: number) {
  stationLoading.value = true
  try {
    const order = (await outboundApi.reviewStation(id)) as ReviewStationOrder
    applyLoadedOrder(order)
  } catch (error) {
    setBanner('error', '打开出库单失败', userFacingError(error), 'wrong_sku')
  } finally {
    stationLoading.value = false
    focusScanInput()
  }
}

async function openOrderByCode(code: string) {
  stationLoading.value = true
  try {
    const order = (await outboundApi.scanLookup(code)) as ReviewStationOrder
    applyLoadedOrder(order)
  } catch (error) {
    setBanner('error', `未找到可复核出库单：${code}`, userFacingError(error), 'wrong_sku', code)
  } finally {
    stationLoading.value = false
    focusScanInput()
  }
}

function applyLoadedOrder(order: ReviewStationOrder) {
  currentOrder.value = order
  activeClientRequestId.value = `review-${order.id}-${crypto.randomUUID()}`
  scanLogs.value = []
  restoreProgress(order)
  void outboundApi.reviewProgress(order.id).then((saved: any) => {
    const progress = saved?.progress
    if (!progress || currentOrder.value?.id !== order.id) return
    restoreProgress(order, progress)
  }).catch(() => undefined)
  const relabelSkus = order.items.filter(i => i.needsRelabel)
  const missingLabels = relabelSkus.filter(i => i.labelCount < i.qty)
  if (missingLabels.length) {
    setBanner(
      'warn',
      `已加载 ${order.outboundNo}（注意：部分需换标 SKU 缺少客户标签）`,
      `缺标商品：${missingLabels.map(i => `${i.sku}(${i.labelCount}/${i.qty})`).join('、')}`,
      'missing_label',
    )
  } else if (relabelSkus.length) {
    setBanner(
      'info',
      `已进入出库单 ${order.outboundNo}（需换标 ${relabelSkus.length} 个 SKU）`,
      '请逐件扫描商品唯一原码：核验通过后自动静默打印客户标签',
      'no_relabel_ok',
    )
  } else {
    setBanner(
      'info',
      `已进入出库单 ${order.outboundNo}（本单全部免换标）`,
      '请逐件扫描商品条码完成核验，无需打印标签',
      'no_relabel_ok',
    )
  }
  void preloadOrderLabels(order)
}

async function printUnitLabel(orderId: number, item: ReviewStationItem, unitIndex: number, isReprint = false) {
  if (!autoPrintEnabled.value && !isReprint) {
    if (item.needsRelabel && !canDisableAutoPrint.value) {
      autoPrintEnabled.value = true
    } else if (!isReprint) {
      return
    }
  }
  const jobId = `${orderId}:${item.id}:${unitIndex}:${isReprint ? 'reprint' : 'print'}:${isReprint ? Date.now() : 'once'}`
  printQueue.enqueue({ id: jobId, orderId, itemId: item.id, sku: item.sku, unitIndex, reprint: isReprint })
  try {
    await printQueue.run(async (job) => {
      const url = await fetchUnitLabelBlobUrl(job.orderId, job.sku, job.unitIndex)
      await printPdfBlobUrl(url)
    })
    if (!isReprint) {
      printedByItemId.value = {
        ...printedByItemId.value,
        [item.id]: Math.max(printedByItemId.value[item.id] || 0, (scannedByItemId.value[item.id] || 0)),
      }
    }
    lastPrinted.value = { itemId: item.id, sku: item.sku, unitIndex }
    printFailed.value = printQueue.hasBlockingFailure()
    persistProgress()
    void outboundApi.saveReviewProgress(orderId, {
      scannedByItemId: scannedByItemId.value,
      printedByItemId: printedByItemId.value,
      lastPrinted: lastPrinted.value,
      printJobs: printQueue.snapshot(),
    }).catch(() => undefined)
  } catch (error) {
    printFailed.value = true
    setBanner(
      'warn',
      `标签打印失败：${item.sku} 第 ${unitIndex} 张`,
      `${userFacingError(error)}，可按 F9 或点击行尾「补打」重试。打印提交成功不等于实物已出纸`,
      'missing_label',
    )
  }
}

async function handleScanSubmit() {
  const raw = scanInput.value.trim()
  scanInput.value = ''
  if (!raw) {
    focusScanInput()
    return
  }

  // If no order is currently loaded, treat the scan as an outbound order lookup
  if (!currentOrder.value) {
    await openOrderByCode(raw)
    return
  }

  const order = currentOrder.value
  const normalized = normalizeReviewCode(raw)

  // Allow scanning another outbound order number directly to switch when current order is untouched or finished
  if (normalized === normalizeReviewCode(order.outboundNo)) {
    setBanner('info', `当前已在出库单 ${order.outboundNo}`, '请继续扫描该出库单内的商品条码', 'no_relabel_ok', raw)
    focusScanInput()
    return
  }

  const match = matchReviewScan(order.items, raw)
  if (match.kind === 'not_in_order') {
    setBanner(
      'error',
      `该 SKU 不属于当前出库单！(${raw})`,
      `当前单号 ${order.outboundNo} 内无此条码，请核对实物后放回，切勿混装！`,
      'wrong_sku',
      raw,
    )
    focusScanInput()
    return
  }

  if (match.kind === 'ambiguous') {
    setBanner(
      'error',
      `条码冲突：${raw} 同时匹配多个 SKU`,
      `匹配到 ${match.items.map(i => i.sku).join('、')}，请扫描商品的唯一内部 SKU 条码`,
      'wrong_sku',
      raw,
    )
    focusScanInput()
    return
  }

  if (match.kind === 'new_label_rescan') {
    setBanner(
      'warn',
      `请勿重复扫描 990 客户新标签（${match.item.sku}）`,
      '该商品属于需换标商品，请扫描贴标前的商品唯一原码，防止重复计数',
      'overscan',
      raw,
    )
    focusScanInput()
    return
  }

  const item = match.item
  const currentQty = scannedByItemId.value[item.id] || 0
  const applied = applyReviewScan(item, currentQty)

  if (applied.outcome === 'overscan') {
    setBanner(
      'warn',
      `超扫拦截：${item.sku} 已扫齐 ${item.qty}/${item.qty} 件！`,
      '请勿多放、勿重复打印标签',
      'overscan',
      raw,
    )
    focusScanInput()
    return
  }

  if (applied.outcome === 'missing_label') {
    setBanner(
      'error',
      `缺少客户标签：${item.sku} 第 ${applied.unitIndex} 张标签不存在`,
      `该 SKU 要求换标但仅上传了 ${item.labelCount} 张标签，已阻止计数与打印，请先核对订单附件`,
      'missing_label',
      raw,
    )
    focusScanInput()
    return
  }

  scannedByItemId.value = {
    ...scannedByItemId.value,
    [item.id]: applied.nextQty,
  }
  lastCodeByItemId.value = {
    ...lastCodeByItemId.value,
    [item.id]: raw,
  }
  persistProgress()

  const justCompletedOrder = order.items.every(
    line => (scannedByItemId.value[line.id] || 0) === line.qty,
  )

  if (applied.outcome === 'relabel_ok') {
    setBanner(
      'success',
      justCompletedOrder
        ? `整单已 100% 扫齐！正在打印最后一张标签：${item.sku}（${applied.nextQty}/${item.qty}）`
        : `核验通过 · 正在打印客户标签：${item.sku}（第 ${applied.nextQty}/${item.qty} 张）`,
      autoPrintEnabled.value
        ? `条码 ${raw} → 自动打印 unit #${applied.unitIndex}，贴标后即可放入出库篮`
        : `条码 ${raw} 已核验（自动打印已关闭，可手工点补打）`,
      justCompletedOrder ? 'order_complete' : 'relabel_ok',
      raw,
    )
    await printUnitLabel(order.id, item, applied.unitIndex, false)
  } else {
    setBanner(
      'success',
      justCompletedOrder
        ? `整单已 100% 扫齐！${item.sku} 免换标核验通过（${applied.nextQty}/${item.qty}）`
        : `免换标 · 核验通过：${item.sku}（${applied.nextQty}/${item.qty}）`,
      `条码 ${raw} 无需换贴标签，不打印标签`,
      justCompletedOrder ? 'order_complete' : 'no_relabel_ok',
      raw,
    )
  }

  if (justCompletedOrder) {
    await maybeAutoSaveReview()
  }

  focusScanInput()
}

async function maybeAutoSaveReview() {
  if (!allItemsScanned.value || printFailed.value || printQueue.hasBlockingFailure() || saving.value) return
  await saveReviewRelabelResult()
}

async function reprintLastLabel() {
  if (!currentOrder.value || !lastPrinted.value) {
    ElMessage.warning('暂无可补打的上一张标签')
    return
  }
  const item = currentOrder.value.items.find(i => i.id === lastPrinted.value!.itemId)
  if (!item) return
  setBanner(
    'info',
    `正在补打上一张标签：${item.sku} 第 ${lastPrinted.value.unitIndex} 张`,
    '补打仅重新出纸，不会增加复核计数',
    'no_relabel_ok',
  )
  await printUnitLabel(currentOrder.value.id, item, lastPrinted.value.unitIndex, true)
  focusScanInput()
}

async function reprintItemLabel(item: ReviewStationItem) {
  if (!currentOrder.value || !item.needsRelabel || !item.unitIndices.length) return
  const scanned = scannedByItemId.value[item.id] || 0
  const idx = Math.max(0, Math.min(scanned - 1, item.unitIndices.length - 1))
  const unitIndex = item.unitIndices[idx] ?? item.unitIndices[0]
  setBanner(
    'info',
    `正在补打：${item.sku} 第 ${unitIndex} 张标签`,
    '补打仅重新出纸，不会增加复核计数',
    'no_relabel_ok',
  )
  await printUnitLabel(currentOrder.value.id, item, unitIndex, true)
  focusScanInput()
}

function undoOneItem(item: ReviewStationItem) {
  const cur = scannedByItemId.value[item.id] || 0
  if (cur <= 0) return
  scannedByItemId.value = {
    ...scannedByItemId.value,
    [item.id]: cur - 1,
  }
  persistProgress()
  setBanner('info', `已撤销 1 件：${item.sku}（当前 ${cur - 1}/${item.qty}）`, '如需重新打印该件标签，请再次扫码', 'no_relabel_ok')
  focusScanInput()
}

function resetCurrentOrder() {
  if (!currentOrder.value) return
  clearSavedProgress(currentOrder.value.id)
  releaseLabelCache()
  currentOrder.value = null
  scannedByItemId.value = {}
  lastCodeByItemId.value = {}
  printedByItemId.value = {}
  lastPrinted.value = null
  scanLogs.value = []
  setBanner('idle', '请扫描出库单号或从左侧点击待复核出库单', '已返回待扫状态')
  focusScanInput()
}

async function saveReviewRelabelResult() {
  if (!currentOrder.value || !allItemsScanned.value || saving.value) return
  const order = currentOrder.value
  saving.value = true
  try {
    await outboundApi.completeReviewRelabel(order.id, {
      clientRequestId: activeClientRequestId.value,
      printedCount: totalPrintedCount.value,
      items: order.items.map(item => ({
        id: item.id,
        scannedQty: scannedByItemId.value[item.id] || 0,
        scannedCode: lastCodeByItemId.value[item.id] || item.sku,
        printedLabels: printedByItemId.value[item.id] || 0,
      })),
    })
    clearSavedProgress(order.id)
    const completedNo = order.outboundNo
    const completedId = order.id
    setBanner(
      'success',
      `出库单 ${completedNo} 验货已自动保存`,
      app.hasPerm('outbound.pack') ? '正在进入装箱称重' : '已交接至待装箱队列',
      'order_complete',
    )
    ElMessage.success(`${completedNo} 验货已保存`)
    await loadQueue()
    if (app.hasPerm('outbound.pack')) {
      packOrder.value = { id: completedId, outboundNo: completedNo }
      packVisible.value = true
    } else {
      releaseLabelCache()
      currentOrder.value = null
      scannedByItemId.value = {}
      lastCodeByItemId.value = {}
      printedByItemId.value = {}
      lastPrinted.value = null
    }
  } catch (error) {
    setBanner('error', '保存复核换标结果失败', userFacingError(error), 'wrong_sku')
  } finally {
    saving.value = false
    focusScanInput()
  }
}

function handleGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'F9') {
    e.preventDefault()
    void reprintLastLabel()
    return
  }
  const target = e.target as HTMLElement | null
  const isTypingElsewhere =
    target &&
    target !== scanInputRef.value &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  if (isTypingElsewhere) return
  if (target === scanInputRef.value) return

  const now = Date.now()
  if (now - globalScanLastKeyAt > 120) {
    globalScanBuffer = ''
  }
  globalScanLastKeyAt = now

  if (e.key === 'Enter' && globalScanBuffer.length >= 3) {
    e.preventDefault()
    scanInput.value = globalScanBuffer
    globalScanBuffer = ''
    void handleScanSubmit()
    return
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    globalScanBuffer += e.key
  }
}

watch([warehouseFilter, includeReviewed], () => {
  void loadQueue()
})

onMounted(async () => {
  window.addEventListener('keydown', handleGlobalKeydown)
  await Promise.all([loadWarehouses(), loadQueue()])
  const qId = Number(route.query.id)
  const qNo = String(route.query.outboundNo || '').trim()
  if (Number.isFinite(qId) && qId > 0) {
    await openOrderById(qId)
  } else if (qNo) {
    await openOrderByCode(qNo)
  }
  focusScanInput()
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleGlobalKeydown)
  releaseLabelCache()
})
</script>

<template>
  <div class="review-scan-page">
    <div class="top-bar">
      <div class="top-title">
        <h2>出库复核换标扫描台</h2>
        <span class="top-sub">扫出库单号 → 逐件扫唯一原码 → 自动核验并打印客户标签 → 自动保存并进入装箱称重</span>
      </div>
      <div class="top-controls">
        <el-switch v-if="canDisableAutoPrint" v-model="autoPrintEnabled" active-text="自动打印标签" inactive-text="仅核验不打印" />
        <el-switch v-model="soundEnabled" active-text="音效开" inactive-text="静音" />
        <el-button size="small" :disabled="!lastPrinted" @click="reprintLastLabel">补打上一张 (F9)</el-button>
        <el-button size="small" plain @click="showPrinterHelp = !showPrinterHelp">静默打印配置</el-button>
        <el-button size="small" plain @click="router.push('/outbound')">去出库单管理打包</el-button>
      </div>
    </div>

    <el-alert
      v-if="showPrinterHelp"
      type="info"
      show-icon
      closable
      class="printer-help"
      title="南非工作台电脑静默出标配置（只需设置一次，彻底去掉打印确认弹窗）"
      @close="showPrinterHelp = false"
    >
      <div class="printer-help-body">
        1. 将热敏标签打印机设为 Windows <strong>默认打印机</strong>，并在打印机首选项里锁定标签纸尺寸；<br />
        2. 右键桌面 Chrome 快捷方式 → 属性 → 目标末尾追加空格和 <code>--kiosk-printing</code>；<br />
        3. 关闭所有 Chrome 窗口后用该快捷方式重新打开本页面，扫一件需换标 SKU 即可 0 弹窗自动吐出 1 张客户标签。
      </div>
    </el-alert>

    <!-- 高对比度扫码框 + 即时状态横幅 -->
    <div class="scan-hero">
      <form class="scan-form" @submit.prevent="handleScanSubmit">
        <input
          ref="scanInputRef"
          v-model="scanInput"
          type="text"
          autocomplete="off"
          spellcheck="false"
          class="scan-input"
          :placeholder="currentOrder
            ? `【已锁定 ${currentOrder.outboundNo}】请扫描商品唯一原码（扫码枪自动回车）...`
            : '请用扫码枪扫描出库单号 / 预约号，或在左侧点击待复核出库单...'"
        />
        <el-button type="primary" size="large" native-type="submit" :loading="stationLoading">
          {{ currentOrder ? '核验扫描' : '载入出库单' }}
        </el-button>
        <el-button v-if="currentOrder" size="large" @click="resetCurrentOrder">切换出库单</el-button>
      </form>

      <div class="feedback-banner" :class="`tone-${banner.tone}`" role="status" aria-live="assertive">
        <div class="feedback-main">
          <strong class="feedback-title">{{ banner.title }}</strong>
          <span v-if="banner.timestamp" class="feedback-time">{{ banner.timestamp }}</span>
        </div>
        <div class="feedback-detail">{{ banner.detail }}</div>
      </div>
    </div>

    <div class="workspace-grid">
      <!-- 左侧：待复核出库单队列 -->
      <aside class="queue-panel">
        <div class="queue-header">
          <strong>待复核队列 ({{ queue.length }})</strong>
          <el-button size="small" link type="primary" :loading="queueLoading" @click="loadQueue">刷新</el-button>
        </div>
        <div class="queue-filters">
          <el-select v-model="warehouseFilter" size="small" style="width: 100%">
            <el-option label="全部海外仓" value="all" />
            <el-option v-for="w in warehouses" :key="w.code" :label="`${w.name} (${w.code})`" :value="w.code" />
          </el-select>
          <el-input
            v-model="queueKeyword"
            size="small"
            clearable
            placeholder="搜单号 / SKU / 预约号"
            @keyup.enter="loadQueue"
            @clear="loadQueue"
          />
          <el-checkbox v-model="includeReviewed" size="small">包含已复核待打包单</el-checkbox>
        </div>

        <div v-loading="queueLoading" class="queue-list">
          <div v-if="!queue.length" class="queue-empty">暂无待复核出库单</div>
          <div
            v-for="row in queue"
            :key="row.id"
            class="queue-card"
            :class="{
              active: currentOrder?.id === row.id,
              reviewed: Boolean(row.reviewedAt),
            }"
            @click="openOrderById(row.id)"
          >
            <div class="queue-card-top">
              <span class="queue-no">{{ row.outboundNo }}</span>
              <el-tag
                size="small"
                :type="row.reviewedAt ? 'success' : row.relabelSkuCount > 0 ? 'warning' : 'info'"
              >
                {{ row.reviewedAt ? '已复核·待打包' : row.relabelSkuCount > 0 ? `需换标 ${row.relabelQty}张` : '免换标' }}
              </el-tag>
            </div>
            <div class="queue-card-meta">
              <span>{{ row.customerName }}</span>
              <span>{{ row.warehouseCode }}</span>
            </div>
            <div class="queue-card-sub">
              <span>{{ row.skuSummary }}</span>
              <strong>共 {{ row.totalQty }} 件</strong>
            </div>
          </div>
        </div>
      </aside>

      <!-- 右侧：当前出库单逐件复核与贴标明细 -->
      <section v-loading="stationLoading" class="station-panel">
        <template v-if="currentOrder">
          <div class="order-summary-bar">
            <div class="order-summary-left">
              <span class="order-no-badge">{{ currentOrder.outboundNo }}</span>
              <el-tag :type="currentOrder.needsRelabel ? 'warning' : 'success'" effect="dark">
                {{ currentOrder.needsRelabel ? '含换标商品' : '全单免换标' }}
              </el-tag>
              <el-tag v-if="currentOrder.reviewedAt" type="success">
                已复核换标（{{ currentOrder.reviewedAt }}）· 待打包称重
              </el-tag>
              <span class="meta-chip">客户：{{ currentOrder.customerName }}</span>
              <span class="meta-chip">仓库：{{ currentOrder.warehouseCode }}</span>
              <span v-if="currentOrder.fbaWarehouse" class="meta-chip">目的仓：{{ currentOrder.fbaWarehouse }}</span>
            </div>
            <div class="order-summary-right">
              <span v-if="preloadTotal > 0" class="preload-chip" :class="{ warn: preloadFailed > 0 }">
                标签缓存：{{ preloadLoaded }}/{{ preloadTotal }} 张
                <template v-if="preloadFailed > 0">（失败 {{ preloadFailed }}）</template>
              </span>
              <span class="progress-big">
                总进度：<strong>{{ totalScannedQty }}</strong> / {{ totalExpectedQty }} 件
              </span>
            </div>
          </div>

          <div class="items-list">
            <div
              v-for="item in sortedItems"
              :key="item.id"
              class="sku-row"
              :class="{
                done: (scannedByItemId[item.id] || 0) >= item.qty,
                relabel: item.needsRelabel,
                'missing-label': item.needsRelabel && item.labelCount < item.qty,
              }"
            >
              <div class="sku-thumb">
                <img v-if="item.imageUrl" :src="item.imageUrl" :alt="item.sku" />
                <span v-else class="sku-thumb-placeholder">SKU</span>
              </div>

              <div class="sku-info">
                <div class="sku-codes">
                  <strong class="sku-main">{{ item.sku }}</strong>
                  <span v-if="item.customerSku && item.customerSku !== item.sku" class="code-pill">客户码: {{ item.customerSku }}</span>
                  <span v-if="item.barcode" class="code-pill">条码: {{ item.barcode }}</span>
                </div>
                <div class="sku-name">{{ item.productName }} <span v-if="item.spec" class="sku-spec">· {{ item.spec }}</span></div>
                <div class="sku-relabel-row">
                  <span v-if="item.needsRelabel" class="relabel-badge need">
                    需换贴客户标签 · 可打 {{ item.labelCount }}/{{ item.qty }} 张
                    <template v-if="printedByItemId[item.id]">（本轮已打 {{ printedByItemId[item.id] }} 张）</template>
                  </span>
                  <span v-else class="relabel-badge none">
                    免换标（仅扫码核验，不打印标签）
                  </span>
                </div>
              </div>

              <div class="sku-progress-box">
                <div class="sku-qty-text">
                  <span class="qty-now">{{ scannedByItemId[item.id] || 0 }}</span>
                  <span class="qty-sep">/</span>
                  <span class="qty-total">{{ item.qty }}</span>
                </div>
                <el-progress
                  :percentage="Math.min(100, Math.round(((scannedByItemId[item.id] || 0) / Math.max(1, item.qty)) * 100))"
                  :status="(scannedByItemId[item.id] || 0) >= item.qty ? 'success' : undefined"
                  :stroke-width="10"
                  :show-text="false"
                />
              </div>

              <div class="sku-actions">
                <el-button
                  v-if="item.needsRelabel && item.unitIndices.length"
                  size="small"
                  type="warning"
                  plain
                  @click="reprintItemLabel(item)"
                >
                  补打标签
                </el-button>
                <el-button
                  size="small"
                  plain
                  :disabled="!(scannedByItemId[item.id] > 0)"
                  @click="undoOneItem(item)"
                >
                  撤销 -1
                </el-button>
              </div>
            </div>
          </div>

          <div class="station-footer">
            <div class="footer-stats">
              <span>已核验 <strong>{{ totalScannedQty }}/{{ totalExpectedQty }}</strong> 件</span>
              <span>本轮已打标 <strong>{{ totalPrintedCount }}</strong> 张</span>
              <span class="footer-note">保存后仅记录「复核+换标」结果，称重装箱请在「出库单管理」后续操作</span>
            </div>
            <el-button
              type="success"
              size="large"
              :loading="saving"
              :disabled="!canSaveReview || !allItemsScanned"
              @click="saveReviewRelabelResult"
            >
              {{ allItemsScanned ? '重试保存验货结果' : `还差 ${totalExpectedQty - totalScannedQty} 件未扫齐` }}
            </el-button>
          </div>

          <div v-if="scanLogs.length" class="scan-log-strip">
            <div class="scan-log-title">本单最近扫码记录</div>
            <div class="scan-log-items">
              <span v-for="(log, idx) in scanLogs.slice(0, 8)" :key="idx" class="scan-log-chip" :class="`tone-${log.tone}`">
                {{ log.time }} · {{ log.code }} · {{ log.message }}
              </span>
            </div>
          </div>
        </template>

        <div v-else class="station-empty">
          <div class="station-empty-title">准备就绪 · 等待扫描出库单号</div>
          <p>1. 用扫码枪直接扫描拣货单上的 <strong>出库单号</strong>，或从左侧待复核队列点击单据进入；</p>
          <p>2. 逐件扫描商品唯一原码：<strong>需换标</strong>自动核验并静默打印客户标签，<strong>免换标</strong>仅核验不打印；</p>
          <p>3. 扫到不属于本单的 SKU 时会立即响起<strong>警报音效 + 红屏提示</strong>；</p>
          <p>4. 整单扫齐且必要标签处理完成后自动保存，并进入装箱称重。</p>
        </div>
      </section>
    </div>
    <OutboundPackDialog
      v-model="packVisible"
      :order="packOrder"
      :can-pack="app.hasPerm('outbound.pack')"
      @success="onPackFromStation"
    />
  </div>
</template>

<style scoped>
.review-scan-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.top-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 12px 16px;
}
.top-title h2 {
  margin: 0;
  font-size: 18px;
}
.top-sub {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.top-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.printer-help-body {
  line-height: 1.7;
  font-size: 13px;
}
.scan-hero {
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.scan-form {
  display: flex;
  gap: 10px;
  align-items: center;
}
.scan-input {
  flex: 1;
  height: 46px;
  padding: 0 16px;
  font-size: 18px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  border: 2px solid var(--el-color-primary);
  border-radius: 8px;
  outline: none;
  background: var(--el-bg-color);
  color: var(--el-text-color-primary);
}
.scan-input:focus {
  box-shadow: 0 0 0 3px rgba(64, 158, 255, 0.22);
}
.feedback-banner {
  border-radius: 8px;
  padding: 12px 16px;
  border: 2px solid transparent;
  transition: background-color 0.15s ease;
}
.feedback-banner.tone-idle {
  background: var(--el-fill-color-light);
  border-color: var(--el-border-color);
}
.feedback-banner.tone-info {
  background: #ecf5ff;
  border-color: #9fceff;
  color: #164e87;
}
.feedback-banner.tone-success {
  background: #ecfdf5;
  border-color: #34d399;
  color: #065f46;
}
.feedback-banner.tone-warn {
  background: #fffbeb;
  border-color: #f59e0b;
  color: #92400e;
}
.feedback-banner.tone-error {
  background: #fef2f2;
  border-color: #ef4444;
  color: #991b1b;
}
.feedback-main {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.feedback-title {
  font-size: 18px;
}
.feedback-time {
  font-size: 12px;
  opacity: 0.75;
}
.feedback-detail {
  margin-top: 4px;
  font-size: 13px;
}
.workspace-grid {
  display: grid;
  grid-template-columns: 300px 1fr;
  gap: 12px;
  align-items: start;
}
@media (max-width: 1024px) {
  .workspace-grid {
    grid-template-columns: 1fr;
  }
}
.queue-panel,
.station-panel {
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 14px;
}
.queue-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}
.queue-filters {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}
.queue-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 620px;
  overflow-y: auto;
}
.queue-empty {
  text-align: center;
  padding: 30px 10px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.queue-card {
  border: 1px solid var(--el-border-color-light);
  border-radius: 8px;
  padding: 10px;
  cursor: pointer;
  transition: all 0.15s ease;
}
.queue-card:hover {
  border-color: var(--el-color-primary);
}
.queue-card.active {
  border: 2px solid var(--el-color-primary);
  background: #eff6ff;
}
.queue-card.reviewed {
  opacity: 0.82;
}
.queue-card-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}
.queue-no {
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
}
.queue-card-meta,
.queue-card-sub {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  margin-top: 4px;
}
.order-summary-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.order-summary-left,
.order-summary-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.order-no-badge {
  font-size: 18px;
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.meta-chip {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  padding: 2px 8px;
  border-radius: 4px;
}
.preload-chip {
  font-size: 12px;
  padding: 3px 8px;
  border-radius: 4px;
  background: #ecfdf5;
  color: #065f46;
}
.preload-chip.warn {
  background: #fef2f2;
  color: #991b1b;
}
.progress-big {
  font-size: 15px;
}
.items-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 12px;
}
.sku-row {
  display: grid;
  grid-template-columns: 56px 1fr 150px auto;
  gap: 12px;
  align-items: center;
  padding: 12px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 8px;
}
.sku-row.relabel {
  border-left: 4px solid #f59e0b;
}
.sku-row.done {
  background: #f0fdf4;
  border-color: #86efac;
  border-left: 4px solid #16a34a;
}
.sku-row.missing-label {
  background: #fef2f2;
  border-color: #fca5a5;
  border-left: 4px solid #dc2626;
}
.sku-thumb {
  width: 56px;
  height: 56px;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--el-border-color-lighter);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--el-fill-color-light);
}
.sku-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.sku-thumb-placeholder {
  font-size: 11px;
  color: var(--el-text-color-secondary);
}
.sku-codes {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.sku-main {
  font-size: 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.code-pill {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--el-fill-color);
  color: var(--el-text-color-secondary);
}
.sku-name {
  margin-top: 3px;
  font-size: 13px;
  color: var(--el-text-color-regular);
}
.sku-spec {
  color: var(--el-text-color-secondary);
}
.sku-relabel-row {
  margin-top: 6px;
}
.relabel-badge {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 4px;
}
.relabel-badge.need {
  background: #fef3c7;
  color: #92400e;
}
.relabel-badge.none {
  background: #ecfdf5;
  color: #065f46;
}
.sku-progress-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sku-qty-text {
  text-align: center;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.qty-now {
  font-size: 24px;
  font-weight: 800;
}
.qty-sep {
  margin: 0 4px;
  color: var(--el-text-color-secondary);
}
.qty-total {
  font-size: 16px;
  color: var(--el-text-color-secondary);
}
.sku-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.station-footer {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--el-border-color-lighter);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.footer-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 13px;
}
.footer-note {
  color: var(--el-text-color-secondary);
}
.scan-log-strip {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed var(--el-border-color-lighter);
}
.scan-log-title {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  margin-bottom: 6px;
}
.scan-log-items {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.scan-log-chip {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
}
.scan-log-chip.tone-error {
  background: #fee2e2;
  color: #991b1b;
}
.scan-log-chip.tone-success {
  background: #dcfce7;
  color: #166534;
}
.scan-log-chip.tone-warn {
  background: #fef3c7;
  color: #92400e;
}
.station-empty {
  padding: 48px 24px;
  text-align: center;
  color: var(--el-text-color-secondary);
  line-height: 2;
}
.station-empty-title {
  font-size: 20px;
  font-weight: 700;
  color: var(--el-text-color-primary);
  margin-bottom: 12px;
}
</style>
