<script setup lang="ts">
import { renderPickListHtml } from '@erp/shared/outbound-pick-list'
import { readShipAttempts, type ShipAttempt } from '@/utils/outboundShipping'
import { readPickAttempts, type PickAttempt } from '@/utils/outboundPicking'
import { userFacingError } from '@erp/shared/user-facing-error'
import { getAccessToken } from '@/auth/tokenStore'
import { readAssignment, saveAssignment, operateAssignment, withAssignmentLock, type AssignmentAttempt } from '@/utils/outboundAssignment'

import { displaySku, displaySkuText, formatSku } from '@erp/shared/sku-display'
import { downloadableOutboundSourceAttachments, isOutboundSourceAttachment } from '@/features/outbound/attachments'
import { ref, computed, onMounted, onBeforeUnmount, watch, reactive } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage } from 'element-plus'
import { erpConfirm } from '@/utils/messageBox'
import {
  outboundApi,
  customerApi,
  triggerBrowserDownload,
} from '@/api/client.js'
import { withAction } from '@/composables/useListLoader.ts'
import { useOutboundList } from '@/composables/useOutboundList.ts'
import { useAppStore } from '@/stores/app'
import ListPagination from '@/components/ListPagination.vue'
import DetailSheet from '@/components/ui/DetailSheet.vue'
import OutboundLabelPanel from '@/components/outbound/OutboundLabelPanel.vue'
import OutboundPickDialog from '@/components/outbound/OutboundPickDialog.vue'
import OutboundPackDialog from '@/components/outbound/OutboundPackDialog.vue'
import { readPackAttempts, type PackAttempt } from '@/utils/outboundPacking'
import OutboundShipDialog from '@/components/outbound/OutboundShipDialog.vue'
import {
  buildOutboundLabelSummary,
  outboundLabelActionKey,
  type OutboundLabelAction,
  type OutboundLabelLine,
} from '@/features/outbound/labels'
import { loadTakealotDestConfig, useTakealotDestConfig } from '@/composables/useTakealotDestConfig.ts'

const { outboundFilterOptions: destWarehouseOptions } = useTakealotDestConfig()

const app = useAppStore()
const route = useRoute()

const {
  filterStatus,
  searchQ,
  filterCustomer,
  filterDest,
  filterSku,
  filterLogisticsProduct,
  filterPicker,
  filterNeedsRelabel,
  filterIsProblem,
  filterPlatform,
  filterAppointment,
  dateRange,
  appointmentDateRange,
  page,
  pageSize,
  listTotal,
  loading,
  orders,
  statusCounts,
  reloadAll,
  search,
  buildQueryParams,
} = useOutboundList()

const selectedRows = ref<any[]>([])

const appointmentDateShortcuts = [
  { text: '今天', value: () => { const today = new Date(); return [today, today] } },
  { text: '未来 7 天', value: () => { const start = new Date(); const end = new Date(); end.setDate(end.getDate() + 6); return [start, end] } },
  { text: '未来 30 天', value: () => { const start = new Date(); const end = new Date(); end.setDate(end.getDate() + 29); return [start, end] } },
]

const pickVisible = ref(false)
const shipVisible = ref(false)
const shipPending = ref<ShipAttempt[]>([]), shipStorageError = ref('')
const pickPending = ref<PickAttempt[]>([]), pickStorageError = ref('')
const assignmentPending = ref<AssignmentAttempt | null>(null), assignmentStorageError = ref(''), assignmentError = ref('')
const assignmentOrders = ref<{ id: number; outboundNo: string; status: string; pickerId: number | null }[]>([])
let assignmentGeneration = 0
function loadAssignmentPending() {
  assignmentPending.value = null
  try { assignmentPending.value = readAssignment(localStorage, Number(app.authenticatedUser?.id));assignmentStorageError.value = '' }
  catch (e) { assignmentStorageError.value = userFacingError(e) }
}
watch(() => app.authenticatedUser?.id, loadAssignmentPending)

const packPending = ref<PackAttempt[]>([]), packStorageError = ref('')
function loadPackPending() {
  packPending.value = []
  try { packPending.value = readPackAttempts(localStorage, Number(app.authenticatedUser?.id));packStorageError.value = '' }
  catch (e) { packStorageError.value = userFacingError(e) }
}
watch(() => app.authenticatedUser?.id, loadPackPending)

function loadPickPending() {
  pickPending.value = []
  try { pickPending.value = readPickAttempts(localStorage, Number(app.authenticatedUser?.id));pickStorageError.value = '' }
  catch (e) { pickStorageError.value = userFacingError(e) }
}
watch(() => app.authenticatedUser?.id, loadPickPending)
function onPickStorage(event: StorageEvent) {
  if (!event.key || event.key.startsWith('erp:outbound-picking:')) loadPickPending()
  if (!event.key || event.key.startsWith('erp:outbound-packing:')) loadPackPending()
  if (!event.key || event.key.startsWith('erp:outbound-assignment:')) loadAssignmentPending()
}
onBeforeUnmount(() => window.removeEventListener('storage', onPickStorage))
function loadShipPending() {
  try { shipPending.value = readShipAttempts(localStorage, Number(app.authenticatedUser?.id));shipStorageError.value = '' }
  catch (e) { shipStorageError.value = userFacingError(e) }
}
async function onShipPending() { loadShipPending();await reloadAll() }
const assignVisible = ref(false)
watch(assignVisible, () => { assignmentGeneration++ })
const problemVisible = ref(false)
const exceptionVisible = ref(false)
const packVisible = ref(false)
const relabelVisible = ref(false)
const podUploadVisible = ref(false)
const detailVisible = ref(false)
const detailLoading = ref(false)
const detailOrder = ref<any>(null)
const pickOrder = ref<any>(null)
const packOrder = ref<any>(null)
const relabelOrder = ref<any>(null)
const deliverOrder = ref<any>(null)
const shipOrder = ref<any>(null)
const problemOrder = ref<any>(null)
const exceptionOrder = ref<any>(null)
const deliverPodFile = ref<File | null>(null)
const podFileInputRef = ref<HTMLInputElement | null>(null)
const assignPickerId = ref<number | null>(null)
const assignTargetIds = ref<number[]>([])
const reassigningPicker = ref(false)
const problemRemark = ref('')
const exceptionRemark = ref('')
const problemType = ref('')
const exceptionType = ref('')
const problemTypeOptions = [
  { value: 'stock_short', label: '库存短缺' },
  { value: 'damaged', label: '货品破损' },
  { value: 'wrong_sku', label: 'SKU 不符' },
  { value: 'barcode_issue', label: '条码异常' },
  { value: 'label_missing', label: '标签缺失' },
  { value: 'other', label: '其他问题' },
]
const exceptionTypeOptions = [
  { value: 'delivery_failure', label: '配送失败' },
  { value: 'missed_booking', label: '错过预约' },
  { value: 'customer_cancelled', label: '客户取消' },
  { value: 'platform_cancelled', label: '平台取消' },
  { value: 'document_missing', label: '文件缺失' },
  { value: 'system_sync', label: '系统同步异常' },
  { value: 'other', label: '其他异常' },
]
const labelActionLoading = reactive<Record<string, boolean>>({})
const relabelLines = ref<{ id: number; sku: string; productName: string; scannedBarcode: string; newBarcode: string }[]>([])

const customers = ref<{ id: number; code: string; name: string }[]>([])
const pickerUsers = ref<{ id: number; name: string; workstation: string; label: string }[]>([])

const pickerLoading = ref(false), pickerError = ref(''), assigning = ref(false)
let pickerGeneration = 0, pickerMounted = true
onBeforeUnmount(() => { pickerMounted = false;pickerGeneration++ })
watch(() => app.profileRevision, () => {
  pickerGeneration++;pickerUsers.value = [];assignPickerId.value = null;pickerLoading.value = false;assignmentGeneration++;assignVisible.value = false;assignmentOrders.value = [];loadAssignmentPending()
  if (assignVisible.value && canPick.value && !assignmentPending.value) void loadPickerUsers()
})
async function loadPickerUsers() {
  if (!canPick.value) return
  const version = ++pickerGeneration, actor = app.authenticatedUser?.id, revision = app.profileRevision
  pickerLoading.value = true;pickerError.value = '';pickerUsers.value = []
  try {
    const token = getAccessToken(), data = await outboundApi.pickers()
    if (!pickerMounted || version !== pickerGeneration || actor !== app.authenticatedUser?.id || revision !== app.profileRevision || token !== getAccessToken() || !canPick.value) return
    pickerUsers.value = data.items.map((u: any) => ({ id: u.id, name: u.name, workstation: u.workstation, label: formatPickerLabel(u.name, u.workstation) }))
    if (!pickerUsers.value.some(u => u.id === assignPickerId.value)) assignPickerId.value = null
    if (!pickerUsers.value.length) pickerError.value = '暂无启用且具有拣货权限的仓库人员，请联系管理员核对岗位权限'
  } catch (e) {
    if (pickerMounted && version === pickerGeneration) { pickerError.value = userFacingError(e);assignPickerId.value = null }
  } finally { if (pickerMounted && version === pickerGeneration) pickerLoading.value = false }
}

function formatPickerLabel(name?: string | null, workstation?: string | null) {
  const display = String(name || '').trim()
  const station = String(workstation || '').trim()
  if (!display && !station) return ''
  return station ? `${station} · ${display || '—'}` : display
}

