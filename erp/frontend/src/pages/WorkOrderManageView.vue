<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { erpConfirm } from '@/utils/messageBox'
import { triggerBrowserDownload, workOrderApi } from '@/api/client.js'
import { fmtTime } from '@/api/mappers.ts'
import { useAppStore } from '@/stores/app'
import ListPagination from '@/components/ListPagination.vue'
import { userFacingError } from '@erp/shared/user-facing-error'
import {
  WORK_ORDER_IMAGE_MAX_BYTES,
  WORK_ORDER_LEDGER_CURRENCY,
  WORK_ORDER_SERVICE_TYPES,
  WORK_ORDER_STATUSES,
  WORK_ORDER_VIDEO_MAX_BYTES,
  workOrderCurrencySymbol,
  workOrderRefTypeLabel,
} from '@erp/shared/work-orders'

const app = useAppStore()
const router = useRouter()

const canAssign = computed(() => app.hasPerm('work_order.assign') || app.authenticatedUser?.roleCode === 'admin')
const canProcess = computed(() => app.hasPerm('work_order.process') || app.authenticatedUser?.roleCode === 'admin')

const loading = ref(false)
const loadError = ref('')
const rows = ref<any[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = ref(20)

const boundWarehouseCode = ref<string | null>(null)
const warehouses = ref<{ warehouseCode: string; warehouseName: string }[]>([])
const customers = ref<{ id: number; customerCode: string; customerName: string; label: string }[]>([])
const customerSearching = ref(false)
const assignees = ref<{ id: number; name: string; username: string; warehouseCode: string | null; workstation: string | null }[]>([])

const filters = reactive({
  warehouseCode: '',
  serviceType: '',
  customerCode: '',
  status: '',
  keyword: '',
  dateRange: null as [string, string] | null,
})

// ── 详情与处理抽屉 ──
const drawerVisible = ref(false)
const detailLoading = ref(false)
const detailError = ref('')
const detail = ref<any>(null)
const actionBusy = ref(false)
const uploadingScene = ref('')

const processForm = reactive({
  actualQty: null as number | null,
  resultSummary: '',
  checkResult: '',
  diffRemark: '',
  durationMinutes: null as number | null,
  manualQuoteAmount: null as number | null,
  feeRemark: '',
})

// ── 指派弹窗 ──
const assignDialogVisible = ref(false)
const assignTarget = ref<any>(null)
const assignForm = reactive({
  assigneeId: null as number | null,
  startImmediately: true,
  remark: '',
})

// ── 驳回弹窗 ──
const rejectDialogVisible = ref(false)
const rejectReason = ref('')

// ── 媒体预览 Object URL 缓存 ──
const mediaPreviewUrls = reactive<Record<number, string>>({})
const mediaLoading = reactive<Record<number, boolean>>({})

function clearMediaUrls() {
  for (const key of Object.keys(mediaPreviewUrls)) {
    URL.revokeObjectURL(mediaPreviewUrls[Number(key)])
    delete mediaPreviewUrls[Number(key)]
  }
}

onBeforeUnmount(clearMediaUrls)

function statusTagType(status: string) {
  if (status === 'pending') return 'warning'
  if (status === 'processing') return 'primary'
  if (status === 'completed') return 'success'
  if (status === 'rejected') return 'danger'
  return 'info'
}

function formatMoney(currency: string | null | undefined, amount: number | null | undefined) {
  if (amount == null) return '—'
  return `${workOrderCurrencySymbol(currency)}${Number(amount).toFixed(2)}`
}

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(2)} MB`
}

function sceneLabel(scene: string) {
  const map: Record<string, string> = {
    customer_label: '客户新标签',
    customer_attachment: '客户附件',
    result_photo: '回传照片',
    result_video: '回传视频',
    result_attachment: '回传附件',
  }
  return map[scene] || scene
}

const customerAttachments = computed(() =>
  (detail.value?.attachments || []).filter((a: any) => a.uploadedBySide === 'oms'),
)
const resultPhotos = computed(() =>
  (detail.value?.attachments || []).filter((a: any) => a.scene === 'result_photo'),
)
const resultVideos = computed(() =>
  (detail.value?.attachments || []).filter((a: any) => a.scene === 'result_video'),
)
const resultOtherAttachments = computed(() =>
  (detail.value?.attachments || []).filter((a: any) => a.scene === 'result_attachment'),
)

const needsCheckAndDiff = computed(() =>
  ['stocktake', 'inspect_sku', 'verify_sku'].includes(detail.value?.serviceType || ''),
)
const needsActualQtyRequired = computed(() =>
  ['replace_label', 'repack_outer'].includes(detail.value?.serviceType || ''),
)
const needsPhotoRequired = computed(() => detail.value?.serviceType === 'take_photo')
const needsVideoRequired = computed(() => detail.value?.serviceType === 'take_video')
const isOtherService = computed(() => detail.value?.serviceType === 'other_service')
const isManualQuoteMode = computed(() => Boolean(detail.value?.livePricingPreview?.isManualQuote))
const isDurationBillingMode = computed(() => detail.value?.livePricingPreview?.billingMode === 'per_duration')

const liveCalculatedPreview = computed(() => {
  const p = detail.value?.livePricingPreview
  if (!p || p.error) return p || null
  if (String(p.currency || '').trim().toUpperCase() !== WORK_ORDER_LEDGER_CURRENCY) {
    return {
      ...p,
      error: `当前客户账本仅支持 ${WORK_ORDER_LEDGER_CURRENCY}（人民币）结算，生效模板「${p.templateName}」币种为 ${p.currency}，请先将模板币种调整为 ${WORK_ORDER_LEDGER_CURRENCY}`,
    }
  }
  if (p.isManualQuote) return p
  const unitPriceCents = Math.round(Number(p.unitPrice || 0) * 100)
  let qty = Number(p.billableQty || 1)
  if (p.billingMode === 'per_order') {
    qty = 1
  } else if (p.billingMode === 'per_sku') {
    qty = processForm.actualQty && processForm.actualQty > 0
      ? Math.floor(processForm.actualQty)
      : Number(p.billableQty || detail.value?.applyQty || 1)
  } else if (p.billingMode === 'per_photo') {
    qty = processForm.actualQty && processForm.actualQty > 0
      ? Math.floor(processForm.actualQty)
      : resultPhotos.value.length > 0
        ? resultPhotos.value.length
        : Number(detail.value?.applyQty || 1)
  } else if (p.billingMode === 'per_duration') {
    const dur = Number(processForm.durationMinutes || 0)
    if (!(dur > 0)) {
      return {
        ...p,
        billableQty: 0,
        amount: null,
        durationMissing: true,
      }
    }
    qty = Math.max(1, Math.ceil(dur))
  } else {
    qty = processForm.actualQty && processForm.actualQty > 0
      ? Math.floor(processForm.actualQty)
      : Number(detail.value?.applyQty || 1)
  }
  const amount = (unitPriceCents * qty) / 100
  return { ...p, billableQty: qty, amount, durationMissing: false }
})

async function loadOptions() {
  try {
    const data = await workOrderApi.options()
    boundWarehouseCode.value = data.boundWarehouseCode || null
    warehouses.value = data.warehouses || []
    customers.value = data.customers || []
    assignees.value = data.assignees || []
    if (boundWarehouseCode.value) {
      filters.warehouseCode = boundWarehouseCode.value
    }
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

async function searchCustomers(query: string) {
  customerSearching.value = true
  try {
    const data = await workOrderApi.options(query.trim() ? { customerKeyword: query.trim() } : undefined)
    customers.value = data.customers || []
  } catch {
    // ignore transient search errors
  } finally {
    customerSearching.value = false
  }
}

async function loadList() {
  loading.value = true
  loadError.value = ''
  try {
    const params: Record<string, unknown> = {
      page: page.value,
      pageSize: pageSize.value,
    }
    if (filters.warehouseCode) params.warehouseCode = filters.warehouseCode
    if (filters.serviceType) params.serviceType = filters.serviceType
    if (filters.customerCode) params.customerCode = filters.customerCode
    if (filters.status) params.status = filters.status
    if (filters.keyword.trim()) params.keyword = filters.keyword.trim()
    if (filters.dateRange?.[0]) params.dateFrom = filters.dateRange[0]
    if (filters.dateRange?.[1]) params.dateTo = filters.dateRange[1]
    const res = await workOrderApi.list(params)
    rows.value = res.items || []
    total.value = Number(res.total || 0)
  } catch (err) {
    loadError.value = userFacingError(err)
  } finally {
    loading.value = false
  }
}

function resetFilters() {
  filters.warehouseCode = boundWarehouseCode.value || ''
  filters.serviceType = ''
  filters.customerCode = ''
  filters.status = ''
  filters.keyword = ''
  filters.dateRange = null
  page.value = 1
  loadList()
}

function syncProcessForm(data: any) {
  processForm.actualQty = data.actualQty ?? null
  processForm.resultSummary = data.resultSummary || ''
  processForm.checkResult = data.checkResult || ''
  processForm.diffRemark = data.diffRemark || ''
  processForm.durationMinutes = data.servicePayload?.durationMinutes ?? null
  processForm.manualQuoteAmount = null
  processForm.feeRemark = ''
}

async function openDetail(row: any) {
  clearMediaUrls()
  drawerVisible.value = true
  detailLoading.value = true
  detailError.value = ''
  try {
    const data = await workOrderApi.detail(row.id)
    detail.value = data
    syncProcessForm(data)
    void preloadPreviewableAttachments(data)
  } catch (err) {
    detailError.value = userFacingError(err)
  } finally {
    detailLoading.value = false
  }
}

async function refreshDetail(options: { preserveForm?: boolean } = {}) {
  if (!detail.value?.id) return
  const data = await workOrderApi.detail(detail.value.id)
  detail.value = data
  if (!options.preserveForm) {
    syncProcessForm(data)
  }
  void preloadPreviewableAttachments(data)
}

async function preloadPreviewableAttachments(data: any) {
  const list = data?.attachments || []
  for (const att of list) {
    const isPreviewable = att.mimeType?.startsWith('image/') || att.scene === 'result_photo'
    if (isPreviewable && !mediaPreviewUrls[att.id]) {
      void loadAttachmentPreview(data.id, att.id)
    }
  }
}

async function loadAttachmentPreview(orderId: number, attachmentId: number) {
  if (mediaPreviewUrls[attachmentId] || mediaLoading[attachmentId]) return
  mediaLoading[attachmentId] = true
  try {
    const { blob } = await workOrderApi.fetchAttachmentBlob(orderId, attachmentId)
    mediaPreviewUrls[attachmentId] = URL.createObjectURL(blob)
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    mediaLoading[attachmentId] = false
  }
}

async function downloadAtt(orderId: number, att: any) {
  try {
    const { blob, fileName } = await workOrderApi.downloadAttachment(orderId, att.id)
    triggerBrowserDownload(blob, att.fileName || fileName)
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

async function handleClaim(row: any, startImmediately = true) {
  actionBusy.value = true
  try {
    await workOrderApi.claim(row.id, { startImmediately })
    ElMessage.success(startImmediately ? '已领取并开始处理' : '已领取工单')
    await loadList()
    if (drawerVisible.value && detail.value?.id === row.id) await refreshDetail()
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    actionBusy.value = false
  }
}

function openAssign(row: any) {
  assignTarget.value = row
  assignForm.assigneeId = row.assigneeId || null
  assignForm.startImmediately = row.status === 'pending'
  assignForm.remark = ''
  assignDialogVisible.value = true
}

async function submitAssign() {
  if (!assignTarget.value || !assignForm.assigneeId) {
    ElMessage.warning('请选择处理人')
    return
  }
  actionBusy.value = true
  try {
    await workOrderApi.assign(assignTarget.value.id, {
      assigneeId: assignForm.assigneeId,
      startImmediately: assignForm.startImmediately,
      remark: assignForm.remark.trim() || undefined,
    })
    ElMessage.success('工单已指派')
    assignDialogVisible.value = false
    await loadList()
    if (drawerVisible.value && detail.value?.id === assignTarget.value.id) await refreshDetail()
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    actionBusy.value = false
  }
}

async function handleStart() {
  if (!detail.value) return
  actionBusy.value = true
  try {
    await workOrderApi.start(detail.value.id)
    ElMessage.success('工单已进入处理中')
    await Promise.all([refreshDetail(), loadList()])
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    actionBusy.value = false
  }
}

async function handleSaveProgress() {
  if (!detail.value) return
  actionBusy.value = true
  try {
    await workOrderApi.updateProgress(detail.value.id, {
      actualQty: processForm.actualQty || null,
      resultSummary: processForm.resultSummary,
      checkResult: processForm.checkResult,
      diffRemark: processForm.diffRemark,
      durationMinutes: processForm.durationMinutes ?? undefined,
    })
    ElMessage.success('处理进度已保存')
    await Promise.all([refreshDetail(), loadList()])
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    actionBusy.value = false
  }
}

async function handleFileSelect(scene: 'result_photo' | 'result_video' | 'result_attachment', evt: Event) {
  const input = evt.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (!files.length || !detail.value) return

  const maxBytes = scene === 'result_video' ? WORK_ORDER_VIDEO_MAX_BYTES : WORK_ORDER_IMAGE_MAX_BYTES
  const maxLabel = scene === 'result_video' ? '50MB' : '5MB'

  for (const file of files) {
    if (file.size > maxBytes) {
      ElMessage.warning(`文件「${file.name}」超过上限 ${maxLabel}`)
      continue
    }
    uploadingScene.value = scene
    try {
      await workOrderApi.uploadAttachment(detail.value.id, scene, file)
      ElMessage.success(`已上传：${file.name}`)
    } catch (err) {
      ElMessage.error(userFacingError(err))
    } finally {
      uploadingScene.value = ''
    }
  }
  await refreshDetail({ preserveForm: true })
}

async function handleDeleteAttachment(att: any) {
  if (!detail.value) return
  try {
    await erpConfirm(`确认删除回传附件「${att.fileName}」？`, '删除附件', { type: 'warning' })
  } catch {
    return
  }
  try {
    await workOrderApi.deleteAttachment(detail.value.id, att.id)
    if (mediaPreviewUrls[att.id]) {
      URL.revokeObjectURL(mediaPreviewUrls[att.id])
      delete mediaPreviewUrls[att.id]
    }
    ElMessage.success('已删除附件')
    await refreshDetail({ preserveForm: true })
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

async function handleComplete() {
  if (!detail.value) return
  if (needsPhotoRequired.value && resultPhotos.value.length === 0) {
    ElMessage.warning('「拍照」工单完成前必须上传至少 1 张回传照片')
    return
  }
  if (needsVideoRequired.value && resultVideos.value.length === 0) {
    ElMessage.warning('「拍视频」工单完成前必须上传至少 1 个回传视频')
    return
  }
  if (needsCheckAndDiff.value && (!processForm.checkResult.trim() || !processForm.diffRemark.trim())) {
    ElMessage.warning('请填写核对结果和差异说明（无差异可填“无差异”）')
    return
  }
  if (needsActualQtyRequired.value && !(Number(processForm.actualQty) > 0)) {
    ElMessage.warning('请填写大于 0 的实际处理数量')
    return
  }
  if (isOtherService.value && !processForm.resultSummary.trim()) {
    ElMessage.warning('请填写处理结果')
    return
  }
  if (isDurationBillingMode.value && !(Number(processForm.durationMinutes) > 0)) {
    ElMessage.warning('当前服务采用「按时长（分钟）」计费，请填写大于 0 的视频时长（分钟）')
    return
  }
  if (isManualQuoteMode.value && !(Number(processForm.manualQuoteAmount) > 0)) {
    ElMessage.warning('当前服务为人工报价，请填写大于 0 的确认金额')
    return
  }

  try {
    await erpConfirm(
      '确认完成工单并按当前生效收费模板生成费用？完成后工单变为只读，费用将自动写入客户账单明细。',
      '完成工单并计费',
      { type: 'warning' },
    )
  } catch {
    return
  }

  actionBusy.value = true
  try {
    const res = await workOrderApi.complete(detail.value.id, {
      actualQty: processForm.actualQty ?? null,
      resultSummary: processForm.resultSummary.trim() || undefined,
      checkResult: processForm.checkResult.trim() || undefined,
      diffRemark: processForm.diffRemark.trim() || undefined,
      durationMinutes: processForm.durationMinutes ?? undefined,
      manualQuoteAmount: isManualQuoteMode.value ? Number(processForm.manualQuoteAmount) : undefined,
      feeRemark: processForm.feeRemark.trim() || undefined,
    })
    if (res?.syncPending || res?.warning) {
      ElMessage.warning(res.warning || '工单已完成并入账，但 OMS 账务同步暂未完成，请在同步日志核对')
    } else {
      ElMessage.success('工单已完成，费用已写入工单及客户账单明细')
    }
    await Promise.all([refreshDetail(), loadList()])
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    actionBusy.value = false
  }
}

function openRejectDialog() {
  rejectReason.value = ''
  rejectDialogVisible.value = true
}

async function submitReject() {
  if (!detail.value) return
  if (!rejectReason.value.trim()) {
    ElMessage.warning('请填写驳回原因')
    return
  }
  actionBusy.value = true
  try {
    await workOrderApi.reject(detail.value.id, { reason: rejectReason.value.trim() })
    ElMessage.success('工单已驳回，客户在 OMS 可见驳回原因')
    rejectDialogVisible.value = false
    await Promise.all([refreshDetail(), loadList()])
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    actionBusy.value = false
  }
}

onMounted(async () => {
  await loadOptions()
  await loadList()
})
</script>

<template>
  <el-card>
    <template #header>
      <div class="page-header">
        <div>
          <span class="page-title">工单处理</span>
          <p class="page-subtitle">
            接收客户在 OMS 提交的增值服务工单，完成领取/指派、处理回传并按收费模板自动计费入账。
            <el-tag v-if="boundWarehouseCode" size="small" type="info" class="ml-2">当前仅限所属仓库：{{ boundWarehouseCode }}</el-tag>
          </p>
        </div>
        <el-button size="small" @click="loadList">刷新</el-button>
      </div>
    </template>

    <div class="status-tabs">
      <el-radio-group v-model="filters.status" size="small" @change="page = 1; loadList()">
        <el-radio-button value="">全部</el-radio-button>
        <el-radio-button v-for="st in WORK_ORDER_STATUSES" :key="st.code" :value="st.code">
          {{ st.label }}
        </el-radio-button>
      </el-radio-group>
    </div>

    <div class="filter-bar">
      <el-select
        v-model="filters.warehouseCode"
        :disabled="Boolean(boundWarehouseCode)"
        placeholder="全部仓库"
        clearable
        filterable
        size="small"
        style="width: 175px"
      >
        <el-option
          v-for="w in warehouses"
          :key="w.warehouseCode"
          :value="w.warehouseCode"
          :label="`${w.warehouseCode} · ${w.warehouseName}`"
        />
      </el-select>
      <el-select
        v-model="filters.serviceType"
        placeholder="请选择"
        clearable
        filterable
        size="small"
        style="width: 165px"
      >
        <el-option v-for="st in WORK_ORDER_SERVICE_TYPES" :key="st.code" :value="st.code" :label="st.label" />
      </el-select>
      <el-select
        v-model="filters.customerCode"
        placeholder="全部客户（支持搜索）"
        clearable
        filterable
        remote
        reserve-keyword
        :remote-method="searchCustomers"
        :loading="customerSearching"
        size="small"
        style="width: 195px"
      >
        <el-option v-for="c in customers" :key="c.customerCode" :value="c.customerCode" :label="c.label" />
      </el-select>
      <el-input
        v-model="filters.keyword"
        placeholder="工单号 / SKU / 关联单号"
        clearable
        size="small"
        style="width: 200px"
        @keyup.enter="page = 1; loadList()"
      />
      <el-date-picker
        v-model="filters.dateRange"
        type="daterange"
        value-format="YYYY-MM-DD"
        range-separator="~"
        start-placeholder="开始日期"
        end-placeholder="结束日期"
        size="small"
        style="width: 230px"
      />
      <el-button type="primary" size="small" @click="page = 1; loadList()">查询</el-button>
      <el-button size="small" @click="resetFilters">重置</el-button>
    </div>

    <el-alert v-if="loadError" :title="loadError" type="error" show-icon class="mb-3" />

    <el-table v-loading="loading" :data="rows" stripe border size="small">
      <el-table-column prop="workOrderNo" label="工单号" width="165">
        <template #default="{ row }">
          <el-button link type="primary" class="mono" @click="openDetail(row)">{{ row.workOrderNo }}</el-button>
        </template>
      </el-table-column>
      <el-table-column prop="serviceLabel" label="服务类型" width="120" />
      <el-table-column label="客户" min-width="140">
        <template #default="{ row }">{{ row.customerCode }} · {{ row.customerName }}</template>
      </el-table-column>
      <el-table-column label="仓库" width="130">
        <template #default="{ row }">{{ row.warehouseCode }}</template>
      </el-table-column>
      <el-table-column prop="relatedObject" label="关联对象" min-width="170" show-overflow-tooltip />
      <el-table-column label="申请 / 实际数" width="110" align="center">
        <template #default="{ row }">{{ row.applyQty }} / {{ row.actualQty ?? '—' }}</template>
      </el-table-column>
      <el-table-column label="费用" width="135">
        <template #default="{ row }">
          <template v-if="row.finalAmount != null">
            <strong>{{ formatMoney(row.finalCurrency, row.finalAmount) }}</strong>
            <div class="sub">实收 · v{{ row.templateVersion ?? 1 }}</div>
          </template>
          <template v-else-if="row.estimatedIsManualQuote">
            <span class="sub">人工报价待确认</span>
          </template>
          <template v-else>
            <span>{{ formatMoney(row.estimatedCurrency, row.estimatedAmount) }}</span>
            <div class="sub">预估</div>
          </template>
        </template>
      </el-table-column>
      <el-table-column label="处理人" width="100">
        <template #default="{ row }">{{ row.assigneeName || '未领取' }}</template>
      </el-table-column>
      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <el-tag :type="statusTagType(row.status)" size="small">{{ row.statusLabel }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="创建时间" width="150">
        <template #default="{ row }">{{ fmtTime(row.createdAt) }}</template>
      </el-table-column>
      <el-table-column label="操作" width="190" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" size="small" @click="openDetail(row)">
            {{ ['pending', 'processing'].includes(row.status) && canProcess ? '处理' : '查看' }}
          </el-button>
          <el-button
            v-if="row.status === 'pending' && (canAssign || canProcess)"
            link
            type="success"
            size="small"
            @click="handleClaim(row, true)"
          >
            领取
          </el-button>
          <el-button
            v-if="['pending', 'processing'].includes(row.status) && canAssign"
            link
            type="warning"
            size="small"
            @click="openAssign(row)"
          >
            指派
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-empty v-if="!loading && !rows.length && !loadError" description="暂无符合条件的增值服务工单" />
    <ListPagination v-model:page="page" v-model:page-size="pageSize" :total="total" @change="loadList" />

    <!-- 工单处理详情抽屉 -->
    <el-drawer
      v-model="drawerVisible"
      :title="detail ? `工单详情 · ${detail.workOrderNo}` : '工单详情'"
      size="780px"
      destroy-on-close
      @closed="clearMediaUrls"
    >
      <div v-loading="detailLoading" class="drawer-body">
        <el-alert v-if="detailError" :title="detailError" type="error" show-icon class="mb-3" />

        <template v-if="detail">
          <div class="detail-head">
            <div>
              <el-tag :type="statusTagType(detail.status)" size="default">{{ detail.statusLabel }}</el-tag>
              <span class="detail-service">{{ detail.serviceLabel }}</span>
              <span class="sub ml-2">仓库：{{ detail.warehouseCode }} · {{ detail.warehouseName }}</span>
            </div>
            <div class="detail-actions">
              <template v-if="detail.status === 'pending'">
                <el-button v-if="canAssign || canProcess" size="small" type="primary" :loading="actionBusy" @click="handleClaim(detail, true)">
                  领取并开始处理
                </el-button>
                <el-button v-if="canProcess && detail.assigneeId" size="small" type="success" plain :loading="actionBusy" @click="handleStart">
                  开始处理
                </el-button>
                <el-button v-if="canAssign" size="small" @click="openAssign(detail)">指派</el-button>
                <el-button v-if="canProcess" size="small" type="danger" plain @click="openRejectDialog">驳回</el-button>
              </template>
              <template v-else-if="detail.status === 'processing'">
                <el-button v-if="canAssign" size="small" @click="openAssign(detail)">改派</el-button>
                <el-button v-if="canProcess" size="small" type="danger" plain @click="openRejectDialog">驳回</el-button>
              </template>
            </div>
          </div>

          <el-alert
            v-if="detail.status === 'completed'"
            type="success"
            :closable="false"
            show-icon
            class="mb-3"
          >
            <template #title>
              已完成工单为只读状态，历史费用快照不可直接修改。如需调账，请走现有财务调整流程。
              <el-button link type="primary" size="small" @click="router.push('/billing')">前往仓库作业费用明细</el-button>
            </template>
          </el-alert>

          <el-alert
            v-if="detail.status === 'rejected' && detail.rejectReason"
            type="error"
            :closable="false"
            show-icon
            class="mb-3"
            :title="`已驳回：${detail.rejectReason}`"
          />

          <!-- 1. 客户提交信息 -->
          <div class="block-title">一、客户提交内容</div>
          <el-descriptions :column="2" border size="small" class="mb-3">
            <el-descriptions-item label="工单号"><span class="mono">{{ detail.workOrderNo }}</span></el-descriptions-item>
            <el-descriptions-item label="客户">{{ detail.customerCode }} · {{ detail.customerName }}</el-descriptions-item>
            <el-descriptions-item label="服务类型">{{ detail.serviceLabel }}</el-descriptions-item>
            <el-descriptions-item label="仓库">{{ detail.warehouseCode }} · {{ detail.warehouseName }}</el-descriptions-item>
            <el-descriptions-item label="SKU">{{ detail.primarySku || '—' }}</el-descriptions-item>
            <el-descriptions-item label="箱号">{{ detail.boxNo || '—' }}</el-descriptions-item>
            <el-descriptions-item label="申请数量">{{ detail.applyQty }}</el-descriptions-item>
            <el-descriptions-item label="关联单号">{{ detail.refNo ? `${workOrderRefTypeLabel(detail.refType)} ${detail.refNo}`.trim() : '—' }}</el-descriptions-item>
            <el-descriptions-item v-if="detail.servicePayload?.productName" label="商品名称" :span="2">
              {{ detail.servicePayload.productName }}
            </el-descriptions-item>
            <el-descriptions-item v-if="detail.servicePayload?.durationMinutes" label="视频时长(分钟)" :span="2">
              {{ detail.servicePayload.durationMinutes }} 分钟
            </el-descriptions-item>
            <el-descriptions-item v-if="detail.servicePayload?.operationNote" label="操作说明" :span="2">
              {{ detail.servicePayload.operationNote }}
            </el-descriptions-item>
            <el-descriptions-item v-if="detail.servicePayload?.labelRequirement" label="标签要求" :span="2">
              {{ detail.servicePayload.labelRequirement }}
            </el-descriptions-item>
            <el-descriptions-item v-if="detail.servicePayload?.stocktakeScope" label="盘点范围" :span="2">
              {{ detail.servicePayload.stocktakeScope === 'warehouse' ? '整仓盘点' : detail.servicePayload.stocktakeScope === 'location' ? `按库位：${detail.servicePayload.locationCodes || ''}` : `按SKU：${detail.servicePayload.skuList || detail.primarySku || ''}` }}
            </el-descriptions-item>
            <el-descriptions-item v-if="detail.servicePayload?.shootRequirement" label="拍摄要求" :span="2">
              {{ detail.servicePayload.shootRequirement }}
            </el-descriptions-item>
            <el-descriptions-item v-if="detail.servicePayload?.serviceDescription" label="服务说明" :span="2">
              {{ detail.servicePayload.serviceDescription }}
            </el-descriptions-item>
            <el-descriptions-item label="客户备注" :span="2">{{ detail.customerRemark || '—' }}</el-descriptions-item>
            <el-descriptions-item label="提交时预估费用" :span="2">
              <span v-if="detail.estimatedIsManualQuote">人工报价（待仓库完成时确认）</span>
              <span v-else>{{ formatMoney(detail.estimatedCurrency, detail.estimatedAmount) }}（{{ detail.estimatedPricingSnapshot?.formulaText || '—' }}）</span>
            </el-descriptions-item>
          </el-descriptions>

          <div v-if="detail.items?.length" class="mb-3">
            <div class="sub-title">工单明细（共 {{ detail.items.length }} 项）</div>
            <el-table :data="detail.items" border size="small">
              <el-table-column prop="sku" label="SKU" min-width="130">
                <template #default="{ row }">{{ row.sku || '—' }}</template>
              </el-table-column>
              <el-table-column prop="productName" label="商品名称" min-width="140" show-overflow-tooltip>
                <template #default="{ row }">{{ row.productName || '—' }}</template>
              </el-table-column>
              <el-table-column prop="locationCode" label="库位" width="110">
                <template #default="{ row }">{{ row.locationCode || '—' }}</template>
              </el-table-column>
              <el-table-column prop="boxNo" label="箱号" width="110">
                <template #default="{ row }">{{ row.boxNo || '—' }}</template>
              </el-table-column>
              <el-table-column prop="applyQty" label="申请数" width="75" align="right" />
              <el-table-column label="实际数" width="75" align="right">
                <template #default="{ row }">{{ row.actualQty ?? '—' }}</template>
              </el-table-column>
            </el-table>
          </div>

          <div v-if="customerAttachments.length" class="mb-3">
            <div class="sub-title">客户上传文件 / 新标签</div>
            <div class="att-list">
              <div v-for="att in customerAttachments" :key="att.id" class="att-card">
                <img v-if="mediaPreviewUrls[att.id]" :src="mediaPreviewUrls[att.id]" class="att-thumb" alt="preview" />
                <div class="att-meta">
                  <div class="att-name">{{ att.fileName }}</div>
                  <div class="sub">{{ sceneLabel(att.scene) }} · {{ formatBytes(att.fileSize) }}</div>
                </div>
                <el-button link type="primary" size="small" @click="downloadAtt(detail.id, att)">下载</el-button>
              </div>
            </div>
          </div>

          <!-- 2. 仓库处理与结果回传 -->
          <div class="block-title">二、仓库处理与结果回传</div>

          <div v-if="detail.status === 'processing' && canProcess" class="process-box mb-3">
            <el-form label-width="115px" size="small">
              <el-row :gutter="12">
                <el-col :span="12">
                  <el-form-item label="实际完成数量" :required="needsActualQtyRequired">
                    <el-input-number
                      v-model="processForm.actualQty"
                      :min="1"
                      :step="1"
                      controls-position="right"
                      placeholder="优先按实际数量计费"
                      style="width: 100%"
                    />
                  </el-form-item>
                </el-col>
                <el-col v-if="needsVideoRequired || isDurationBillingMode" :span="12">
                  <el-form-item label="视频时长(分钟)" :required="isDurationBillingMode">
                    <el-input-number
                      v-model="processForm.durationMinutes"
                      :min="0"
                      :precision="1"
                      controls-position="right"
                      placeholder="按时长计费时必填"
                      style="width: 100%"
                    />
                  </el-form-item>
                </el-col>
              </el-row>

              <template v-if="needsCheckAndDiff">
                <el-form-item label="核对结果" required>
                  <el-input v-model="processForm.checkResult" maxlength="200" placeholder="如：盘点一致 / 少件2件 / SKU条码不符" />
                </el-form-item>
                <el-form-item label="差异说明" required>
                  <el-input
                    v-model="processForm.diffRemark"
                    type="textarea"
                    :rows="2"
                    placeholder="请详细说明差异原因及库位/数量，无差异请填写“无差异”"
                  />
                </el-form-item>
              </template>

              <el-form-item :label="isOtherService ? '处理结果' : '处理说明'" :required="isOtherService">
                <el-input
                  v-model="processForm.resultSummary"
                  type="textarea"
                  :rows="3"
                  placeholder="填写现场处理过程、完成情况说明"
                />
              </el-form-item>

              <!-- 照片上传 -->
              <el-form-item label="回传照片" :required="needsPhotoRequired">
                <div class="upload-area">
                  <label class="upload-btn">
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp,image/gif"
                      multiple
                      hidden
                      @change="handleFileSelect('result_photo', $event)"
                    />
                    {{ uploadingScene === 'result_photo' ? '上传中...' : '上传照片（单张 ≤ 5MB）' }}
                  </label>
                  <div v-if="resultPhotos.length" class="att-list mt-2">
                    <div v-for="att in resultPhotos" :key="att.id" class="att-card">
                      <img v-if="mediaPreviewUrls[att.id]" :src="mediaPreviewUrls[att.id]" class="att-thumb" alt="photo" />
                      <div class="att-meta">
                        <div class="att-name">{{ att.fileName }}</div>
                        <div class="sub">{{ formatBytes(att.fileSize) }}</div>
                      </div>
                      <el-button link type="primary" size="small" @click="downloadAtt(detail.id, att)">下载</el-button>
                      <el-button link type="danger" size="small" @click="handleDeleteAttachment(att)">删除</el-button>
                    </div>
                  </div>
                </div>
              </el-form-item>

              <!-- 视频上传 -->
              <el-form-item v-if="needsVideoRequired || resultVideos.length" label="回传视频" :required="needsVideoRequired">
                <div class="upload-area">
                  <label class="upload-btn">
                    <input
                      type="file"
                      accept="video/mp4,video/quicktime,video/webm,video/x-msvideo,video/x-matroska"
                      hidden
                      @change="handleFileSelect('result_video', $event)"
                    />
                    {{ uploadingScene === 'result_video' ? '视频上传中...' : '上传视频（单个 ≤ 50MB）' }}
                  </label>
                  <div v-if="resultVideos.length" class="video-list mt-2">
                    <div v-for="att in resultVideos" :key="att.id" class="video-card">
                      <div class="video-row">
                        <span class="att-name">{{ att.fileName }} ({{ formatBytes(att.fileSize) }})</span>
                        <div>
                          <el-button
                            v-if="!mediaPreviewUrls[att.id]"
                            link
                            type="primary"
                            size="small"
                            :loading="mediaLoading[att.id]"
                            @click="loadAttachmentPreview(detail.id, att.id)"
                          >
                            加载播放
                          </el-button>
                          <el-button link type="primary" size="small" @click="downloadAtt(detail.id, att)">下载</el-button>
                          <el-button link type="danger" size="small" @click="handleDeleteAttachment(att)">删除</el-button>
                        </div>
                      </div>
                      <video v-if="mediaPreviewUrls[att.id]" :src="mediaPreviewUrls[att.id]" controls class="video-player" />
                    </div>
                  </div>
                </div>
              </el-form-item>

              <!-- 其它附件 -->
              <el-form-item label="其它回传附件">
                <div class="upload-area">
                  <label class="upload-btn">
                    <input type="file" hidden @change="handleFileSelect('result_attachment', $event)" />
                    {{ uploadingScene === 'result_attachment' ? '上传中...' : '上传文件（≤ 5MB）' }}
                  </label>
                  <div v-if="resultOtherAttachments.length" class="att-list mt-2">
                    <div v-for="att in resultOtherAttachments" :key="att.id" class="att-card">
                      <div class="att-meta">
                        <div class="att-name">{{ att.fileName }}</div>
                        <div class="sub">{{ formatBytes(att.fileSize) }}</div>
                      </div>
                      <el-button link type="primary" size="small" @click="downloadAtt(detail.id, att)">下载</el-button>
                      <el-button link type="danger" size="small" @click="handleDeleteAttachment(att)">删除</el-button>
                    </div>
                  </div>
                </div>
              </el-form-item>

              <!-- 当前生效模板计费试算 -->
              <div class="fee-preview-box">
                <div class="fee-preview-title">完成计费试算（按当前生效模板实时计算）</div>
                <template v-if="liveCalculatedPreview?.error">
                  <el-alert :title="liveCalculatedPreview.error" type="error" :closable="false" show-icon />
                </template>
                <template v-else-if="liveCalculatedPreview">
                  <div class="sub">
                    命中模板：<strong>{{ liveCalculatedPreview.templateName }}</strong>（v{{ liveCalculatedPreview.templateVersion }}）
                    · 计费方式：{{ liveCalculatedPreview.billingModeLabel }}
                  </div>
                  <div v-if="liveCalculatedPreview.isManualQuote" class="mt-2">
                    <el-form-item label="人工报价金额" required style="margin-bottom: 8px">
                      <el-input-number
                        v-model="processForm.manualQuoteAmount"
                        :min="0.01"
                        :precision="2"
                        :step="10"
                        controls-position="right"
                        style="width: 200px"
                      />
                      <span class="sub ml-2">{{ liveCalculatedPreview.currency }}</span>
                    </el-form-item>
                  </div>
                  <div v-else-if="liveCalculatedPreview.durationMissing" class="fee-calc-line sub">
                    请先填写大于 0 的视频时长（分钟），系统将按向上取整分钟数计算费用
                  </div>
                  <div v-else class="fee-calc-line">
                    单价 {{ formatMoney(liveCalculatedPreview.currency, liveCalculatedPreview.unitPrice) }}
                    × 计费数量 {{ liveCalculatedPreview.billableQty }}
                    = <strong class="fee-total">{{ formatMoney(liveCalculatedPreview.currency, liveCalculatedPreview.amount) }}</strong>
                  </div>
                  <el-form-item label="费用备注" style="margin-top: 8px; margin-bottom: 0">
                    <el-input v-model="processForm.feeRemark" maxlength="300" placeholder="可选，随费用明细写入财务账单" />
                  </el-form-item>
                </template>
              </div>

              <div class="process-footer">
                <el-button :loading="actionBusy" @click="handleSaveProgress">保存进度</el-button>
                <el-button
                  type="success"
                  :loading="actionBusy"
                  :disabled="Boolean(liveCalculatedPreview?.error)"
                  @click="handleComplete"
                >
                  完成处理并生成费用
                </el-button>
              </div>
            </el-form>
          </div>

          <el-descriptions v-else :column="2" border size="small" class="mb-3">
            <el-descriptions-item label="当前处理人">{{ detail.assigneeName || '—' }}</el-descriptions-item>
            <el-descriptions-item label="实际完成数量">{{ detail.actualQty ?? '—' }}</el-descriptions-item>
            <el-descriptions-item v-if="detail.checkResult" label="核对结果" :span="2">{{ detail.checkResult }}</el-descriptions-item>
            <el-descriptions-item v-if="detail.diffRemark" label="差异说明" :span="2">{{ detail.diffRemark }}</el-descriptions-item>
            <el-descriptions-item label="处理说明" :span="2">{{ detail.resultSummary || '—' }}</el-descriptions-item>
          </el-descriptions>

          <!-- 只读状态下展示回传照片/视频（包含无处理权限用户查看处理中工单） -->
          <div v-if="!(detail.status === 'processing' && canProcess) && (resultPhotos.length || resultVideos.length || resultOtherAttachments.length)" class="mb-3">
            <div class="sub-title">仓库回传照片 / 视频 / 附件</div>
            <div v-if="resultPhotos.length" class="att-list mb-2">
              <div v-for="att in resultPhotos" :key="att.id" class="att-card">
                <img v-if="mediaPreviewUrls[att.id]" :src="mediaPreviewUrls[att.id]" class="att-thumb" alt="photo" />
                <div class="att-meta">
                  <div class="att-name">{{ att.fileName }}</div>
                  <div class="sub">{{ formatBytes(att.fileSize) }}</div>
                </div>
                <el-button link type="primary" size="small" @click="downloadAtt(detail.id, att)">下载</el-button>
              </div>
            </div>
            <div v-if="resultVideos.length" class="video-list mb-2">
              <div v-for="att in resultVideos" :key="att.id" class="video-card">
                <div class="video-row">
                  <span class="att-name">{{ att.fileName }} ({{ formatBytes(att.fileSize) }})</span>
                  <div>
                    <el-button
                      v-if="!mediaPreviewUrls[att.id]"
                      link
                      type="primary"
                      size="small"
                      :loading="mediaLoading[att.id]"
                      @click="loadAttachmentPreview(detail.id, att.id)"
                    >
                      加载播放
                    </el-button>
                    <el-button link type="primary" size="small" @click="downloadAtt(detail.id, att)">下载</el-button>
                  </div>
                </div>
                <video v-if="mediaPreviewUrls[att.id]" :src="mediaPreviewUrls[att.id]" controls class="video-player" />
              </div>
            </div>
            <div v-if="resultOtherAttachments.length" class="att-list">
              <div v-for="att in resultOtherAttachments" :key="att.id" class="att-card">
                <div class="att-meta">
                  <div class="att-name">{{ att.fileName }}</div>
                  <div class="sub">{{ formatBytes(att.fileSize) }}</div>
                </div>
                <el-button link type="primary" size="small" @click="downloadAtt(detail.id, att)">下载</el-button>
              </div>
            </div>
          </div>

          <!-- 3. 费用明细 -->
          <div class="block-title">三、费用明细（已入账快照）</div>
          <el-table v-if="detail.fees?.length" :data="detail.fees" border size="small" class="mb-3">
            <el-table-column prop="workOrderNo" label="工单号" width="150" />
            <el-table-column prop="serviceLabel" label="服务类型" width="105" />
            <el-table-column label="模板与版本" min-width="140">
              <template #default="{ row }">{{ row.templateName || '—' }} (v{{ row.templateVersion ?? 1 }})</template>
            </el-table-column>
            <el-table-column prop="billingModeLabel" label="计费方式" width="90" />
            <el-table-column label="单价" width="95">
              <template #default="{ row }">{{ row.unitPrice != null ? formatMoney(row.currency, row.unitPrice) : '人工报价' }}</template>
            </el-table-column>
            <el-table-column prop="billableQty" label="数量" width="70" />
            <el-table-column label="金额" width="100">
              <template #default="{ row }"><strong>{{ formatMoney(row.currency, row.amount) }}</strong></template>
            </el-table-column>
            <el-table-column prop="chargeNo" label="财务费用单号" min-width="140" />
          </el-table>
          <div v-else class="empty-inline mb-3">工单尚未完成计费</div>

          <!-- 4. 操作日志 -->
          <div class="block-title">四、操作日志</div>
          <el-timeline v-if="detail.logs?.length">
            <el-timeline-item v-for="log in detail.logs" :key="log.id" :timestamp="fmtTime(log.createdAt)" placement="top">
              <div class="log-line">
                <strong>{{ log.actionLabel }}</strong>
                <el-tag size="small" :type="log.operatorSide === 'oms' ? 'info' : 'primary'" class="ml-2">
                  {{ log.operatorSide === 'oms' ? 'OMS' : 'ERP' }} · {{ log.operatorName }}
                </el-tag>
                <span v-if="log.fromStatus || log.toStatus" class="sub ml-2">
                  {{ log.fromStatusLabel }} → {{ log.toStatusLabel }}
                </span>
              </div>
              <div v-if="log.remark" class="sub mt-1">{{ log.remark }}</div>
            </el-timeline-item>
          </el-timeline>
        </template>
      </div>
    </el-drawer>

    <!-- 指派弹窗 -->
    <el-dialog v-model="assignDialogVisible" title="指派工单处理人" width="420px" destroy-on-close>
      <el-form label-width="88px" size="small">
        <el-form-item label="工单号">
          <span class="mono">{{ assignTarget?.workOrderNo }}</span>
        </el-form-item>
        <el-form-item label="处理人" required>
          <el-select v-model="assignForm.assigneeId" filterable placeholder="选择仓内处理人" style="width: 100%">
            <el-option
              v-for="u in assignees"
              :key="u.id"
              :value="u.id"
              :label="`${u.name}${u.warehouseCode ? ` (${u.warehouseCode})` : ''}${u.workstation ? ` · ${u.workstation}` : ''}`"
            />
          </el-select>
        </el-form-item>
        <el-form-item v-if="assignTarget?.status === 'pending'" label="状态流转">
          <el-checkbox v-model="assignForm.startImmediately">指派后直接进入「处理中」</el-checkbox>
        </el-form-item>
        <el-form-item label="指派备注">
          <el-input v-model="assignForm.remark" maxlength="200" placeholder="可选" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="assignDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="actionBusy" @click="submitAssign">确认指派</el-button>
      </template>
    </el-dialog>

    <!-- 驳回弹窗 -->
    <el-dialog v-model="rejectDialogVisible" title="驳回工单" width="440px" destroy-on-close>
      <el-form label-width="80px" size="small">
        <el-form-item label="驳回原因" required>
          <el-input
            v-model="rejectReason"
            type="textarea"
            :rows="4"
            maxlength="500"
            show-word-limit
            placeholder="请填写清晰的驳回原因，客户在 OMS 端可见"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="rejectDialogVisible = false">取消</el-button>
        <el-button type="danger" :loading="actionBusy" @click="submitReject">确认驳回</el-button>
      </template>
    </el-dialog>
  </el-card>
</template>

<style scoped>
.page-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.page-title { font-size: 16px; font-weight: 600; }
.page-subtitle { margin: 4px 0 0; font-size: 12px; color: var(--el-text-color-secondary); }
.status-tabs { margin-bottom: 12px; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; background: #f8fafc; padding: 12px; border-radius: 8px; border: 1px solid var(--el-border-color-lighter); }
.mono { font-family: Consolas, monospace; }
.sub { font-size: 12px; color: var(--el-text-color-secondary); }
.ml-2 { margin-left: 8px; }
.mt-1 { margin-top: 4px; }
.mt-2 { margin-top: 8px; }
.mb-2 { margin-bottom: 8px; }
.mb-3 { margin-bottom: 12px; }
.drawer-body { padding-bottom: 24px; }
.detail-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; padding-bottom: 12px; border-bottom: 1px solid var(--el-border-color-lighter); }
.detail-service { margin-left: 8px; font-weight: 600; font-size: 15px; }
.detail-actions { display: flex; gap: 8px; }
.block-title { font-weight: 600; font-size: 14px; margin: 14px 0 8px; padding-left: 8px; border-left: 3px solid var(--el-color-primary); }
.sub-title { font-size: 12px; font-weight: 600; margin-bottom: 6px; color: var(--el-text-color-regular); }
.process-box { background: #f8fafc; border: 1px solid var(--el-border-color-lighter); border-radius: 8px; padding: 14px; }
.upload-area { width: 100%; }
.upload-btn { display: inline-flex; align-items: center; padding: 5px 12px; border-radius: 4px; border: 1px dashed var(--el-color-primary); color: var(--el-color-primary); background: #fff; cursor: pointer; font-size: 12px; }
.upload-btn:hover { background: var(--el-color-primary-light-9); }
.att-list { display: flex; flex-direction: column; gap: 8px; width: 100%; }
.att-card { display: flex; align-items: center; gap: 10px; background: #fff; border: 1px solid var(--el-border-color-lighter); border-radius: 6px; padding: 8px 10px; }
.att-thumb { width: 52px; height: 52px; object-fit: cover; border-radius: 4px; border: 1px solid var(--el-border-color-lighter); }
.att-meta { flex: 1; min-width: 0; }
.att-name { font-size: 12px; font-weight: 500; word-break: break-all; }
.video-list { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.video-card { background: #fff; border: 1px solid var(--el-border-color-lighter); border-radius: 6px; padding: 8px 10px; }
.video-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.video-player { width: 100%; max-height: 280px; margin-top: 8px; border-radius: 4px; background: #000; }
.fee-preview-box { background: #fff; border: 1px solid var(--el-color-primary-light-7); border-radius: 6px; padding: 12px; margin-top: 8px; }
.fee-preview-title { font-size: 13px; font-weight: 600; margin-bottom: 6px; color: var(--el-color-primary); }
.fee-calc-line { margin-top: 6px; font-size: 13px; }
.fee-total { font-size: 16px; color: #d97706; }
.process-footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.empty-inline { font-size: 12px; color: var(--el-text-color-secondary); padding: 12px; background: #fafafa; border-radius: 6px; text-align: center; }
.log-line { display: flex; align-items: center; flex-wrap: wrap; }
</style>
