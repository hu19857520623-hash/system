<script setup lang="ts">
import { useInventoryChangeAttempt } from '@/utils/inventoryChangeAttempt'
import { ImportValidationError } from '@/utils/importFailureDetail'
import { showImportFailuresDialog } from '@/utils/importResultFeedback'
import { useInventoryAdjustAttempt } from '@/utils/inventoryAdjustAttempt'
import { getAccessToken } from '@/auth/tokenStore'
import { userFacingError } from '@erp/shared/user-facing-error'

import { displaySku, displaySkuText } from '@erp/shared/sku-display'
import { isCatalogPoolCustomerCode } from '@/constants/catalog.ts'
import { ref, computed, onMounted, onScopeDispose, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import type { TableInstance } from 'element-plus'
import { inventoryApi, warehouseApi, locationApi, productApi } from '@/api/client.js'
import { mapWarehouse } from '@/api/mappers.ts'
import { useAppStore } from '@/stores/app'
import ListPagination from '@/components/ListPagination.vue'
import {
  downloadInventoryAdjustTemplate,
  INVENTORY_ADJUST_IMPORT_FIELDS,
  requiredImportFields,
  parseInventoryAdjustCsvClient,
  type InventoryAdjustImportRow,
} from '@/constants/importTemplates.ts'
import { normalizeImportFileText } from '@/utils/csv'
import { recordToSkuLabelItem } from '@/features/labels/skuLabelPrint'
import { openSkuLabelPrint } from '@/features/labels/skuLabelPrintHost'
import { createReturnReadGate } from '@/utils/returnReadGate'

const app = useAppStore()
const router = useRouter()
const route = useRoute()
const canAdjust = computed(() => app.hasPerm('inventory_query.adjust'))

const JHB_WAREHOUSE_CODE = 'WMS-JHB-01'
const tableRef = ref<TableInstance>()
void tableRef
void tableRef
const loading = ref(false)
const rows = ref<any[]>([])
const listTotal = ref(0)
const page = ref(1)
const pageSize = ref(20)
const allWarehouses = ref<any[]>([])

const filters = ref({
  customerCode: '',
  skuCodes: '',
  warehouses: [] as string[],
  productCode: '',
  exactSku: false,
  barcode: '',
  qtyType: 'available',
  qtyMin: '',
  qtyMax: '',
  category: '',
  lowStockOnly: 'all',
})

const sourceFilter = ref<'all' | 'erp' | 'oms'>('all')
const sourceCounts = ref({ all: 0, erp: 0, oms: 0 })

const sourceTabs = computed(() => [
  { value: 'all' as const, label: '全部', count: sourceCounts.value.all },
  { value: 'erp' as const, label: '货盘', count: sourceCounts.value.erp },
  { value: 'oms' as const, label: 'OMS', count: sourceCounts.value.oms },
])

// dialogs
const locDialogVisible = ref(false)
const locDialogSku = ref('')
const locDialogWarehouse = ref('')
const locDialogCustomerCode = ref('')
const skuLocations = ref<any[]>([])
const movementVisible = ref(false)
const movementLoading = ref(false)
const movementSku = ref('')
const movementWarehouse = ref('')
const movementRows = ref<any[]>([])
const movementTotal = ref(0)
const movementPage = ref(1)
const movementPageSize = ref(20)
const movementError = ref('')
const movementTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const adjustDialogVisible = ref(false)
const adjustForm = ref({
  id: 0, sku: '', productName: '', warehouseCode: '', locationCode: '', qty: 0,
  newLocationCode: '', customerCode: '', remark: '',
})
const changeDialogVisible = ref(false)
const changeTab = ref<'single' | 'batch'>('single')
const changeForm = ref({
  customerCode: '',
  sku: '',
  productName: '',
  warehouseCode: JHB_WAREHOUSE_CODE,
  fromLocationCode: '',
  toLocationCode: '',
  qty: 0,
  remark: '',
})
const batchPreviewRows = ref<InventoryAdjustImportRow[]>([])
const batchSubmitting = ref(false)
const changeFileInputRef = ref<HTMLInputElement | null>(null)
const locationOptions = ref<any[]>([])
const locationOptionsLoading = ref(false)
const skuOptions = ref<any[]>([])
const skuSearchLoading = ref(false)

const qtyTypeOptions = [
  { value: 'available', label: '可用库存' },
  { value: 'total', label: '总库存' },
  { value: 'locked', label: '锁定' },
]

const lowStockOptions = [
  { value: 'all', label: '全部' },
  { value: 'yes', label: '是' },
  { value: 'no', label: '否' },
]

function isJhbWarehouse(wh: { code?: string; name?: string }) {
  const code = String(wh.code || '').toUpperCase()
  const name = String(wh.name || '').toUpperCase()
  return code === JHB_WAREHOUSE_CODE || code.includes('JHB') || name.includes('JHB')
}

function buildParams() {
  const p: Record<string, unknown> = { page: page.value, pageSize: pageSize.value }
  const customerKw = filters.value.customerCode.trim()
  if (customerKw) p.customerKeyword = customerKw
  if (filters.value.skuCodes.trim()) p.skuCodes = filters.value.skuCodes.trim()
  if (filters.value.productCode.trim()) {
    p.productCode = filters.value.productCode.trim()
    if (filters.value.exactSku) p.exactSku = '1'
  }
  if (filters.value.barcode.trim()) p.barcode = filters.value.barcode.trim()
  if (filters.value.category.trim()) p.category = filters.value.category.trim()
  if (filters.value.qtyType) p.qtyType = filters.value.qtyType
  if (filters.value.qtyMin !== '') p.qtyMin = filters.value.qtyMin
  if (filters.value.qtyMax !== '') p.qtyMax = filters.value.qtyMax
  if (filters.value.lowStockOnly === 'yes') p.lowStockOnly = 'yes'
  if (sourceFilter.value !== 'all') p.dataSource = sourceFilter.value
  p.includeSourceCounts = 'true'
  if (filters.value.warehouses.length) {
    p.warehouseCodes = filters.value.warehouses.join(',')
  } else {
    p.warehouseCode = JHB_WAREHOUSE_CODE
  }
  return p
}

async function load() {
  loading.value = true
  try {
    const res = await inventoryApi.query(buildParams())
    rows.value = res.items || []
    listTotal.value = res.total ?? 0
    if (res.sourceCounts) sourceCounts.value = res.sourceCounts
  } catch (e: any) {
    rows.value = []
    listTotal.value = 0
    ElMessage.error(userFacingError(displaySkuText(e?.message || '加载失败')))
  } finally {
    loading.value = false
  }
}

function search() {
  page.value = 1
  load()
}

function resetFilters() {
  filters.value = {
    customerCode: '',
    skuCodes: '',
    warehouses: allWarehouses.value.length ? [allWarehouses.value[0].code] : [JHB_WAREHOUSE_CODE],
    productCode: '',
    exactSku: false,
    barcode: '',
    qtyType: 'available',
    qtyMin: '',
    qtyMax: '',
    category: '',
    lowStockOnly: 'all',
  }
  sourceFilter.value = 'all'
  page.value = 1
  load()
}

function reprintLabel(row: any) {
  openSkuLabelPrint([recordToSkuLabelItem(row)])
}

function onSourceChange() {
  page.value = 1
  load()
}

function rowIndex(index: number) {
  return (page.value - 1) * pageSize.value + index + 1
}

function totalStockQty(row: { totalQty?: number; availableQty?: number; lockedQty?: number; pendingOutboundQty?: number }) {
  if (row.totalQty != null) return Number(row.totalQty) || 0
  return (Number(row.availableQty) || 0) + (Number(row.lockedQty ?? row.pendingOutboundQty) || 0)
}

function incomingQty(row: { inTransitQty?: number; pendingPutawayQty?: number }) {
  return (Number(row.inTransitQty) || 0) + (Number(row.pendingPutawayQty) || 0)
}

function escapeCsv(val: unknown) {
  const s = String(val ?? '')
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function exportRows(list = rows.value) {
  if (!list.length) {
    ElMessage.warning('没有可导出的数据')
    return
  }
  const headers = ['SKU', '商品名', '来源', '品类', '客户代码', '客户名称', '库位', '总库存', '可用库存', '锁定', '在途', '退件数']
  const lines = list.map((r) => [
    r.sku, r.productName, isCatalogPoolCustomerCode(r.customerCode) ? '货盘' : 'OMS', r.category, r.customerCode,
    r.customerName, r.locationSummary || r.locationCodes || '', totalStockQty(r), r.availableQty ?? 0, r.lockedQty ?? r.pendingOutboundQty ?? 0, incomingQty(r), r.returnQty ?? 0,
  ])
  const bom = '\uFEFF'
  const content = bom + [headers.join(','), ...lines.map((l) => l.map(escapeCsv).join(','))].join('\n')
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `库存查询_${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(url)
  ElMessage.success(`已导出 ${list.length} 条`)
}

async function showSkuLocations(row: any) {
  if (row.dataSource !== 'erp') {
    ElMessage.info('库位明细仅适用于 ERP 海外仓实收库存')
    return
  }
  locDialogSku.value = row.sku
  locDialogWarehouse.value = row.warehouseCode || JHB_WAREHOUSE_CODE
  locDialogCustomerCode.value = row.customerCode || filters.value.customerCode.trim()
  try {
    skuLocations.value = await inventoryApi.byLocation({
      sku: row.sku,
      warehouseCode: row.warehouseCode,
    })
  } catch {
    skuLocations.value = []
  }
  locDialogVisible.value = true
}

const boxInvVisible = ref(false)
const boxInvLoading = ref(false)
const boxInvKeyword = ref('')
const boxInvStatus = ref('all')
const boxInvRows = ref<any[]>([])
const boxInvTotal = ref(0)
const boxInvPage = ref(1)
const boxInvPageSize = ref(20)
const BOX_INV_STATUS_LABEL: Record<string, string> = {
  in_stock: '在库',
  partial_out: '部分出库',
  empty: '已清空',
  archived: '历史归档',
}

async function loadBoxInventory() {
  boxInvLoading.value = true
  try {
    const res = await inventoryApi.boxes({
      page: boxInvPage.value,
      pageSize: boxInvPageSize.value,
      keyword: boxInvKeyword.value.trim() || undefined,
      inventoryStatus: boxInvStatus.value !== 'all' ? boxInvStatus.value : undefined,
      includeEmpty: 'true',
    })
    boxInvRows.value = res.items || []
    boxInvTotal.value = res.total || 0
  } catch {
    boxInvRows.value = []
  } finally {
    boxInvLoading.value = false
  }
}

function openBoxInventory() {
  boxInvVisible.value = true
  boxInvPage.value = 1
  void loadBoxInventory()
}

function openStockMovements(sku: string, warehouseCode: string) {
  movementSku.value = sku
  movementWarehouse.value = warehouseCode
  movementVisible.value = true
  movementTotal.value = 0
  if (movementPage.value === 1) void loadStockMovements()
  else movementPage.value = 1
}

async function loadStockMovements() {
  const active = movementGate.begin(() => movementVisible.value)
  movementError.value = ''
  movementRows.value = []
  if (!active()) return
  movementLoading.value = true
  try {
    const result = await inventoryApi.stockMovements(movementSku.value, {
      warehouseCode: movementWarehouse.value, page: movementPage.value, pageSize: movementPageSize.value,
    })
    if (!active()) return
    movementRows.value = result.items || []
    movementTotal.value = result.total ?? 0
  } catch (error) {
    if (active()) movementError.value = userFacingError(error)
  } finally {
    if (active()) movementLoading.value = false
  }
}

async function loadLocationOptions(warehouseCode: string) {
  locationOptionsLoading.value = true
  try {
    const res = await locationApi.list({ warehouseCode, status: 'available' })
    locationOptions.value = Array.isArray(res) ? res : res.items || []
  } catch {
    locationOptions.value = []
  } finally {
    locationOptionsLoading.value = false
  }
}

const adjustmentScope = computed(() => app.authenticatedUser && getAccessToken() ? JSON.stringify([getAccessToken(), app.authenticatedUser.id, app.authenticatedUser.roleCode, [...app.currentPermSet].sort()]) : null)
const movementGate = createReturnReadGate(() => adjustmentScope.value)
watch([movementPage, movementPageSize], () => { if (movementVisible.value) void loadStockMovements() })
watch(adjustmentScope, () => { movementVisible.value = false; movementRows.value = []; movementGate.invalidate() })
watch(movementVisible, (visible) => { if (!visible) { movementGate.invalidate(); movementLoading.value = false } })
onScopeDispose(() => movementGate.invalidate())
const originalAdjustment = useInventoryAdjustAttempt({ actor: () => String(app.authenticatedUser?.id || ''), scope: () => adjustmentScope.value, allowed: () => canAdjust.value, storage: localStorage, request: payload => inventoryApi.adjustLocation(payload.id, payload) })
const { pending: pendingAdjustment, busy: adjusting, blocked: adjustmentBlocked, feedback: adjustmentFeedback, endChanged: endChangedAdjustment } = originalAdjustment
async function continueAdjustment() {
  const scope = adjustmentScope.value
  if (await originalAdjustment.resume() && scope === adjustmentScope.value) { adjustDialogVisible.value = false; await load() }
}
watch(adjustmentScope, () => { adjustDialogVisible.value = false })
const originalChange = useInventoryChangeAttempt({ actor: () => String(app.authenticatedUser?.id || ''), scope: () => adjustmentScope.value, allowed: () => canAdjust.value, storage: localStorage, closeRequest: attempt => inventoryApi.closeLocationChangeBatch({ ...attempt.payload, clientRequestId: attempt.clientRequestId }), request: async attempt => {
  const payload = { ...attempt.payload, clientRequestId: attempt.clientRequestId }
  if (attempt.kind === 'single') return inventoryApi.changeLocationStock(payload)
  const scope = adjustmentScope.value
  const result = await inventoryApi.batchChangeLocationStock(payload)
  if (result.fail > 0) {
    const summary = `成功导入 ${result.ok} 条，失败 ${result.fail} 条。已成功行重试不会重复执行。`
    if (scope === adjustmentScope.value && canAdjust.value) {
      const failures = (result.results || []).filter((row: any) => !row.ok).map((row: any) => {
        const lineNo = attempt.sourceLineNos?.[row.line - 2]
        return { lineNo: lineNo ?? 0, field: row.field || '整行', sku: row.sku, reason: lineNo ? row.error : `批次第 ${row.line - 1} 条：${row.error}` }
      })
      void showImportFailuresDialog(summary, failures, '库存变更失败明细', () => scope === adjustmentScope.value && canAdjust.value)
    }
    throw new Error(summary)
  }
  return result
} })
const { pending: pendingChange, busy: changing, blocked: changeBlocked, feedback: changeFeedback, endChanged: endChangedInventory } = originalChange
async function continueChange() {
  const scope = adjustmentScope.value
  const batchCount = pendingChange.value?.kind === 'batch' ? pendingChange.value.payload.rows.length : 0
  if (await originalChange.resume() && scope === adjustmentScope.value) {
    if (batchCount) ElMessage.success(`成功导入 ${batchCount} 条`)
    changeDialogVisible.value = false; batchPreviewRows.value = []; await load()
  }
}
async function closeOriginalBatch() {
  const original = pendingChange.value, scope = adjustmentScope.value
  if (!original || original.kind !== 'batch' || changing.value || !canAdjust.value) return
  try { await ElMessageBox.confirm('服务器将核对已成功行并结束原批次，已成功的库存变更不会撤销。仅未成功行将带回表单修正，是否继续？', '核对并结束原批次', { confirmButtonText: '核对并结束', cancelButtonText: '返回继续原批次', type: 'warning' }) }
  catch { return }
  if (scope !== adjustmentScope.value || pendingChange.value !== original || !canAdjust.value) return
  const receipt = await originalChange.closeBatch()
  if (!receipt || typeof receipt !== 'object' || scope !== adjustmentScope.value) return
  batchPreviewRows.value = receipt.unappliedIndices.map((index: number) => ({
    ...JSON.parse(JSON.stringify(original.payload.rows[index])), sourceLineNo: original.sourceLineNos?.[index] ?? undefined,
  }))
  changeTab.value = 'batch'
  changeDialogVisible.value = batchPreviewRows.value.length > 0
  ElMessage.success(`原批次已结束，保留 ${receipt.appliedIndices.length} 行已成功记录；${batchPreviewRows.value.length} 行可修正后新建批次`)
  await load()
}
watch(adjustmentScope, () => { changeDialogVisible.value = false })


function openAdjust(row: any, customerCode?: string) {
  if (pendingChange.value || changing.value || changeBlocked.value || pendingAdjustment.value || adjusting.value || adjustmentBlocked.value || !canAdjust.value) { ElMessage.warning('请先核对原库存调整，勿重复提交'); return }
  adjustForm.value = {
    id: row.id,
    sku: row.sku,
    productName: row.productName || '',
    warehouseCode: row.warehouseCode,
    locationCode: row.locationCode,
    qty: row.qty,
    newLocationCode: row.locationCode,
    customerCode: customerCode || locDialogCustomerCode.value || filters.value.customerCode.trim(),
    remark: '',
  }
  adjustDialogVisible.value = true
  loadLocationOptions(row.warehouseCode)
}

async function openAdjustFromRow(row: any) {
  try {
    const locs = await inventoryApi.byLocation({ sku: row.sku, warehouseCode: row.warehouseCode })
    if (!locs.length) {
      openStockChange({
        sku: row.sku,
        productName: row.productName,
        warehouseCode: row.warehouseCode,
        customerCode: row.customerCode,
      })
      return
    }
    if (locs.length === 1) {
      openAdjust(locs[0], row.customerCode)
      return
    }
    await showSkuLocations(row)
  } catch (e: any) {
    ElMessage.error(userFacingError(displaySkuText(e?.message || '加载库位失败')))
  }
}

async function submitAdjust() {
  if (pendingChange.value || changing.value || changeBlocked.value || adjusting.value || pendingAdjustment.value || adjustmentBlocked.value || !canAdjust.value) return
  const form = adjustForm.value
  if (!form.customerCode.trim()) return ElMessage.warning('请填写客户代码')
  if (!Number.isSafeInteger(form.qty) || form.qty < 0) return ElMessage.warning('数量须为非负整数')
  if (!form.newLocationCode) return ElMessage.warning('请选择目标库位')
  const scope = adjustmentScope.value
  const confirmed = await originalAdjustment.start({ id: Number(form.id), qty: form.qty, locationCode: form.newLocationCode, customerCode: form.customerCode.trim(), remark: form.remark || undefined })
  if (!confirmed || scope !== adjustmentScope.value) return
  adjustDialogVisible.value = false
  locDialogVisible.value = false
  ElMessage.success('原库存调整已确认，请重新打开库位查看最新库存')
  await load()
}

function openStockChange(preset?: {
  sku?: string
  productName?: string
  warehouseCode?: string
  customerCode?: string
  fromLocationCode?: string
  toLocationCode?: string
  qty?: number
}) {
  if (pendingChange.value || changing.value || changeBlocked.value || pendingAdjustment.value || adjusting.value || adjustmentBlocked.value) { ElMessage.warning('请先核对原库存调整'); return }
  changeTab.value = 'single'
  batchPreviewRows.value = []
  changeForm.value = {
    customerCode: preset?.customerCode || filters.value.customerCode.trim(),
    sku: preset?.sku || '',
    productName: preset?.productName || '',
    warehouseCode: preset?.warehouseCode || filters.value.warehouses[0] || JHB_WAREHOUSE_CODE,
    fromLocationCode: preset?.fromLocationCode || '',
    toLocationCode: preset?.toLocationCode || '',
    qty: preset?.qty ?? 0,
    remark: '',
  }
  changeDialogVisible.value = true
  loadLocationOptions(changeForm.value.warehouseCode)
  skuOptions.value = preset?.sku ? [{ sku: preset.sku, productName: preset.productName || preset.sku }] : []
}

function triggerBatchImport() {
  changeFileInputRef.value?.click()
}

async function handleBatchImportFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const text = normalizeImportFileText(await file.text())
    batchPreviewRows.value = parseInventoryAdjustCsvClient(text, changeForm.value.warehouseCode || JHB_WAREHOUSE_CODE)
    changeTab.value = 'batch'
    ElMessage.info(`已读取 ${batchPreviewRows.value.length} 条，尚未保存，请确认后提交`)
  } catch (err: any) {
    batchPreviewRows.value = []
    if (err instanceof ImportValidationError) await showImportFailuresDialog('校验未通过，未提交库存变更', err.failures, '库存变更失败明细')
    else ElMessage.error(userFacingError(displaySkuText(err?.message || '解析失败')))
  }
}

async function submitSingleChange() {
  if (pendingChange.value || changing.value || changeBlocked.value || pendingAdjustment.value || adjusting.value || adjustmentBlocked.value) return
  const f = changeForm.value
  if (!f.customerCode.trim()) return ElMessage.warning('请填写客户代码')
  if (!f.sku.trim()) return ElMessage.warning('请选择 SKU')
  if (!f.toLocationCode) return ElMessage.warning('请选择目标库位')
  if (f.qty < 0) return ElMessage.warning('数量不能为负')
  if (f.qty === 0 && !f.fromLocationCode) return ElMessage.warning('新库位库存数量须大于 0')
  const scope = adjustmentScope.value
  const confirmed = await originalChange.start({ kind: 'single', payload: { customerCode: f.customerCode.trim(), sku: f.sku.trim(), warehouseCode: f.warehouseCode, fromLocationCode: f.fromLocationCode.trim() || undefined, toLocationCode: f.toLocationCode, qty: f.qty, remark: f.remark || undefined } })
  if (confirmed && scope === adjustmentScope.value) { changeDialogVisible.value = false; await load() }
}

async function submitBatchChange() {
  if (pendingChange.value || changing.value || changeBlocked.value || pendingAdjustment.value || adjusting.value || adjustmentBlocked.value) return
  if (!batchPreviewRows.value.length) return ElMessage.warning('请先上传 XLS 或 CSV 模板')
  const scope = adjustmentScope.value
  const quantityFailures = batchPreviewRows.value.flatMap(row => Number.isInteger(row.qty) && row.qty >= 0 ? [] : [{
    lineNo: row.sourceLineNo ?? 0, field: '数量', sku: row.sku, reason: '须为非负整数；零库存请填写 0',
  }])
  if (quantityFailures.length) return showImportFailuresDialog('校验未通过，未提交库存变更', quantityFailures, '库存变更失败明细', () => scope === adjustmentScope.value)
  batchSubmitting.value = true
  try {
    const sourceLineNos = batchPreviewRows.value.map(row => row.sourceLineNo ?? null)
    const rows = batchPreviewRows.value.map(({ sourceLineNo: _, ...row }) => row)
    const confirmed = await originalChange.start({ kind: 'batch', sourceLineNos, payload: { rows, defaultWarehouse: changeForm.value.warehouseCode || JHB_WAREHOUSE_CODE } })
    if (confirmed && scope === adjustmentScope.value) {
      ElMessage.success(`成功导入 ${rows.length} 条`)
      changeDialogVisible.value = false; batchPreviewRows.value = []; await load()
    }
  } finally { batchSubmitting.value = false }
}

async function searchSkuOptions(keyword: string) {
  const q = keyword.trim()
  if (!q) { skuOptions.value = []; return }
  skuSearchLoading.value = true
  try {
    const res = await productApi.list({ keyword: q, pageSize: 20 })
    skuOptions.value = (res.items || res || []).map((p: any) => ({ sku: p.sku, productName: p.productName || p.name || '' }))
  } catch {
    skuOptions.value = []
  } finally {
    skuSearchLoading.value = false
  }
}

function goSkuQuery(row: any) {
  router.push({
    path: '/inventory/sku-query',
    query: { q: row.sku, dataSource: isCatalogPoolCustomerCode(row.customerCode) ? 'erp' : 'oms' },
  })
}

onMounted(async () => {
  try {
    const res = await warehouseApi.list({ type: 'wms' })
    const mapped = (Array.isArray(res) ? res : res.items || []).map(mapWarehouse).filter(isJhbWarehouse)
    allWarehouses.value = mapped.length ? mapped : [{ code: JHB_WAREHOUSE_CODE, name: 'JHB' }]
  } catch {
    allWarehouses.value = [{ code: JHB_WAREHOUSE_CODE, name: 'JHB' }]
  }
  filters.value.warehouses = [allWarehouses.value[0].code]
  const qSku = String(route.query.sku || '').trim()
  if (qSku) filters.value.productCode = qSku
  load()
})

watch([page, pageSize], () => load())
</script>

<template>
  <div class="inv-query-page">
    <el-alert v-if="changeFeedback" :title="changeFeedback" :closable="false" type="warning" />
    <el-card v-if="pendingChange" shadow="never">
      <p v-if="pendingChange.contentChanged">原库存变更内容不同。请先核对库存流水；若本次没有入账，结束本次后再重新填写。</p>
      <p v-else>待核对原库存变更：{{ pendingChange.kind === 'batch' ? '批量导入' : '单条变更' }}，请继续原操作。</p>
      <el-button v-if="pendingChange.contentChanged" :disabled="changing" @click="endChangedInventory">已核对记录，结束本次</el-button>
      <template v-else>
      <el-button :loading="changing" :disabled="!canAdjust || changeBlocked || adjusting" @click="continueChange">核对并继续原库存变更</el-button>
      <el-button v-if="pendingChange.kind === 'batch'" :disabled="changing || !canAdjust || adjusting" @click="closeOriginalBatch">核对结束原批次，处理未成功行</el-button>
      <el-button @click="router.push('/dashboard')">返回工作台（保留原请求）</el-button>
      </template>
    </el-card>
    <el-alert v-if="adjustmentFeedback" :title="adjustmentFeedback" :closable="false" type="warning" />
    <el-card v-if="pendingAdjustment" shadow="never">
      <p v-if="pendingAdjustment.contentChanged">原库存调整内容不同。请先核对库存流水；若本次没有入账，结束本次后再重新填写。</p>
      <p v-else>待核对原库存调整：库位记录 {{ pendingAdjustment.id }} → {{ pendingAdjustment.locationCode }} · {{ pendingAdjustment.qty }} 件</p>
      <el-button v-if="pendingAdjustment.contentChanged" :disabled="adjusting" @click="endChangedAdjustment">已核对记录，结束本次</el-button>
      <template v-else>
      <el-button :loading="adjusting" :disabled="!canAdjust || adjustmentBlocked" @click="continueAdjustment">核对并继续原库存调整</el-button>
      <el-button @click="router.push('/dashboard')">返回工作台（保留原请求）</el-button>
      </template>
    </el-card>
    <el-card shadow="never" class="page-card">
      <template #header>
        <div class="page-header">
          <div>
            <span class="page-title">库存查询</span>
            <p class="page-desc">JHB 实收与 OMS 客户库存；支持库位汇总展开查看外箱明细及按箱永久库存追溯。</p>
          </div>
          <el-button type="primary" plain size="small" @click="openBoxInventory">按箱库存查询</el-button>
        </div>
      </template>

      <div class="filter-grid">
        <div class="filter-item">
          <label>客户 / 供应商</label>
          <el-input v-model="filters.customerCode" placeholder="客户代码或名称" clearable size="small" @keyup.enter="search" />
        </div>
        <div class="filter-item">
          <label>产品代码</label>
          <div class="inline-with-check">
            <el-input v-model="filters.productCode" placeholder="SKU / 品名" clearable size="small" @keyup.enter="search" />
            <el-checkbox v-model="filters.exactSku" size="small">精确</el-checkbox>
          </div>
        </div>
        <div class="filter-item">
          <label>SKU 列表</label>
          <el-input v-model="filters.skuCodes" placeholder="多个 SKU，空格分隔" clearable size="small" />
        </div>

        <div class="filter-item">
          <label>EAN 条码</label>
          <el-input v-model="filters.barcode" placeholder="条码" clearable size="small" />
        </div>
        <div class="filter-item filter-item--range">
          <label>数量区间</label>
          <div class="range-inputs">
            <el-select v-model="filters.qtyType" size="small" style="width:92px">
              <el-option v-for="o in qtyTypeOptions" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
            <el-input v-model="filters.qtyMin" placeholder="最小" size="small" />
            <span class="range-sep">—</span>
            <el-input v-model="filters.qtyMax" placeholder="最大" size="small" />
          </div>
        </div>

        <div class="filter-item">
          <label>品类</label>
          <el-input v-model="filters.category" placeholder="品类关键词" clearable size="small" />
        </div>
        <div class="filter-item">
          <label>有库存</label>
          <el-radio-group v-model="filters.lowStockOnly" size="small">
            <el-radio-button v-for="o in lowStockOptions" :key="o.value" :value="o.value">{{ o.label }}</el-radio-button>
          </el-radio-group>
        </div>
      </div>
      <div class="filter-actions">
        <el-button type="primary" size="small" @click="search">查询</el-button>
        <el-button size="small" @click="resetFilters">重置</el-button>
      </div>
    </el-card>

    <el-card shadow="never" class="page-card table-panel">
      <div class="source-bar">
        <el-radio-group v-model="sourceFilter" size="small" @change="onSourceChange">
          <el-radio-button v-for="tab in sourceTabs" :key="tab.value" :value="tab.value">
            {{ tab.label }}<span class="tab-count">({{ tab.count }})</span>
          </el-radio-button>
        </el-radio-group>
        <div class="toolbar-actions">
          <el-button v-if="canAdjust" size="small" @click="openStockChange()">库存变更</el-button>
          <el-button v-if="app.hasPerm('inventory_query.export')" size="small" @click="exportRows()">导出</el-button>
        </div>
      </div>

      <el-table
        ref="tableRef"
        v-loading="loading"
        :data="rows"
        border
        stripe
        size="small"
        class="inv-table"
        empty-text="暂无匹配库存"
        header-cell-class-name="inv-table-header"
        table-layout="auto"
      >
        <el-table-column label="#" width="44" align="center" fixed="left">
          <template #default="{ $index }">{{ rowIndex($index) }}</template>
        </el-table-column>

        <el-table-column label="SKU" min-width="128" show-overflow-tooltip>
          <template #default="{ row }">
            <span class="mono">{{ row.customerSku || row.sku || '—' }}</span>
            <div v-if="!row.customerSku && row.sku" class="cust-name">系统 SKU</div>
          </template>
        </el-table-column>

        <el-table-column label="品名 / 规格" min-width="200" show-overflow-tooltip>
          <template #default="{ row }">
            <div class="title-cn">{{ row.productName || '—' }}</div>
            <div v-if="row.spec" class="title-en">{{ row.spec }}</div>
          </template>
        </el-table-column>

        <el-table-column label="来源" min-width="112" align="center" show-overflow-tooltip>
          <template #default="{ row }">
            <el-tag size="small" type="primary" class="source-tag">
              {{ isCatalogPoolCustomerCode(row.customerCode) ? '货盘' : 'OMS' }}
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column label="客户" min-width="136" show-overflow-tooltip>
          <template #default="{ row }">
            <div v-if="row.customerCode" class="mono">{{ row.customerCode }}</div>
            <div v-if="row.customerName && row.customerName !== row.customerCode" class="cust-name">{{ row.customerName }}</div>
            <span v-if="!row.customerCode && !row.customerName">—</span>
          </template>
        </el-table-column>

        <el-table-column label="库存数量" align="center">
          <el-table-column label="总库存" min-width="80" align="right">
            <template #default="{ row }"><strong class="qty-num">{{ totalStockQty(row) }}</strong></template>
          </el-table-column>
          <el-table-column label="可用库存" min-width="84" align="right">
            <template #default="{ row }"><strong class="qty-num qty-available">{{ row.availableQty ?? 0 }}</strong></template>
          </el-table-column>
          <el-table-column label="锁定" min-width="64" align="right">
            <template #default="{ row }"><span class="qty-num">{{ row.lockedQty ?? row.pendingOutboundQty ?? 0 }}</span></template>
          </el-table-column>
          <el-table-column label="在途" min-width="64" align="right">
            <template #default="{ row }"><span class="qty-num">{{ incomingQty(row) }}</span></template>
          </el-table-column>
          <el-table-column label="退件数" min-width="72" align="right">
            <template #default="{ row }"><span class="qty-num">{{ row.returnQty ?? 0 }}</span></template>
          </el-table-column>
        </el-table-column>

        <el-table-column label="操作" width="88" fixed="right" align="center">
          <template #default="{ row }">
            <el-dropdown trigger="click" placement="bottom-end" popper-class="table-row-dropdown">
              <el-button link type="primary" size="small" @click.stop>操作</el-button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item v-if="row.dataSource === 'erp'" @click="showSkuLocations(row)">库位明细</el-dropdown-item>
                  <el-dropdown-item @click="openStockMovements(row.sku, row.warehouseCode)">库存变动日志</el-dropdown-item>
                  <el-dropdown-item v-if="canAdjust && row.dataSource === 'erp'" @click="openAdjustFromRow(row)">调整库存</el-dropdown-item>
                  <el-dropdown-item @click="reprintLabel(row)">重打商品标签</el-dropdown-item>
                  <el-dropdown-item @click="goSkuQuery(row)">SKU 主数据</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </template>
        </el-table-column>
      </el-table>

      <ListPagination v-model:page="page" v-model:page-size="pageSize" :total="listTotal" />
    </el-card>

    <!-- 库位分布（支持展开查看同库位同SKU各箱独立库存明细） -->
    <el-dialog v-model="locDialogVisible" :title="`库位分布 · ${displaySku(locDialogSku)}`" width="820px">
      <el-table :data="skuLocations" border size="small" row-key="id">
        <el-table-column type="expand">
          <template #default="{ row }">
            <div v-if="row.boxes?.length" style="padding: 6px 14px; background: #f8fafc;">
              <div style="font-size: 12px; font-weight: 600; margin-bottom: 6px;">该库位外箱独立库存明细（共 {{ row.boxes.length }} 箱）</div>
              <el-table :data="row.boxes" border size="small">
                <el-table-column prop="boxCode" label="外箱标" min-width="155"><template #default="{ row: b }"><span class="mono">{{ b.boxCode }}</span></template></el-table-column>
                <el-table-column prop="inboundNo" label="入库单号" min-width="135"><template #default="{ row: b }"><span class="mono">{{ b.inboundNo }}</span></template></el-table-column>
                <el-table-column prop="customerCode" label="客户" width="90" />
                <el-table-column prop="putawayQty" label="上架件数" width="80" align="right" />
                <el-table-column prop="outboundQty" label="已出件数" width="80" align="right" />
                <el-table-column prop="remainingQty" label="剩余件数" width="80" align="right" />
                <el-table-column label="库存状态" width="86" align="center">
                  <template #default="{ row: b }">{{ BOX_INV_STATUS_LABEL[b.inventoryStatus] || b.inventoryStatus }}</template>
                </el-table-column>
              </el-table>
            </div>
            <div v-else style="padding: 8px 14px; font-size: 12px; color: #909399;">该批次为货盘按 SKU 上架或历史记录，无独立外箱明细</div>
          </template>
        </el-table-column>
        <el-table-column prop="locationCode" label="库位" width="110">
          <template #default="{ row }"><span class="mono">{{ row.locationCode }}</span></template>
        </el-table-column>
        <el-table-column prop="qty" label="可用数量" width="80" align="right" />
        <el-table-column label="外箱数" width="72" align="center">
          <template #default="{ row }">{{ row.boxCount ? `${row.boxCount} 箱` : '—' }}</template>
        </el-table-column>
        <el-table-column prop="inboundNo" label="发货批次" min-width="130">
          <template #default="{ row }"><span class="mono">{{ row.inboundNo || row.batchNo || '期初' }}</span></template>
        </el-table-column>
        <el-table-column label="采购成本" width="88" align="right">
          <template #default="{ row }">{{ row.costRmb != null ? `¥${Number(row.costRmb).toFixed(2)}` : '—' }}</template>
        </el-table-column>
        <el-table-column label="海运/件" width="88" align="right">
          <template #default="{ row }">{{ row.seaFreightPerUnit != null ? `¥${Number(row.seaFreightPerUnit).toFixed(2)}` : '—' }}</template>
        </el-table-column>
        <el-table-column label="单位成本" width="88" align="right">
          <template #default="{ row }">{{ row.unitCostRmb != null ? `¥${Number(row.unitCostRmb).toFixed(2)}` : '—' }}</template>
        </el-table-column>
        <el-table-column v-if="canAdjust" label="操作" width="72">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="openAdjust(row)">调整</el-button>
          </template>
        </el-table-column>
      </el-table>
      <el-empty v-if="!skuLocations.length" description="暂无库位明细" :image-size="64" />
    </el-dialog>

    <!-- 按箱库存永久追踪查询 -->
    <el-dialog v-model="boxInvVisible" title="按箱库存追踪查询（永久保留外箱码）" width="min(1060px, 95vw)" destroy-on-close>
      <div style="display:flex; gap:10px; margin-bottom:12px; flex-wrap:wrap;">
        <el-input v-model="boxInvKeyword" placeholder="外箱标 / SKU / 库位 / 入库单号 / 客户" clearable size="small" style="width:280px" @keyup.enter="boxInvPage = 1; loadBoxInventory()" />
        <el-select v-model="boxInvStatus" size="small" style="width:130px" @change="boxInvPage = 1; loadBoxInventory()">
          <el-option label="全部状态" value="all" />
          <el-option label="在库" value="in_stock" />
          <el-option label="部分出库" value="partial_out" />
          <el-option label="已清空" value="empty" />
          <el-option label="历史归档" value="archived" />
        </el-select>
        <el-button type="primary" size="small" @click="boxInvPage = 1; loadBoxInventory()">查询</el-button>
      </div>
      <el-table v-loading="boxInvLoading" :data="boxInvRows" border stripe size="small" max-height="420">
        <el-table-column prop="boxCode" label="外箱标" min-width="165"><template #default="{ row }"><span class="mono">{{ row.boxCode }}</span></template></el-table-column>
        <el-table-column prop="sku" label="SKU" min-width="135"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
        <el-table-column prop="locationCode" label="所在库位" width="105"><template #default="{ row }"><span class="mono">{{ row.locationCode }}</span></template></el-table-column>
        <el-table-column prop="inboundNo" label="入库单号" min-width="140"><template #default="{ row }"><span class="mono">{{ row.inboundNo }}</span></template></el-table-column>
        <el-table-column prop="customerCode" label="客户" width="90" />
        <el-table-column prop="putawayQty" label="上架件数" width="80" align="right" />
        <el-table-column prop="outboundQty" label="已出件数" width="80" align="right" />
        <el-table-column prop="remainingQty" label="剩余件数" width="80" align="right" />
        <el-table-column label="状态" width="90" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.inventoryStatus === 'in_stock' ? 'success' : row.inventoryStatus === 'partial_out' ? 'warning' : 'info'">
              {{ BOX_INV_STATUS_LABEL[row.inventoryStatus] || row.inventoryStatus }}
            </el-tag>
          </template>
        </el-table-column>
      </el-table>
      <ListPagination v-model:page="boxInvPage" v-model:page-size="boxInvPageSize" :total="boxInvTotal" @update:page="loadBoxInventory" @update:page-size="loadBoxInventory" />
    </el-dialog>

    <el-dialog v-model="movementVisible" :title="`库存变动日志 · ${displaySku(movementSku)}`" width="min(1180px, 96vw)" destroy-on-close>
      <el-alert v-if="movementError" :title="movementError" type="error" :closable="false" show-icon>
        <el-button size="small" @click="loadStockMovements">重试</el-button>
      </el-alert>
      <el-table v-else v-loading="movementLoading" :data="movementRows" row-key="id" empty-text="暂无库存变动日志" border size="small" max-height="440">
        <el-table-column label="类型" min-width="112">
          <template #default="{ row }"><el-tag :type="row.direction === 'inbound' ? 'success' : row.direction === 'outbound' ? 'warning' : 'info'" size="small">{{ row.changeTypeLabel }}</el-tag></template>
        </el-table-column>
        <el-table-column prop="referenceNo" label="关联单号" min-width="150" show-overflow-tooltip />
        <el-table-column label="变动数量" width="98" align="right">
          <template #default="{ row }">{{ row.changeType === 'move' ? `移库 ${row.changeQty} 件` : `${row.changeQty > 0 ? '+' : ''}${row.changeQty}` }}</template>
        </el-table-column>
        <el-table-column label="库存变化" width="96" align="right">
          <template #default="{ row }">{{ row.beforeQty }} → {{ row.afterQty }}</template>
        </el-table-column>
        <el-table-column label="操作人员" min-width="114" show-overflow-tooltip>
          <template #default="{ row }">
            <div>{{ row.operatorName || '—' }}</div>
            <div v-if="row.pickerName" class="cust-name">拣货 {{ row.pickerName }}</div>
          </template>
        </el-table-column>
        <el-table-column label="操作 IP" min-width="132" show-overflow-tooltip>
          <template #default="{ row }"><span class="mono">{{ row.ipAddress || '未记录' }}</span></template>
        </el-table-column>
        <el-table-column label="操作时间" width="156">
          <template #default="{ row }">{{ row.createdAt ? movementTime.format(new Date(row.createdAt)) : '—' }}</template>
        </el-table-column>
        <el-table-column label="客户" min-width="106" show-overflow-tooltip>
          <template #default="{ row }">{{ row.customerName || '—' }}</template>
        </el-table-column>
        <el-table-column label="库位" min-width="92" show-overflow-tooltip>
          <template #default="{ row }">{{ row.locationCode || '—' }}</template>
        </el-table-column>
        <el-table-column label="扣减批次及单位成本" min-width="160" show-overflow-tooltip>
          <template #default="{ row }">
            <span class="mono">{{ row.inboundLots.map((lot: { batch: string; qty: number; unitCostRmb: number | null }) => `${lot.batch}×${lot.qty}${lot.unitCostRmb == null ? '' : `（¥${lot.unitCostRmb.toFixed(2)}）`}`).join('；') || '—' }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="remark" label="备注" min-width="140" show-overflow-tooltip />
      </el-table>
      <ListPagination v-if="!movementError" v-model:page="movementPage" v-model:page-size="movementPageSize" :total="movementTotal" />
    </el-dialog>

    <!-- 调整库位库存 -->
    <el-dialog v-model="adjustDialogVisible" title="调整库位库存" width="480px">
      <el-form label-width="90px" size="small" :disabled="adjusting || !!pendingAdjustment">
        <el-form-item label="客户代码" required>
          <el-input v-model="adjustForm.customerCode" placeholder="货盘填 TKL，客户填 TKL0001" />
        </el-form-item>
        <el-form-item label="SKU"><span class="mono">{{ displaySku(adjustForm) }}</span></el-form-item>
        <el-form-item label="当前库位"><span class="mono">{{ adjustForm.locationCode }}</span></el-form-item>
        <el-form-item label="目标库位" required>
          <el-select v-model="adjustForm.newLocationCode" filterable style="width:100%" :loading="locationOptionsLoading">
            <el-option v-for="loc in locationOptions" :key="loc.id" :label="loc.locationCode" :value="loc.locationCode" />
          </el-select>
        </el-form-item>
        <el-form-item label="数量" required>
          <el-input-number v-model="adjustForm.qty" :min="0" :max="999999" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="adjustForm.remark" type="textarea" :rows="2" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="adjustDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="adjusting" :disabled="!!pendingAdjustment || adjustmentBlocked || !canAdjust" @click="submitAdjust">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="changeDialogVisible" title="库存变更" width="720px" destroy-on-close>
      <el-tabs v-model="changeTab">
        <el-tab-pane label="单条变更" name="single">
          <el-form label-width="90px" size="small" class="change-form">
            <el-form-item label="客户代码" required>
              <el-input v-model="changeForm.customerCode" placeholder="货盘 TKL / 客户 TKL0001" />
            </el-form-item>
            <el-form-item label="SKU" required>
              <el-select
                v-model="changeForm.sku"
                filterable
                remote
                :remote-method="searchSkuOptions"
                :loading="skuSearchLoading"
                style="width:100%"
              >
                <el-option v-for="opt in skuOptions" :key="opt.sku" :label="displaySku(opt)" :value="opt.sku" />
              </el-select>
            </el-form-item>
            <el-form-item label="仓库">
              <el-select v-model="changeForm.warehouseCode" style="width:100%" @change="loadLocationOptions(changeForm.warehouseCode)">
                <el-option v-for="wh in allWarehouses" :key="wh.code" :label="wh.name || wh.code" :value="wh.code" />
              </el-select>
            </el-form-item>
            <el-form-item label="原库位">
              <el-select v-model="changeForm.fromLocationCode" filterable clearable style="width:100%" :loading="locationOptionsLoading" placeholder="移库时填写">
                <el-option v-for="loc in locationOptions" :key="loc.id" :label="loc.locationCode" :value="loc.locationCode" />
              </el-select>
            </el-form-item>
            <el-form-item label="目标库位" required>
              <el-select v-model="changeForm.toLocationCode" filterable style="width:100%" :loading="locationOptionsLoading">
                <el-option v-for="loc in locationOptions" :key="loc.id" :label="loc.locationCode" :value="loc.locationCode" />
              </el-select>
            </el-form-item>
            <el-form-item label="数量" required>
              <el-input-number v-model="changeForm.qty" :min="0" :max="999999" />
              <span class="field-hint">目标库位绝对库存</span>
            </el-form-item>
            <el-form-item label="备注">
              <el-input v-model="changeForm.remark" type="textarea" :rows="2" />
            </el-form-item>
          </el-form>
        </el-tab-pane>
        <el-tab-pane label="批量导入" name="batch">
          <div class="batch-toolbar">
            <el-button size="small" link type="primary" @click="downloadInventoryAdjustTemplate">下载模板</el-button>
            <el-button size="small" @click="triggerBatchImport">上传模板</el-button>
            <span v-if="batchPreviewRows.length" class="batch-count">已解析 {{ batchPreviewRows.length }} 行</span>
          </div>
          <p class="erp-import-fields">{{ requiredImportFields(INVENTORY_ADJUST_IMPORT_FIELDS) }}。零库存请填写 0，不要留空。</p>
          <el-table v-if="batchPreviewRows.length" :data="batchPreviewRows" border size="small" max-height="280" class="batch-preview erp-import-table">
            <el-table-column prop="sourceLineNo" label="文件行号" width="105" align="center" />
            <el-table-column label="客户代码" min-width="100"><template #default="{ row, $index }"><el-input v-model="row.customerCode" :aria-label="`第${$index + 1}行客户代码`" :disabled="!!pendingChange || changing || !!pendingAdjustment || adjusting || !canAdjust" /></template></el-table-column>
            <el-table-column label="SKU" min-width="120"><template #default="{ row, $index }"><el-input v-model="row.sku" :aria-label="`第${$index + 1}行SKU`" :disabled="!!pendingChange || changing || !!pendingAdjustment || adjusting || !canAdjust" /></template></el-table-column>
            <el-table-column label="仓库" min-width="130"><template #default="{ row, $index }"><el-input v-model="row.warehouseCode" :aria-label="`第${$index + 1}行仓库`" :disabled="!!pendingChange || changing || !!pendingAdjustment || adjusting || !canAdjust" /></template></el-table-column>
            <el-table-column label="原库位" min-width="110"><template #default="{ row, $index }"><el-input v-model="row.fromLocationCode" :aria-label="`第${$index + 1}行原库位`" :disabled="!!pendingChange || changing || !!pendingAdjustment || adjusting || !canAdjust" /></template></el-table-column>
            <el-table-column label="目标库位" min-width="120"><template #default="{ row, $index }"><el-input v-model="row.toLocationCode" :aria-label="`第${$index + 1}行目标库位`" :disabled="!!pendingChange || changing || !!pendingAdjustment || adjusting || !canAdjust" /></template></el-table-column>
            <el-table-column label="数量" min-width="140"><template #default="{ row, $index }"><el-input-number v-model="row.qty" :min="0" :max="999999" :aria-label="`第${$index + 1}行数量`" :disabled="!!pendingChange || changing || !!pendingAdjustment || adjusting || !canAdjust" /></template></el-table-column>
            <el-table-column label="备注" min-width="120"><template #default="{ row }"><el-input v-model="row.remark" aria-label="变更备注" :disabled="!!pendingChange || changing || !!pendingAdjustment || adjusting || !canAdjust" /></template></el-table-column>
          </el-table>
          <el-empty v-else description="请下载模板并上传 XLS 或 CSV" :image-size="64" />
          <input ref="changeFileInputRef" type="file" accept=".csv,.xls,.txt" style="display:none" @change="handleBatchImportFile" />
        </el-tab-pane>
      </el-tabs>
      <template #footer>
        <el-button @click="changeDialogVisible = false">取消</el-button>
        <el-button
          v-if="changeTab === 'single'"
          type="primary"
          @click="submitSingleChange"
        >
          保存
        </el-button>
        <el-button
          v-else
          type="primary"
          :loading="batchSubmitting"
          :disabled="!batchPreviewRows.length"
          @click="submitBatchChange"
        >
          提交批量变更
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.inv-query-page { display: flex; flex-direction: column; gap: 12px; }

.page-card :deep(.el-card__header) { padding: 12px 16px; }
.page-card :deep(.el-card__body) { padding: 14px 16px 16px; }

.page-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.page-title { font-weight: 600; font-size: 15px; }
.page-desc { margin: 4px 0 0; color: var(--el-text-color-secondary); font-size: 13px; }

.filter-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px 16px;
}

.filter-item { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.filter-item label { font-size: 12px; color: var(--el-text-color-secondary); }
.filter-item--range .range-inputs { display: flex; align-items: center; gap: 6px; }
.filter-item--range .range-inputs .el-input { flex: 1; min-width: 0; }
.range-sep { color: #909399; flex-shrink: 0; }

.inline-with-check {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.inline-with-check .el-input { flex: 1; min-width: 0; }

.filter-actions {
  display: flex;
  justify-content: flex-start;
  gap: 8px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px dashed var(--el-border-color-lighter);
}

.change-form { margin-top: 8px; }
.field-hint { margin-left: 8px; font-size: 12px; color: var(--el-text-color-secondary); }
.batch-toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
.batch-count { font-size: 12px; color: var(--el-text-color-secondary); }
.batch-preview { margin-top: 8px; }
.reclaim-tip {
  margin: 0 0 12px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  border-radius: 6px;
}

.source-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}

.tab-count { margin-left: 2px; font-size: 11px; opacity: 0.85; }
.toolbar-actions { display: flex; gap: 6px; flex-shrink: 0; }

.table-panel :deep(.el-card__body) {
  padding: 14px 12px 16px;
  overflow-x: auto;
}

.inv-table { font-size: 12px; width: 100%; min-width: 960px; }
.inv-table :deep(.inv-table-header) {
  background: var(--el-fill-color-light) !important;
  color: var(--el-text-color-primary);
  font-weight: 600;
  white-space: nowrap;
}

.inv-table :deep(.el-table__cell .cell) {
  line-height: 1.45;
  padding-top: 6px;
  padding-bottom: 6px;
}

.source-tag {
  max-width: 100%;
  height: auto;
  white-space: normal;
  line-height: 1.35;
  padding: 2px 6px;
}

.qty-num {
  font-variant-numeric: tabular-nums;
  font-family: var(--font-mono, Consolas, monospace);
}

.qty-available {
  color: var(--el-color-success);
}

.title-cn { color: var(--el-text-color-primary); line-height: 1.4; }
.title-en { font-size: 11px; color: var(--el-text-color-secondary); margin-top: 2px; }

.mono { font-family: var(--font-mono, Consolas, monospace); font-size: 12px; }
.cust-name { font-size: 11px; color: var(--el-text-color-secondary); margin-top: 2px; }

.link-num {
  background: none;
  border: none;
  color: var(--el-color-primary);
  cursor: pointer;
  font-weight: 600;
  padding: 0;
  font-size: 12px;
}

@media (max-width: 1100px) {
  .filter-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