const LOGISTICS_PRODUCTS = ['CPT', 'JHB', 'CPT-JHB', 'FBA-TRANSIT', 'LOCAL']
const CARRIERS = ['本地车队', 'DHL', 'FedEx', '自提', 'Other']
const PLATFORMS = ['Takealot', 'Amazon', 'Shein', 'Other']
const APPOINTMENT_STATUSES = [
  { value: 'none', label: '未预约' },
  { value: 'pending', label: '待预约' },
  { value: 'scheduled', label: '已预约' },
  { value: 'completed', label: '预约完成' },
]

const STATUS_MAP: Record<string, { label: string; tag: string }> = {
  pending_pick: { label: '待拣货', tag: 'warning' },
  picking: { label: '拣货中', tag: 'warning' },
  pending_relabel: { label: '待换标', tag: 'warning' },
  picked: { label: '待复核', tag: 'info' },
  reviewing: { label: '复核中', tag: 'info' },
  packed: { label: '待发运', tag: 'success' },
  shipped: { label: '已发运', tag: 'info' },
  delivered: { label: '已送达', tag: 'success' },
  partial_delivered: { label: '部分签收', tag: 'warning' },
  delivery_failed: { label: '派送失败', tag: 'danger' },
  exception: { label: '异常', tag: 'danger' },
  cancelled: { label: '已取消', tag: 'info' },
}

const filterTabs = computed(() => [
  { value: 'pending_pick' as const, label: '待拣货', count: statusCounts.value.pending_pick },
  { value: 'picking' as const, label: '拣货中', count: statusCounts.value.picking },
  { value: 'pending_relabel' as const, label: '待换标', count: statusCounts.value.pending_relabel },
  { value: 'picked' as const, label: '待复核', count: statusCounts.value.picked },
  { value: 'reviewing' as const, label: '复核中', count: statusCounts.value.reviewing },
  { value: 'packed' as const, label: '待发运', count: statusCounts.value.packed },
  { value: 'shipped' as const, label: '已发货', count: statusCounts.value.shipped },
  { value: 'delivered' as const, label: '已送达', count: statusCounts.value.delivered },
  { value: 'partial_delivered' as const, label: '部分签收', count: statusCounts.value.partial_delivered },
  { value: 'delivery_failed' as const, label: '派送失败', count: statusCounts.value.delivery_failed },
  { value: 'exception' as const, label: '异常', count: statusCounts.value.exception },
  { value: 'cancelled' as const, label: '已作废', count: statusCounts.value.cancelled },
  { value: 'problem' as const, label: '问题件', count: statusCounts.value.problem },
  { value: 'all' as const, label: '全部', count: statusCounts.value.all },
])

function cargoTypeLabel(row: any) {
  return row.cargoTypeLabel || row.cargoType || '—'
}

function lotSummary(row: any) {
  const allocs = Array.isArray(row?.pickAllocations) ? row.pickAllocations : []
  if (!allocs.length) return '—'
  return allocs
    .map((a: any) => {
      const lot = a.inboundNo || a.batchNo || '期初'
      const cost = a.unitCostRmb != null ? ` ¥${Number(a.unitCostRmb).toFixed(2)}` : ''
      return `${lot}×${a.qty}${cost}`
    })
    .join('；')
}

function customerLabel(row: any) {
  if (row.customerCode && row.customerName && row.customerName !== '—') {
    return `${row.customerCode} · ${row.customerName}`
  }
  return row.customerName || row.customerCode || '—'
}

function handleRowCommand(command: string, row: any) {
  if (command.startsWith('downloadAtt:')) {
    const attId = Number(command.slice('downloadAtt:'.length))
    void downloadAttachmentById(row, attId)
    return
  }
  switch (command) {
    case 'detail':
      void openDetail(row)
      break
    case 'labels':
      downloadRowLabels(row)
      break
    case 'assignPicker':
      openAssignPicker(row)
      break
    case 'relabel':
      openRelabel(row)
      break
    case 'downloadPick':
      downloadPickList(row)
      break
    case 'pick':
      openPick(row)
      break
    case 'pack':
      openPack(row)
      break
    case 'syncShipment':
    case 'ship':
      openShip(row)
      break
    case 'verifyPayment':
      openVerifyPayment(row)
      break
    case 'deliver':
      openDeliver(row, 'delivered')
      break
    case 'partialDeliver':
      openDeliver(row, 'partial_delivered')
      break
    case 'deliveryFailed':
      openDeliver(row, 'delivery_failed')
      break
    case 'uploadPod':
      openPodUpload(row)
      break
    case 'problem':
      openProblem(row)
      break
    case 'exception':
      openException(row)
      break
    case 'clearProblem':
      clearProblemMark(row)
      break
    case 'clearException':
      clearException(row)
      break
    case 'returnPendingPick':
      void returnToPendingPick(row)
      break
    case 'cancel':
      doCancel(row)
      break
    case 'reissue':
      void doReissue(row)
      break
    case 'downloadCpt':
      void downloadAttachment(row)
      break
    case 'downloadPod':
      void downloadPodAttachment(row)
      break
    default:
      break
  }
}

function clearFilterValues() {
  searchQ.value = ''
  filterCustomer.value = ''
  filterDest.value = 'all'
  filterSku.value = ''
  filterLogisticsProduct.value = 'all'
  filterPicker.value = ''
  filterNeedsRelabel.value = 'all'
  filterIsProblem.value = 'all'
  filterPlatform.value = 'all'
  filterAppointment.value = 'all'
  dateRange.value = null
  appointmentDateRange.value = null
  page.value = 1
}

function resetFilters() {
  clearFilterValues()
  reloadAll()
}

onMounted(async () => {
  loadShipPending()
  loadPickPending()
  loadPackPending()
  loadAssignmentPending()
  window.addEventListener('storage', onPickStorage)
  await loadTakealotDestConfig()
  const q = String(route.query.q || '').trim()
  if (q) searchQ.value = q
  try {
    const cRes = await customerApi.list({ pageSize: 500 })
    customers.value = (cRes.items || []).map((c: any) => ({
      id: c.id,
      code: c.customerCode || '',
      name: c.customerName || c.customerCode || '',
    }))
  } catch {
    customers.value = []
  }
  if (canPick.value) await loadPickerUsers()
  await reloadAll()
})

const canCreate = computed(() => app.hasPerm('outbound.create'))
const canRelabel = computed(() => app.hasPerm('outbound.relabel'))
const canPick = computed(() => app.hasPerm('outbound.pick'))
const canPack = computed(() => app.hasPerm('outbound.pack'))
const canShip = computed(() => app.hasPerm('outbound.ship'))
const canExport = computed(() => app.hasPerm('outbound.export'))
const canVerifyPayment = computed(() => app.hasPerm('billing.manual'))
const relabelLabelSummary = computed(() => buildOutboundLabelSummary(relabelOrder.value))
const relabelUsesPlatformUnitLabels = computed(() =>
  relabelLabelSummary.value.isTakealot && relabelLabelSummary.value.hasLabelMetadata,
)

const assignableSelected = computed(() =>
  selectedRows.value.filter((r) => r.status === 'pending_pick'),
)

const printablePickOrders = computed(() => {
  if (selectedRows.value.length) {
    return selectedRows.value.filter((r) => r.status === 'picking')
  }
  return orders.value.filter((r) => r.status === 'picking')
})

function rowActionAttachments(row: any) {
  const atts = row.attachments?.length
    ? row.attachments
    : row.attachmentName && row.attachmentDownloadable
      ? [{ id: 0, fileName: row.attachmentName, fileType: 'other', downloadable: true }]
      : []
  return downloadableOutboundSourceAttachments(atts)
}

function attachmentActionLabel(att: any) {
  if (att.fileType === 'outerLabel') return '外箱标'
  if (att.fileType === 'skuLabel') return 'SKU标签'
  if (att.fileType === 'pod') return 'POD签收单'
  if (att.fileType === 'deliveryList') return '发货清单'
  if (att.fileType === 'appointment') return /^Stickers_/i.test(att.fileName || '') ? 'TFS面单' : '预约单'
  return '附件'
}

type RowAction = { key: string; command: string; label: string; divided?: boolean }

function rowHasArchivableLabels(row: any) {
  const summary = buildOutboundLabelSummary(row)
  if (summary.lines.some((line) => line.printable)) return true
  return (row.attachments || []).some(
    (att: any) => ['skuLabel', 'outerLabel'].includes(att.fileType) && att.downloadable !== false,
  )
}

const detailCustomerRemark = computed(() => {
  const remark = detailOrder.value?.customerRemark ?? detailOrder.value?.remark
  return String(remark || '').trim() || '—'
})

const detailAttachments = computed(() =>
  (detailOrder.value?.attachments || []).filter(isOutboundSourceAttachment),
)

function appendDetailCommand(cmds: RowAction[]) {
  cmds.unshift({ key: 'detail', command: 'detail', label: '查看详情' })
}

function appendAttachmentCommands(cmds: RowAction[], row: any) {
  rowActionAttachments(row).forEach((att: any, index: number) => {
    const isPod = att.fileType === 'pod'
    const hasAttachmentId = Number.isFinite(att.id) && att.id > 0
    cmds.push({
      key: isPod ? `downloadPod-${index}` : (hasAttachmentId ? `att-${att.id}-${index}` : `att-${att.fileName || att.fileType || 'file'}-${index}`),
      command: isPod ? 'downloadPod' : (hasAttachmentId ? `downloadAtt:${att.id}` : 'downloadCpt'),
      label: `下载${attachmentActionLabel(att)} · ${att.fileName || '附件'}`,
    })
  })
}

function rowCommands(row: any): RowAction[] {
  const cmds: RowAction[] = []
  const status = row.status

  if (status === 'cancelled') {
    appendDetailCommand(cmds)
    if (canCreate.value) cmds.push({ key: 'reissue', command: 'reissue', label: '重新出库' })
    if (rowHasArchivableLabels(row)) {
      cmds.push({ key: 'labels', command: 'labels', label: '下载标签' })
    }
    appendAttachmentCommands(cmds, row)
    return cmds
  }

  appendDetailCommand(cmds)

  if (status === 'pending_relabel') {
    cmds.push({ key: 'labels', command: 'labels', label: '下载标签' })
    if (canRelabel.value) cmds.push({ key: 'relabel', command: 'relabel', label: '扫码换标' })
  }
  if (status === 'pending_pick' && canPick.value) {
    cmds.push({ key: 'assignPicker', command: 'assignPicker', label: '分配拣货员' })
  }
  if (status === 'picking' && canPick.value) {
    cmds.push({ key: 'assignPicker', command: 'assignPicker', label: '重新分配拣货员' })
    cmds.push({ key: 'downloadPick', command: 'downloadPick', label: '下载拣货清单' })
    cmds.push({ key: 'pick', command: 'pick', label: '完成拣货' })
  }
  if (canPick.value && (status === 'picked' || (status === 'pending_relabel' && row.pickedAt && !row.reviewedAt))) {
    cmds.push({ key: 'returnPendingPick', command: 'returnPendingPick', label: '返回未拣货' })
  }
  if (['picked', 'reviewing'].includes(status) && canPack.value) {
    cmds.push({ key: 'pack', command: 'pack', label: '复核打包' })
  }
  if (['shipped', 'delivered', 'partial_delivered', 'delivery_failed'].includes(status) && canShip.value) cmds.push({ key: 'syncShipment', command: 'syncShipment', label: '核对发运同步' })
  if (['shipped', 'delivered', 'partial_delivered', 'delivery_failed', 'exception'].includes(status) && canVerifyPayment.value) cmds.push({ key: 'verifyPayment', command: 'verifyPayment', label: '核对补记支付凭据' })
  if (status === 'packed' && canShip.value) {
    cmds.push({ key: 'ship', command: 'ship', label: '发运' })
  }
  if (['shipped', 'partial_delivered', 'delivery_failed'].includes(status) && canShip.value) {
    if (status !== 'delivered') cmds.push({ key: 'deliver', command: 'deliver', label: status === 'partial_delivered' ? '确认全部签收' : '确认送达' })
    if (status !== 'partial_delivered') cmds.push({ key: 'partialDeliver', command: 'partialDeliver', label: '部分签收' })
    if (status !== 'delivery_failed') cmds.push({ key: 'deliveryFailed', command: 'deliveryFailed', label: '派送失败' })
  }
  if (['delivered', 'partial_delivered'].includes(status) && canCreate.value && !rowHasPod(row)) {
    cmds.push({ key: 'uploadPod', command: 'uploadPod', label: '上传POD签收单' })
  }
  appendAttachmentCommands(cmds, row)

  if (canCreate.value && !['cancelled', 'shipped', 'delivered', 'partial_delivered', 'delivery_failed'].includes(status)) {
    cmds.push({
      key: 'problem',
      command: 'problem',
      label: '标记问题件',
      divided: cmds.length > 0,
    })
  }
  if (canCreate.value && status !== 'exception' && !['cancelled', 'shipped', 'delivered', 'partial_delivered', 'delivery_failed'].includes(status)) {
    cmds.push({ key: 'exception', command: 'exception', label: '标记异常（暂停流程）' })
  }
  if (canCreate.value && row.isProblem && status !== 'cancelled') {
    cmds.push({ key: 'clearProblem', command: 'clearProblem', label: '解除问题件' })
  }
  if (canCreate.value && status === 'exception') {
    cmds.push({ key: 'clearException', command: 'clearException', label: '解除异常' })
  }
  if (canCreate.value && !['shipped', 'delivered', 'partial_delivered', 'delivery_failed', 'cancelled'].includes(status)) {
    cmds.push({ key: 'cancel', command: 'cancel', label: '取消出库单' })
  }

  return cmds
}

const detailWorkCommand = computed(() => {
  const row = detailOrder.value
  if (detailLoading.value || !row) return undefined
  return rowCommands(row).find(({ command }) =>
    ['pick', 'relabel', 'pack', 'ship'].includes(command) ||
    (command === 'assignPicker' && row.status === 'pending_pick'),
  )
})

function continueFromDetail() {
  const action = detailWorkCommand.value
  const row = detailOrder.value
  if (!action || !row) return
  detailVisible.value = false
  handleRowCommand(action.command, row)
}

function handleSelectionChange(rows: any[]) {
  selectedRows.value = rows
}

async function openDetail(row: any) {
  if (!row?.id) return
  detailVisible.value = true
  detailLoading.value = true
  detailOrder.value = null
  try {
    detailOrder.value = await outboundApi.detail(row.id)
  } catch (err: any) {
    ElMessage.error(userFacingError(displaySkuText(err?.message || '加载出库详情失败')))
    detailVisible.value = false
  } finally {
    detailLoading.value = false
  }
}

async function downloadAttachment(row: any) {
  try {
    const { blob, fileName } = await outboundApi.downloadAttachment(row.id)
    triggerBrowserDownload(blob, fileName || row.attachmentName || 'cpt-attachment')
  } catch (err: any) {
    ElMessage.error(userFacingError(displaySkuText(err.message || '下载失败')))
  }
}

async function downloadAttachmentById(row: any, attachmentId: number) {
  if (!Number.isFinite(attachmentId) || attachmentId <= 0) {
    ElMessage.error('附件信息无效，请刷新列表后重试')
    return
  }
  try {
    const { blob, fileName } = await outboundApi.downloadAttachmentById(row.id, attachmentId)
    triggerBrowserDownload(blob, fileName || 'attachment')
  } catch (err: any) {
    ElMessage.error(userFacingError(displaySkuText(err.message || '下载失败')))
  }
}

async function downloadPodAttachment(row: any) {
  if (!row?.id) {
    ElMessage.warning('出库单信息不完整')
    return
  }
  try {
    const { blob, fileName } = await outboundApi.downloadPod(row.id)
    if (!blob?.size) throw new Error('POD 签收单文件为空')
    const name = fileName || `${row.outboundNo || 'outbound'}-pod.pdf`
    triggerBrowserDownload(blob, name)
    ElMessage.success('POD 签收单下载已开始')
  } catch (err: any) {
    ElMessage.error(userFacingError(displaySkuText(err.message || '下载 POD 签收单失败')))
  }
}

async function downloadRowLabels(row: any) {
  try {
    const { blob, fileName } = await outboundApi.downloadSkuLabels(row.id)
    triggerBrowserDownload(blob, fileName || `${row.outboundNo || 'outbound'}-labels.pdf`)
  } catch (err: any) {
    ElMessage.error(userFacingError(displaySkuText(err.message || '下载标签失败')))
  }
}

async function printOutboundLabels(
  order: any,
  action: OutboundLabelAction,
  sku?: string,
  unitIndex?: number,
) {
  if (!order?.id) {
    ElMessage.error('出库单信息不完整，无法打印')
    return
  }

  const summary = buildOutboundLabelSummary(order)
  const line = sku
    ? summary.lines.find(item => item.internalSku.toLowerCase() === sku.toLowerCase())
    : undefined

  if (!summary.isTakealot) {
    ElMessage.info('无平台商品标签')
    return
  }
  if (action === 'order' && !summary.allPrintable) {
    ElMessage.warning('全部 SKU 的标签张数与应贴数量一致后才能打印整单')
    return
  }
  if (action !== 'order' && !line?.printable) {
    ElMessage.warning(displaySkuText(`${sku || '此 SKU'} 的标签尚未准备完整`))
    return
  }
  if (action === 'unit' && (unitIndex === undefined || !line?.unitIndices.includes(unitIndex))) {
    ElMessage.warning('该单件标签不存在，请刷新出库单后重试')
    return
  }

  const actionKey = outboundLabelActionKey(order.id, action, sku, unitIndex)
  if (labelActionLoading[actionKey]) return

  const printWindow = window.open('', '_blank')
  if (!printWindow) {
    ElMessage.error('无法打开打印窗口，请允许浏览器弹窗后重试')
    return
  }

  printWindow.document.title = '正在加载商品标签'
  printWindow.document.body.textContent = '正在加载已裁切的商品标签 PDF…'
  labelActionLoading[actionKey] = true

  try {
    const result = action === 'order'
      ? await outboundApi.downloadSkuLabels(order.id)
      : action === 'sku'
        ? await outboundApi.downloadSkuLabelsBySku(order.id, sku!)
        : await outboundApi.downloadSkuLabelUnit(order.id, sku!, unitIndex!)

    if (!result.blob?.size) throw new Error('标签 PDF 内容为空')

    const blobUrl = URL.createObjectURL(result.blob)
    printWindow.addEventListener('load', () => {
      try {
        printWindow.focus()
        printWindow.print()
      } catch {
        // 浏览器 PDF 查看器仍会保留手动打印入口
      }
    }, { once: true })
    printWindow.location.replace(blobUrl)
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 5 * 60 * 1000)
    ElMessage.success('标签 PDF 已打开；若未自动弹出打印框，请使用浏览器打印')
  } catch (err: any) {
    if (!printWindow.closed) printWindow.close()
    ElMessage.error(userFacingError(displaySkuText(err?.message || '打开标签 PDF 失败')))
  } finally {
    delete labelActionLoading[actionKey]
  }
}

function printOrderLabels(order: any) {
  return printOutboundLabels(order, 'order')
}

function printSkuLabels(order: any, line: OutboundLabelLine) {
  return printOutboundLabels(order, 'sku', line.internalSku)
}

function printUnitLabel(order: any, line: OutboundLabelLine, unitIndex: number) {
  return printOutboundLabels(order, 'unit', line.internalSku, unitIndex)
}

async function openRelabel(row: any) {
  if (!canRelabel.value) return
  try {
    const detail = await outboundApi.detail(row.id)
    if (detail.status !== 'pending_relabel') throw new Error('当前单据已离开待换标，请刷新列表')
    relabelOrder.value = detail
    relabelLines.value = (detail.items || [])
      .filter((item: any) => item.needsRelabel !== false)
      .map((item: any) => ({
        id: item.id,
        sku: item.sku,
        productName: item.productName || '',
        scannedBarcode: item.oldBarcode || '',
        newBarcode: item.newBarcode || '',
      }))
    relabelVisible.value = true
  } catch (e: any) {
    ElMessage.error(userFacingError(displaySkuText(e?.message || '加载换标明细失败')))
  }
}

async function submitRelabel(allowSkipScan = false) {
  if (!relabelOrder.value || !canRelabel.value) return
  const usesPlatformUnitLabels = relabelUsesPlatformUnitLabels.value
  if (usesPlatformUnitLabels && !relabelLabelSummary.value.allPrintable) {
    ElMessage.warning('全部 SKU 的标签张数与应贴数量一致后才能确认贴标')
    return
  }
  const skipScan = allowSkipScan || usesPlatformUnitLabels
  if (!skipScan) {
    for (const line of relabelLines.value) {
      if (!line.scannedBarcode?.trim()) {
        ElMessage.warning(displaySkuText(`请扫描 ${displaySku(line)} 的旧条码`))
        return
      }
    }
  }
  const order = relabelOrder.value
  await withAction(async () => {
    const result = await outboundApi.confirmRelabel(order.id, {
      allowSkipScan: skipScan,
      items: skipScan
        ? undefined
        : relabelLines.value.map((l) => ({
            id: l.id,
            scannedBarcode: l.scannedBarcode.trim(),
            newBarcode: l.newBarcode.trim() || undefined,
          })),
    })
    relabelVisible.value = false
    const nextStatus = result.status
    const nextLabel = STATUS_MAP[nextStatus]?.label
    ElMessage.success(`${order.outboundNo} 换标已确认${nextLabel ? `，当前状态为${nextLabel}` : ''}`)
    await showCurrentOutbound(order.outboundNo, nextStatus)
  })
}

function openPick(row: any) {
  pickOrder.value = row
  pickVisible.value = true
}

async function showCurrentOutbound(outboundNo: string, currentStatus?: string) {
  clearFilterValues()
  filterStatus.value = filterTabs.value.find(tab => tab.value === currentStatus)?.value || 'all'
  searchQ.value = outboundNo
  selectedRows.value = []
  await reloadAll()
}

async function onPickSuccess(currentStatus: string) {
  loadPickPending()
  await showCurrentOutbound(pickOrder.value?.outboundNo || '', currentStatus)
}

async function downloadPickList(row: any) {
  if (!canPick.value && !canExport.value) return
  try {
    const { blob, fileName } = await outboundApi.downloadPickList(row.id)
    triggerBrowserDownload(blob, fileName)
  } catch (err: any) {
    ElMessage.error(userFacingError(displaySkuText(err.message || '下载拣货清单失败')))
  }
}

function openShip(row: any) {
  shipOrder.value = row
  shipVisible.value = true
}

async function onShipSuccess() {
  const outboundNo = shipOrder.value?.outboundNo || ''
  loadShipPending()
  clearFilterValues()
  filterStatus.value = 'all'
  searchQ.value = outboundNo
  selectedRows.value = []
  await reloadAll()
}

function openPack(row: any) { packOrder.value = row;packVisible.value = true }
async function onPackSuccess(currentStatus: string) {
  loadPackPending()
  await showCurrentOutbound(packOrder.value?.outboundNo || '', currentStatus)
}

async function onPackPending() {
  loadPackPending()
  await showCurrentOutbound(packOrder.value?.outboundNo || '')
}

function rowHasPod(row: any) {
  return !!(row.podCode || (row.attachments || []).some((a: any) => a.fileType === 'pod'))
}

async function readFileAsBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  let binary = ''
  const bytes = new Uint8Array(buf)
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

const verifyPaymentVisible = ref(false)
const verifyPaymentRow = ref<any>(null)
const verifyPaymentBusy = ref(false)
const verifyPaymentFeedback = ref('')
const verifyPaymentForm = ref<{ reason: string; confirmedTotal: number | null }>({ reason: '', confirmedTotal: null })

function openVerifyPayment(row: any) {
  if (!canVerifyPayment.value) return
  verifyPaymentRow.value = row
  verifyPaymentForm.value = { reason: '', confirmedTotal: null }
  verifyPaymentFeedback.value = ''
  verifyPaymentVisible.value = true
}

async function submitVerifyPayment() {
  const row = verifyPaymentRow.value
  if (!row || verifyPaymentBusy.value) return
  const reason = verifyPaymentForm.value.reason.trim()
  if (reason.length < 2 || reason.length > 500) {
    verifyPaymentFeedback.value = '请填写 2 至 500 字的核对说明'
    return
  }
  const total = Number(verifyPaymentForm.value.confirmedTotal)
  if (!Number.isFinite(total) || total < 0) {
    verifyPaymentFeedback.value = '请按原发运扣款记录填写核对实扣合计金额'
    return
  }
  verifyPaymentBusy.value = true
  verifyPaymentFeedback.value = ''
  try {
    const result = await outboundApi.verifyPaymentEvidence(row.id, {
      clientRequestId: (globalThis.crypto?.randomUUID?.() || `${Date.now()}-verify-${Math.random().toString(16).slice(2)}`),
      reason,
      confirmedTotal: total,
    })
    verifyPaymentVisible.value = false
    ElMessage.success(result?.message || `出库单 ${row.outboundNo} 支付凭据已补记，本次未改余额、未重复扣款`)
    await reloadAll()
  } catch (error) {
    verifyPaymentFeedback.value = userFacingError(error)
  } finally {
    verifyPaymentBusy.value = false
  }
}

async function openDeliver(row: any, outcome: 'delivered' | 'partial_delivered' | 'delivery_failed' = 'delivered') {
  if (!canShip.value) return
  const copy = {
    delivered: {
      title: '确认送达',
      confirm: `确认出库单 ${row.outboundNo} 已全部送达平台仓？\n送达后请上传 POD 签收单文件（无需扫描 POD 码）。`,
      success: `${row.outboundNo} 已确认送达`,
      askPod: true,
    },
    partial_delivered: {
      title: '部分签收',
      confirm: `确认出库单 ${row.outboundNo} 仅为部分签收？\n便于后续跟踪未签收件数，可稍后补传 POD。`,
      success: `${row.outboundNo} 已标记部分签收`,
      askPod: true,
    },
    delivery_failed: {
      title: '派送失败',
      confirm: `确认出库单 ${row.outboundNo} 派送失败？\n该单将进入派送失败节点，OMS 物流异常 Tab 可同步查看。`,
      success: `${row.outboundNo} 已标记派送失败`,
      askPod: false,
    },
  }[outcome]
  try {
    await erpConfirm(copy.confirm, copy.title, {
      confirmButtonText: copy.title,
      cancelButtonText: '取消',
      type: outcome === 'delivery_failed' ? 'warning' : 'info',
    })
  } catch {
    return
  }
  await withAction(async () => {
    await outboundApi.deliver(row.id, { outcome })
    if (copy.askPod) {
      deliverOrder.value = row
      deliverPodFile.value = null
      podUploadVisible.value = true
    }
    await reloadAll()
  }, copy.success)
}

function openPodUpload(row: any) {
  if (!canCreate.value) return
  deliverOrder.value = row
  deliverPodFile.value = null
  podUploadVisible.value = true
}

function onPodFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  deliverPodFile.value = input.files?.[0] ?? null
}

async function submitPodUpload() {
  if (!deliverOrder.value) {
    podUploadVisible.value = false
    return
  }
  if (!deliverPodFile.value) {
    ElMessage.warning('请选择 POD 签收单文件')
    return
  }
  const file = deliverPodFile.value
  await withAction(async () => {
    await outboundApi.uploadAttachment(deliverOrder.value.id, {
      fileName: file.name,
      contentBase64: await readFileAsBase64(file),
      fileType: 'pod',
    })
    podUploadVisible.value = false
    deliverPodFile.value = null
    if (podFileInputRef.value) podFileInputRef.value.value = ''
    await reloadAll()
  }, `${deliverOrder.value.outboundNo} POD 已上传`)
}

function skipPodUpload() {
  podUploadVisible.value = false
  deliverPodFile.value = null
  if (podFileInputRef.value) podFileInputRef.value.value = ''
}

function openAssignPicker(row?: any) {
  if (!canPick.value || assigning.value) return
  loadAssignmentPending();assignmentError.value = ''
  if (assignmentStorageError.value) { ElMessage.error(assignmentStorageError.value);return }
  if (assignmentPending.value) { assignVisible.value = true;return }
  const rows = row ? [row] : assignableSelected.value
  const reassigning = row?.status === 'picking'
  const ids = rows.filter((r) => r.status === (reassigning ? 'picking' : 'pending_pick')).map((r) => r.id)
  if (!ids.length) {
    ElMessage.warning(row ? '仅待拣货或拣货中状态可分配拣货员' : '请勾选待拣货的出库单')
    return
  }
  assignmentOrders.value = rows.filter(r => ids.includes(r.id)).map(r => ({ id: r.id, outboundNo: r.outboundNo, status: r.status, pickerId: r.pickerId || null }))
  assignTargetIds.value = ids
  reassigningPicker.value = reassigning
  assignPickerId.value = reassigning ? row.pickerId ?? null : null
  assignVisible.value = true
  void loadPickerUsers()
}

async function submitAssignPicker(mode: 'retry' | 'check' | 'cancel' = 'retry') {
  if (!canPick.value || assigning.value || assignmentStorageError.value || (!assignmentPending.value && (pickerLoading.value || pickerError.value))) return
  const version = assignmentGeneration, expected = assignmentPending.value?.payload.clientRequestId
  const actor = Number(app.authenticatedUser?.id), revision = app.profileRevision
  let token: string
  try { token = getAccessToken() } catch { assignmentError.value = '无法读取登录信息，请恢复浏览器存储后重试';return }
  const guard = () => {
    if (!pickerMounted || !assignVisible.value || version !== assignmentGeneration || !canPick.value || !token || token !== getAccessToken() || actor !== Number(app.authenticatedUser?.id) || revision !== app.profileRevision) throw new Error('账号、权限或页面已变化，请返回原账号核对已保存的分配请求')
  }
  assigning.value = true;assignmentError.value = ''
  try {
    await withAssignmentLock(actor, async () => {
      guard();loadAssignmentPending()
      if (assignmentStorageError.value) throw new Error(assignmentStorageError.value)
      if (expected && assignmentPending.value?.payload.clientRequestId !== expected) throw new Error('原分配请求已由其它页面核对，请返回列表重新读取')
      if (!assignmentPending.value) {
        if (mode !== 'retry') throw new Error('本机原分配请求已变化，请返回列表重新读取')
        const picker = pickerUsers.value.find(u => u.id === assignPickerId.value)
        if (!picker || !assignmentOrders.value.length) throw new Error('请选择原批次和有效候选拣货员')
        const attempt: AssignmentAttempt = { pickerName: picker.label, orderNos: assignmentOrders.value.map(r => r.outboundNo),
          payload: { clientRequestId: crypto.randomUUID(), ids: assignmentOrders.value.map(r => r.id), pickerId: picker.id,
            expectedOrders: assignmentOrders.value.map(r => ({ id: r.id, status: r.status, pickerId: r.pickerId })) } }
        saveAssignment(localStorage, actor, attempt);loadAssignmentPending()
      }
      const original = assignmentPending.value!, result = await operateAssignment(outboundApi, localStorage, actor, original, mode, guard)
      guard();loadAssignmentPending()
      if (result.outcome === 'unknown') { assignmentError.value = '尚未查到原分配结果，可重试原批次或取消原请求。请勿另建分配操作。';return }
      ElMessage.success(result.outcome === 'confirmed' ? '原分配已完成，请查看原单当前拣货员' : '原分配请求已取消，已完成的其它分配保持原结果')
      assignVisible.value = false;selectedRows.value = [];assignTargetIds.value = [];assignmentOrders.value = []
      clearFilterValues();filterStatus.value = 'all';searchQ.value = original.orderNos.length === 1 ? original.orderNos[0]! : '';await reloadAll()
    })
  } catch (e) {
    if (pickerMounted && version === assignmentGeneration) { assignmentError.value = userFacingError(e);loadAssignmentPending() }
  } finally { assigning.value = false }
}

function openProblem(row: any) {
  problemOrder.value = row
  problemType.value = row.problemType || ''
  problemRemark.value = row.problemRemark || ''
  problemVisible.value = true
}

function openException(row: any) {
  exceptionOrder.value = row
  exceptionType.value = row.exceptionType || ''
  exceptionRemark.value = row.problemRemark || ''
  exceptionVisible.value = true
}

async function submitProblem() {
  if (!problemOrder.value || !canCreate.value) return
  if (!problemType.value) { ElMessage.warning('请选择拣货问题类型'); return }
  const outboundNo = problemOrder.value.outboundNo
  const ok = await withAction(async () => {
    await outboundApi.setProblem(problemOrder.value.id, {
      markType: 'problem',
      problemType: problemType.value,
      problemRemark: problemRemark.value.trim() || undefined,
    })
    problemVisible.value = false
    filterStatus.value = 'problem'
    await reloadAll()
  }, `${outboundNo} 已标记为问题件（流程可继续）`)
  if (ok) page.value = 1
}

async function submitException() {
  if (!exceptionOrder.value || !canCreate.value) return
  if (!exceptionType.value) { ElMessage.warning('请选择订单异常类型'); return }
  const outboundNo = exceptionOrder.value.outboundNo
  const ok = await withAction(async () => {
    await outboundApi.setProblem(exceptionOrder.value.id, {
      markType: 'exception',
      exceptionType: exceptionType.value,
      problemRemark: exceptionRemark.value.trim() || undefined,
    })
    exceptionVisible.value = false
    filterStatus.value = 'exception'
    await reloadAll()
  }, `${outboundNo} 已标记异常（流程已暂停）`)
  if (ok) page.value = 1
}

async function clearProblemMark(row: any) {
  if (!canCreate.value) return
  await withAction(async () => {
    await outboundApi.setProblem(row.id, { markType: 'clear_problem' })
    await reloadAll()
  }, `${row.outboundNo} 已解除问题件标记`)
}

async function clearException(row: any) {
  if (!canCreate.value) return
  const restoreLabel = STATUS_MAP[row.exceptionFromStatus]?.label || row.exceptionFromStatus || '待拣货'
  await withAction(async () => {
    await outboundApi.setProblem(row.id, { markType: 'clear_exception' })
    await reloadAll()
  }, `${row.outboundNo} 已解除异常，恢复为「${restoreLabel}」`)
}

const exportBusy = ref(false)
const exportError = ref('')
const failedExport = ref<ReturnType<typeof buildQueryParams> | null>(null)
const exportScope = () => app.authenticatedUser && getAccessToken() && canExport.value
  ? JSON.stringify([app.authenticatedUser.id, getAccessToken(), [...app.currentPermSet].sort()]) : null
let exportVersion = 0
watch(exportScope, () => {
  ++exportVersion
  exportBusy.value = false
  exportError.value = ''
  failedExport.value = null
}, { flush: 'sync' })
onBeforeUnmount(() => { ++exportVersion })

async function doExport(params = buildQueryParams()) {
  if (exportBusy.value) return
  const scope = exportScope()
  if (!scope) return
  const version = ++exportVersion
  const active = () => version === exportVersion && scope === exportScope()
  const original = { ...params }
  exportBusy.value = true
  exportError.value = ''
  failedExport.value = null
  try {
    const { blob, fileName } = await outboundApi.exportCsv(original)
    if (!active()) return
    triggerBrowserDownload(blob, fileName || 'outbound-export.csv')
    ElMessage.success('已下载出库 CSV')
  } catch (err: any) {
    if (!active()) return
    failedExport.value = original
    exportError.value = `出库 CSV 下载失败，可按原筛选重试。${userFacingError(displaySkuText(err?.message || '导出失败'))}`
  } finally { if (active()) exportBusy.value = false }
}

async function printPickList() {
  const rows = printablePickOrders.value
  if (!rows.length) {
    ElMessage.warning('没有可打印的拣货中出库单')
    return
  }
  const win = window.open('', '_blank')
  if (!win) {
    ElMessage.error('无法打开打印窗口，请允许弹窗')
    return
  }
  win.document.body.textContent = '正在准备拣货明细…'
  try {
    const details = []
    for (const row of rows) details.push(await outboundApi.detail(row.id))
    const html = renderPickListHtml(details)
    if (win.closed) return
    win.document.open()
    win.document.write(html)
    win.document.close()
  } catch (err: any) {
    win.close()
    ElMessage.error(userFacingError(err?.message || '获取拣货明细失败，请重试'))
  }
}

async function returnToPendingPick(row: any) {
  if (!canPick.value) return
  await withAction(async () => {
    await erpConfirm('返回后将回补原拣货库位库存、清空拣货信息，需要重新分配并拣货。请确认货物已放回原库位。', '返回未拣货')
    await outboundApi.returnToPendingPick(row.id)
    await reloadAll()
  }, `${row.outboundNo} 已返回待拣货`)
}

async function doCancel(row: any) {
  if (!canCreate.value) return
  await withAction(async () => {
    await outboundApi.cancel(row.id)
    await reloadAll()
  }, `${row.outboundNo} 已取消，锁定库存已释放`)
}

async function doReissue(row: any) {
  if (!canCreate.value) return
  const confirmed = await erpConfirm(
    `将根据 ${row.outboundNo} 生成新的待拣货单，重新锁定库存，并按原单重新预扣适用费用。是否继续？`,
    '重新出库',
    { confirmButtonText: '重新出库' },
  ).then(() => true, () => false)
  if (!confirmed) return

  await withAction(async () => {
    const result = await outboundApi.reissue(row.id)
    clearFilterValues()
    filterStatus.value = result.alreadyReissued ? 'all' : 'pending_pick'
    searchQ.value = result.outboundNo
    selectedRows.value = []
    await reloadAll()
    ElMessage.success(result.alreadyReissued
      ? `该单已重新出库，新单号 ${result.outboundNo}`
      : `已生成待拣货单 ${result.outboundNo}`)
  })
}

function statusLabel(status: string) {
  return STATUS_MAP[status]?.label || status
}

function statusTag(status: string) {
  const tag = STATUS_MAP[status]?.tag
  return tag || 'info'
}
</script>

<template>
  <div class="outbound-page">
    <el-card v-loading="loading" class="outbound-card">
      <template #header>
        <div class="page-header">
          <div>
            <span class="page-title">出库单管理</span>
            <p class="page-desc">客户在 OMS 预约出库。仓库完成拣货后，需换标的单据先换标，再复核打包和发运。</p>
          </div>
          <el-button size="small" text @click="reloadAll">刷新</el-button>
        </div>
      </template>

      <el-alert v-if="shipStorageError" :title="shipStorageError" type="error" :closable="false" />
      <el-alert v-if="assignmentStorageError" :title="assignmentStorageError" type="error" :closable="false" />
      <el-alert v-if="assignmentPending" type="warning" :closable="false" style="margin-bottom:8px">
        <template #title>原分配批次 {{ assignmentPending.orderNos.join('、') }} 待核对，目标人员 {{ assignmentPending.pickerName }}。请勿另建分配操作。</template>
        <el-button v-if="canPick" size="small" @click="openAssignPicker()">继续核对原分配</el-button>
        <span v-else>请恢复原账号岗位权限后继续核对。</span>
      </el-alert>
      <el-alert v-if="packStorageError" :title="packStorageError" type="error" :closable="false" />
      <el-alert v-for="attempt in packPending" :key="`pack-${attempt.outboundId}`" type="warning" :closable="false" style="margin-bottom:8px">
        <template #title>出库单 {{ attempt.outboundNo }} 还有原复核请求待核对，请勿更换尺寸和重量再次提交。</template>
        <el-button v-if="canPack" size="small" @click="openPack(attempt.order)">继续核对原复核</el-button>
        <span v-else>请恢复原账号岗位权限后继续核对。</span>
      </el-alert>
      <el-alert v-if="pickStorageError" :title="pickStorageError" type="error" :closable="false" />
      <el-alert v-for="attempt in pickPending" :key="`pick-${attempt.outboundId}`" type="warning" :closable="false" style="margin-bottom:8px">
        <template #title>出库单 {{ attempt.outboundNo }} 还有原拣货请求待核对，请勿重新拣货。</template>
        <el-button v-if="canPick" size="small" @click="openPick(attempt.order)">继续核对原拣货</el-button>
        <span v-else>请恢复原账号岗位权限后继续核对。</span>
      </el-alert>
      <el-alert v-for="attempt in shipPending" :key="attempt.outboundId" type="warning" :closable="false" style="margin-bottom:8px">
        <template #title>出库单 {{ attempt.outboundNo }} 还有原发运操作待核对，勿再次发运。</template>
        <el-button v-if="canShip" size="small" @click="openShip(attempt.order)">继续核对原发运</el-button>
        <span v-else>请恢复原账号岗位权限后继续核对。</span>
      </el-alert>
      <div class="filter-card">
        <div class="filter-grid">
          <div class="filter-item filter-item--span2">
            <label>单号</label>
            <el-input
              v-model="searchQ"
              placeholder="出库单号 / PO / 跟踪号"
              clearable
              size="small"
              @keyup.enter="search"
            />
          </div>
          <div class="filter-item">
            <label>客户</label>
            <el-select v-model="filterCustomer" clearable placeholder="全部客户" size="small" style="width:100%" filterable>
              <el-option
                v-for="c in customers"
                :key="c.id"
                :label="c.code ? `${c.code} · ${c.name}` : c.name"
                :value="c.id"
              />
            </el-select>
          </div>
          <div class="filter-item">
            <label>创建时间</label>
            <el-date-picker
              v-model="dateRange"
              type="daterange"
              range-separator="至"
              start-placeholder="开始"
              end-placeholder="结束"
              value-format="YYYY-MM-DD"
              :shortcuts="appointmentDateShortcuts"
              size="small"
              style="width:100%"
            />
          </div>

          <div class="filter-item">
            <label>SKU</label>
            <el-input v-model="filterSku" placeholder="SKU / 客户唛头" clearable size="small" />
          </div>
          <div class="filter-item">
            <label title="Takealot 平台目的仓（静态配置，非 WMS 仓库主数据）">Takealot 目的仓</label>
            <el-select v-model="filterDest" size="small" style="width:100%">
              <el-option
                v-for="opt in destWarehouseOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
          </div>
          <div class="filter-item">
            <label>物流产品</label>
            <el-select v-model="filterLogisticsProduct" size="small" style="width:100%">
              <el-option label="全部" value="all" />
              <el-option v-for="p in LOGISTICS_PRODUCTS" :key="p" :label="p" :value="p" />
            </el-select>
          </div>

          <div class="filter-item">
            <label>拣货员</label>
            <el-select v-model="filterPicker" clearable placeholder="全部" size="small" style="width:100%">
              <el-option v-for="u in pickerUsers" :key="u.id" :label="u.label" :value="u.id" />
            </el-select>
          </div>
          <div class="filter-item">
            <label>换标</label>
            <el-select v-model="filterNeedsRelabel" size="small" style="width:100%">
              <el-option label="全部" value="all" />
              <el-option label="需换标" value="true" />
              <el-option label="不换标" value="false" />
            </el-select>
          </div>

          <div class="filter-item">
            <label>平台</label>
            <el-select v-model="filterPlatform" size="small" style="width:100%">
              <el-option label="全部平台" value="all" />
              <el-option v-for="p in PLATFORMS" :key="p" :label="p" :value="p" />
            </el-select>
          </div>
          <div class="filter-item">
            <label>平台预约</label>
            <el-select v-model="filterAppointment" size="small" style="width:100%">
              <el-option label="全部" value="all" />
              <el-option v-for="a in APPOINTMENT_STATUSES" :key="a.value" :label="a.label" :value="a.value" />
            </el-select>
          </div>
          <div class="filter-item">
            <label>预约日期</label>
            <el-date-picker
              v-model="appointmentDateRange"
              type="daterange"
              range-separator="至"
              start-placeholder="开始"
              end-placeholder="结束"
              value-format="YYYY-MM-DD"
              size="small"
              style="width:100%"
            />
          </div>
          <div class="filter-item">
            <label>问题件</label>
            <el-select v-model="filterIsProblem" size="small" style="width:100%">
              <el-option label="全部" value="all" />
              <el-option label="问题件" value="true" />
              <el-option label="正常" value="false" />
            </el-select>
          </div>
        </div>
        <div class="filter-actions">
          <el-button type="primary" size="small" @click="search">查询</el-button>
          <el-button size="small" @click="resetFilters">重置</el-button>
        </div>
      </div>

      <div class="status-bar">
        <div class="status-tabs">
          <el-radio-group v-model="filterStatus" size="small">
            <el-radio-button v-for="tab in filterTabs" :key="tab.value" :value="tab.value">
              {{ tab.label }}<span class="tab-count">({{ tab.count }})</span>
            </el-radio-button>
          </el-radio-group>
        </div>
        <div class="status-bar-actions">
          <el-button v-if="canExport" size="small" text :loading="exportBusy" @click="doExport()">导出</el-button>
        </div>
      </div>
      <el-alert v-if="exportError && failedExport && canExport" type="error" :title="exportError" :closable="false">
        <el-button size="small" :disabled="exportBusy" @click="doExport(failedExport)">按原筛选重试导出</el-button>
        <el-button size="small" text @click="exportError = ''; failedExport = null">返回列表</el-button>
      </el-alert>

      <div class="table-toolbar">
        <div class="toolbar-left">
          <el-button
            v-if="canPick"
            size="small"
            :disabled="!assignableSelected.length"
            @click="openAssignPicker()"
          >
            分配拣货员
          </el-button>
          <el-button
            v-if="canPick"
            size="small"
            :disabled="!printablePickOrders.length"
            @click="printPickList"
          >
            打印拣货单
          </el-button>
        </div>
      </div>

      <el-table
        :data="orders"
        stripe
        border
        size="small"
        class="outbound-table"
        empty-text="暂无出库单"
        @selection-change="handleSelectionChange"
      >
        <el-table-column type="selection" width="42" fixed="left" />
        <el-table-column label="出库单号" min-width="240" show-overflow-tooltip fixed="left">
          <template #default="{ row }">
            <span class="mono">{{ row.outboundNo }}</span>
          </template>
        </el-table-column>
        <el-table-column label="客户" min-width="140" show-overflow-tooltip>
          <template #default="{ row }">{{ customerLabel(row) }}</template>
        </el-table-column>
        <el-table-column label="目的地" min-width="130" show-overflow-tooltip>
          <template #default="{ row }">{{ row.destination || '—' }}</template>
        </el-table-column>
        <el-table-column label="参考号" min-width="150" show-overflow-tooltip>
          <template #default="{ row }">
            <span class="mono">{{ row.fbaNo || '—' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="物流产品" width="110" show-overflow-tooltip>
          <template #default="{ row }">{{ row.logisticsProduct || '—' }}</template>
        </el-table-column>
        <el-table-column label="箱货类型" min-width="120" show-overflow-tooltip>
          <template #default="{ row }">{{ cargoTypeLabel(row) }}</template>
        </el-table-column>
        <el-table-column label="状态" width="90">
          <template #default="{ row }">
            <el-tag :type="statusTag(row.status) as any" size="small">{{ statusLabel(row.status) }}</el-tag>
            <el-tag v-if="row.isProblem && row.status !== 'exception'" size="small" type="danger" class="problem-tag">
              问题
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="拣货员" min-width="130" show-overflow-tooltip>
          <template #default="{ row }">
            {{ row.pickerId ? formatPickerLabel(row.pickerName, row.pickerWorkstation) : '—' }}
          </template>
        </el-table-column>
        <el-table-column label="操作" width="88" fixed="right" align="center" class-name="outbound-ops-col">
          <template #default="{ row }">
            <template v-if="rowCommands(row).length">
              <el-dropdown
                trigger="click"
                placement="bottom-end"
                popper-class="outbound-row-dropdown"
                @command="(command: string) => handleRowCommand(command, row)"
              >
                <el-button link type="primary" size="small" @click.stop>操作</el-button>
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item
                      v-for="item in rowCommands(row)"
                      :key="item.key"
                      :command="item.command"
                      :divided="item.divided"
                    >
                      {{ item.label }}
                    </el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </template>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
      </el-table>

      <ListPagination v-model:page="page" v-model:page-size="pageSize" :total="listTotal" />
    </el-card>

    <!-- 换标 -->
    <el-dialog
      v-model="relabelVisible"
      :title="`${relabelUsesPlatformUnitLabels ? '平台标签换标' : '扫码换标'} · ${relabelOrder?.outboundNo || ''}`"
      width="min(980px, 94vw)"
    >
      <OutboundLabelPanel
        :detail="relabelOrder"
        :action-loading="labelActionLoading"
        @print-order="printOrderLabels(relabelOrder)"
        @print-sku="(line) => printSkuLabels(relabelOrder, line)"
        @print-unit="(line, unitIndex) => printUnitLabel(relabelOrder, line, unitIndex)"
      />
      <div v-if="!relabelUsesPlatformUnitLabels" class="legacy-relabel">
        <div class="pick-hint">请扫描下列需换标 SKU 的旧条码。新条码或 FNSKU 可选填。</div>
        <el-table :data="relabelLines" size="small" border>
          <el-table-column prop="sku" label="SKU" width="120" :formatter="formatSku" />
          <el-table-column prop="productName" label="品名" min-width="120" show-overflow-tooltip />
          <el-table-column label="扫描旧条码" min-width="160">
            <template #default="{ row }">
              <el-input v-model="row.scannedBarcode" placeholder="扫枪/键盘输入" clearable size="small" />
            </template>
          </el-table-column>
          <el-table-column label="新条码(可选)" min-width="140">
            <template #default="{ row }">
              <el-input v-model="row.newBarcode" placeholder="新标签码" clearable size="small" />
            </template>
          </el-table-column>
        </el-table>
      </div>
      <template #footer>
        <el-button @click="relabelVisible = false">取消</el-button>
        <template v-if="relabelUsesPlatformUnitLabels">
          <el-button
            type="primary"
            :disabled="!relabelLabelSummary.allPrintable"
            @click="submitRelabel(true)"
          >
            确认已完成贴标
          </el-button>
        </template>
        <template v-else>
          <el-button @click="submitRelabel(true)">跳过扫码确认</el-button>
          <el-button type="primary" @click="submitRelabel(false)">确认换标</el-button>
        </template>
      </template>
    </el-dialog>

    <OutboundPickDialog
      v-model="pickVisible"
      :order="pickOrder"
      :can-pick="canPick"
      @success="onPickSuccess"
      @pending="loadPickPending"
    />

    <OutboundPackDialog v-model="packVisible" :order="packOrder" :can-pack="canPack" @success="onPackSuccess" @pending="onPackPending" @progress="onPackPending" />

    <!-- 上传 POD 签收单（确认送达后） -->
    <el-dialog v-model="podUploadVisible" :title="`上传POD签收单 · ${deliverOrder?.outboundNo || ''}`" width="440px">
      <div class="pick-hint">请上传平台仓签收回执（PDF / JPG / PNG），无需扫描或输入 POD 码。</div>
      <input
        ref="podFileInputRef"
        type="file"
        accept=".pdf,.jpg,.jpeg,.png"
        class="pod-file-input"
        @change="onPodFileChange"
      />
      <p v-if="deliverPodFile" class="pod-file-name">{{ deliverPodFile.name }}</p>
      <template #footer>
        <el-button @click="skipPodUpload">稍后上传</el-button>
        <el-button type="primary" :disabled="!deliverPodFile" @click="submitPodUpload">上传签收单</el-button>
      </template>
    </el-dialog>

    <OutboundShipDialog
      v-model="shipVisible"
      :order="shipOrder"
      :can-ship="canShip"
      :logistics-products="LOGISTICS_PRODUCTS"
      :carriers="CARRIERS"
      @success="onShipSuccess"
      @pending="onShipPending"
    />

    <!-- 分配拣货员 -->
    <el-dialog v-model="assignVisible" :title="reassigningPicker ? '重新分配拣货员' : '分配拣货员'" width="360px" :close-on-click-modal="false" :close-on-press-escape="!assigning" :show-close="!assigning">
      <el-alert v-if="assignmentError || assignmentStorageError" :title="assignmentError || assignmentStorageError" type="error" :closable="false" />
      <el-alert v-if="assignmentPending?.stale" title="原分配批次、人员或单据状态不能更改。请查询原结果，或取消原请求后重新读取，不要重试原分配。" type="warning" :closable="false" />
      <el-alert v-else-if="assignmentPending" :title="`原批次：${assignmentPending.orderNos.join('、')}；原人员：${assignmentPending.pickerName}。重试将使用原资料，取消不撤回已完成分配。`" type="warning" :closable="false" />
      <el-alert v-if="!assignmentPending && pickerError" :title="pickerError" type="error" :closable="false" />
      <el-button v-if="!assignmentPending" :loading="pickerLoading" :disabled="assigning || !canPick" @click="loadPickerUsers">刷新候选名单</el-button>
      <p class="dialog-hint" v-if="!assignmentPending && reassigningPicker">已选 {{ assignTargetIds.length }} 单（拣货中）。重新分配后，新拣货员可继续完成拣货。</p>
      <p class="dialog-hint" v-else-if="!assignmentPending">已选 {{ assignTargetIds.length }} 单（仅待拣货）。须先分配拣货员，才能在 ERP 网页完成拣货确认。</p>
      <el-select v-if="!assignmentPending" v-model="assignPickerId" placeholder="选择工位 / 拣货员" :loading="pickerLoading" :disabled="assigning || pickerLoading || !!pickerError || !canPick" filterable style="width:100%">
        <el-option v-for="u in pickerUsers" :key="u.id" :label="u.label" :value="u.id" />
      </el-select>
      <template #footer>
        <el-button :disabled="assigning" @click="assignVisible = false">{{ assignmentPending ? '返回并保留原请求' : '返回' }}</el-button>
        <el-button v-if="assignmentPending" :disabled="assigning || !canPick || !!assignmentStorageError" @click="submitAssignPicker('check')">查询原分配结果</el-button>
        <el-button v-if="assignmentPending" :disabled="assigning || !canPick || !!assignmentStorageError" @click="submitAssignPicker('cancel')">取消原分配请求</el-button>
        <el-button v-if="!assignmentPending?.stale" type="primary" :loading="assigning" :disabled="!canPick || !!assignmentStorageError || (!assignmentPending && (pickerLoading || !!pickerError || !assignPickerId))" @click="submitAssignPicker('retry')">{{ assignmentPending ? '核对并重试原分配' : reassigningPicker ? '确认重新分配' : '确认分配' }}</el-button>
      </template>
    </el-dialog>

    <!-- 标记问题件 -->
    <el-dialog v-model="problemVisible" :title="`标记问题件 · ${problemOrder?.outboundNo || ''}`" width="420px">
      <div class="problem-hint">问题件仅作提醒，出库流程可继续；与「异常」不同，异常会暂停流程。</div>
      <el-select v-model="problemType" placeholder="请选择拣货问题类型" style="width:100%;margin-bottom:12px">
        <el-option v-for="item in problemTypeOptions" :key="item.value" :label="item.label" :value="item.value" />
      </el-select>
      <el-input v-model="problemRemark" type="textarea" :rows="3" placeholder="问题说明（可选）" />
      <template #footer>
        <el-button @click="problemVisible = false">取消</el-button>
        <el-button type="warning" @click="submitProblem">确认标记</el-button>
      </template>
    </el-dialog>

    <!-- 标记异常 -->
    <el-dialog v-model="exceptionVisible" :title="`标记异常 · ${exceptionOrder?.outboundNo || ''}`" width="420px">
      <div class="problem-hint">标记后出库单进入「异常」状态，流程暂停；处理完成后可解除并恢复原状态。</div>
      <el-select v-model="exceptionType" placeholder="请选择订单异常类型" style="width:100%;margin-bottom:12px">
        <el-option v-for="item in exceptionTypeOptions" :key="item.value" :label="item.label" :value="item.value" />
      </el-select>
      <el-input v-model="exceptionRemark" type="textarea" :rows="3" placeholder="异常说明（可选）" />
      <template #footer>
        <el-button @click="exceptionVisible = false">取消</el-button>
        <el-button type="danger" @click="submitException">确认标记</el-button>
      </template>
    </el-dialog>

    <!-- 出库详情 -->
    <el-dialog
      v-model="detailVisible"
      :title="`出库详情 · ${detailOrder?.outboundNo || ''}`"
      width="760px"
      class="outbound-detail-dialog erp-detail"
      destroy-on-close
    >
      <div v-loading="detailLoading">
        <template v-if="detailOrder">
          <DetailSheet
            :kicker="detailOrder.outboundNo"
            :title="detailOrder.destination || detailOrder.warehouseCode || '出库单'"
            :subtitle="[customerLabel(detailOrder), detailOrder.logisticsProduct].filter(Boolean).join(' · ')"
          >
            <template #status>
              <el-tag :type="statusTag(detailOrder.status) as any" size="small">
                {{ statusLabel(detailOrder.status) }}
              </el-tag>
            </template>
          </DetailSheet>
          <el-descriptions :column="3" border size="small" class="detail-desc">
            <el-descriptions-item label="出库单号">
              <span class="mono">{{ detailOrder.outboundNo }}</span>
            </el-descriptions-item>
            <el-descriptions-item label="状态">
              <el-tag :type="statusTag(detailOrder.status) as any" size="small">
                {{ statusLabel(detailOrder.status) }}
              </el-tag>
            </el-descriptions-item>
            <el-descriptions-item label="出库仓">
              <span class="mono">{{ detailOrder.warehouseCode || '—' }}</span>
            </el-descriptions-item>
            <el-descriptions-item label="目的地">{{ detailOrder.destination || '—' }}</el-descriptions-item>
            <el-descriptions-item label="物流产品">{{ detailOrder.logisticsProduct || '—' }}</el-descriptions-item>
            <el-descriptions-item label="跟踪号">{{ detailOrder.trackingNo || '—' }}</el-descriptions-item>
            <el-descriptions-item label="箱货类型">{{ cargoTypeLabel(detailOrder) }}</el-descriptions-item>
            <el-descriptions-item label="件数">{{ detailOrder.totalQty ?? '—' }}</el-descriptions-item>
            <el-descriptions-item label="拣货员">
              {{ detailOrder.pickerId ? formatPickerLabel(detailOrder.pickerName, detailOrder.pickerWorkstation) : '未分配' }}
            </el-descriptions-item>
            <el-descriptions-item label="换标">
              {{ detailOrder.relabelConfirmedAt ? `已确认 · ${detailOrder.relabelConfirmedAt}` : detailOrder.needsRelabel ? '需换标' : '无需换标' }}
            </el-descriptions-item>
            <el-descriptions-item label="复核时间">{{ detailOrder.reviewedAt || '—' }}</el-descriptions-item>
            <el-descriptions-item label="创建时间">{{ detailOrder.createdAt || '—' }}</el-descriptions-item>
            <el-descriptions-item label="客户备注" :span="3">
              <span class="remark-text">{{ detailCustomerRemark }}</span>
            </el-descriptions-item>
          </el-descriptions>

          <div class="detail-section-title">SKU 明细</div>
          <el-table :data="detailOrder.items || []" border size="small" empty-text="暂无 SKU 明细">
            <el-table-column prop="sku" label="SKU" width="140">
              <template #default="{ row }"><span class="mono">{{ displaySku(row) || '—' }}</span></template>
            </el-table-column>
            <el-table-column prop="productName" label="品名" min-width="160" show-overflow-tooltip />
            <el-table-column prop="qty" label="数量" width="80" align="right" />
            <el-table-column prop="pickedQty" label="已拣" width="80" align="right">
              <template #default="{ row }">{{ row.pickedQty ?? 0 }}</template>
            </el-table-column>
            <el-table-column label="库位" min-width="200">
              <template #default="{ row }">
                <template v-if="row.pickAllocations?.length">
                  <div v-for="allocation in row.pickAllocations" :key="allocation.id" class="mono">
                    {{ allocation.locationCode }}（{{ allocation.qty }} 件）
                  </div>
                </template>
                <template v-else-if="row.suggestedLocations?.length">
                  <el-tag size="small" type="info">建议拣货库位</el-tag>
                  <div v-for="location in row.suggestedLocations" :key="location.locationCode" class="mono">
                    {{ location.locationCode }}（拣 {{ location.pickQty }} / 库存 {{ location.available }}）
                  </div>
                </template>
                <span v-else-if="row.locationCode" class="mono">{{ row.locationCode }}</span>
                <span v-else>{{ row.locationUncovered > 0 ? '暂无可用库位库存' : '—' }}</span>
                <div v-if="row.suggestedLocations?.length && row.locationUncovered > 0" style="color: var(--el-color-danger)">
                  库位库存不足 {{ row.locationUncovered }} 件
                </div>
              </template>
            </el-table-column>
            <el-table-column label="发货批次" min-width="180">
              <template #default="{ row }">
                <span class="mono">{{ lotSummary(row) }}</span>
              </template>
            </el-table-column>
          </el-table>
          <template v-if="detailAttachments.length">
            <div class="detail-section-title" style="margin-top: 16px">客户上传附件</div>
            <el-table :data="detailAttachments" border size="small">
              <el-table-column label="类型" width="110">
                <template #default="{ row }">{{ attachmentActionLabel(row) }}</template>
              </el-table-column>
              <el-table-column prop="fileName" label="文件名" min-width="220" show-overflow-tooltip />
              <el-table-column label="操作" width="140">
                <template #default="{ row }">
                  <el-button
                    v-if="row.downloadable === true"
                    link
                    type="primary"
                    @click="downloadAttachmentById(detailOrder, row.id)"
                  >下载{{ attachmentActionLabel(row) }}</el-button>
                  <span v-else>文件不可下载</span>
                </template>
              </el-table-column>
            </el-table>
          </template>
        </template>
      </div>
      <template #footer>
        <el-button @click="detailVisible = false">关闭</el-button>
        <el-button v-if="detailWorkCommand" type="primary" @click="continueFromDetail">{{ detailWorkCommand.label }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="verifyPaymentVisible" :title="`核对补记支付凭据 · ${verifyPaymentRow?.outboundNo || ''}`" width="540px" :close-on-click-modal="!verifyPaymentBusy" :close-on-press-escape="!verifyPaymentBusy" :show-close="!verifyPaymentBusy">
      <p>请先在原始发运与扣款记录中完成人工核对。本入口只补记支付凭据：<b>不会再次扣款，也不会修改客户余额</b>；补记后历史费用可正常对账，「核对发运同步」可继续。</p>
      <el-form label-width="130px" :disabled="verifyPaymentBusy" @submit.prevent="submitVerifyPayment">
        <el-form-item label="核对实扣合计" required>
          <el-input-number v-model="verifyPaymentForm.confirmedTotal" :min="0" :precision="2" style="width:100%" placeholder="按原发运扣款流水填写" />
        </el-form-item>
        <el-form-item label="核对说明" required>
          <el-input v-model="verifyPaymentForm.reason" type="textarea" :rows="3" maxlength="500" placeholder="例如：已与原发运扣款流水核对一致（2 至 500 字）" />
        </el-form-item>
      </el-form>
      <el-alert v-if="verifyPaymentFeedback" :title="verifyPaymentFeedback" type="warning" :closable="false" role="alert" style="margin-top:12px" />
      <template #footer>
        <el-button :disabled="verifyPaymentBusy" @click="verifyPaymentVisible = false">取消</el-button>
        <el-button type="primary" :loading="verifyPaymentBusy" @click="submitVerifyPayment">确认补记凭据</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.outbound-page .page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.page-title {
  font-weight: 600;
  font-size: 15px;
}
.page-desc {
  margin: 4px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.filter-card {
  margin-bottom: 12px;
  padding: 12px 14px 10px;
  background: var(--el-fill-color-lighter);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}
.filter-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px 14px;
}
.filter-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.filter-item label {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.2;
}
.filter-item--span2 {
  grid-column: span 2;
}
.filter-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--el-border-color-extra-light);
}
.status-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.status-tabs {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
}
.status-tabs :deep(.el-radio-group) {
  flex-wrap: wrap;
  gap: 4px 0;
}
.status-bar-actions {
  flex-shrink: 0;
}
.tab-count {
  margin-left: 2px;
  font-size: 11px;
  opacity: 0.85;
}
.table-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.outbound-table {
  width: 100%;
}
.problem-tag {
  margin-left: 4px;
}
.section-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
}
.inventory-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.mono {
  font-family: ui-monospace, monospace;
}
.muted {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.attachment-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.attachment-name {
  font-size: 13px;
  color: var(--el-color-primary);
}
.hidden-file {
  display: none;
}
.problem-hint {
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.pick-hint {
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.legacy-relabel {
  margin-top: 14px;
}
.pack-cartons {
  width: 100%;
}
.pack-carton-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 8px;
}
.pack-carton-x {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.pod-file-input {
  display: block;
  width: 100%;
  margin-bottom: 8px;
}
.pod-file-name {
  margin: 0;
  font-size: 13px;
  color: var(--el-color-primary);
}
.loc-empty {
  color: var(--el-color-warning);
  font-size: 12px;
}
.dialog-hint {
  margin: 0 0 12px;
  font-size: 13px;
  color: var(--el-text-color-secondary);
}
.detail-desc { margin-bottom: 16px; }
.detail-section-title { font-weight: 600; font-size: 13px; margin: 4px 0 8px; }
.remark-text { white-space: pre-wrap; word-break: break-word; }

.outbound-table :deep(.el-table__fixed-right),
.outbound-table :deep(.el-table-fixed-column--right),
.outbound-table :deep(.outbound-ops-col .cell) {
  overflow: visible;
}
.outbound-table :deep(.el-dropdown) {
  vertical-align: middle;
}

@media (max-width: 1200px) {
  .filter-grid {
    grid-template-columns: repeat(2, 1fr);
  }
  .filter-item--span2 {
    grid-column: span 2;
  }
}
</style>
