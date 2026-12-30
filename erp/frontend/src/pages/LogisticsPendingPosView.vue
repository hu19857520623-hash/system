<script setup lang="ts">
import { displaySku, displaySkuText } from '@erp/shared/sku-display'
import { userFacingError } from '@erp/shared/user-facing-error'
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { logisticsReceiptApi } from '@/api/client.js'
import { useTablePagination } from '@/composables/useTablePagination.ts'
import ListPagination from '@/components/ListPagination.vue'
import { useAppStore } from '@/stores/app'
import {
  assertReceiptAcknowledgement,
  clearReceiptAttempt,
  readReceiptAttempts,
  saveReceiptAttempt,
  withReceiptAttemptLock,
  receiptContentMismatch,
  type ReceiptAttempt,
} from '@/utils/logisticsReceiptAttempt'

const router = useRouter()
const route = useRoute()
const app = useAppStore()

const canReceive = computed(() => app.hasPerm('logistics_wh.receive'))
const canViewLogisticsWh = computed(() => app.hasPerm('logistics_wh.view'))
const fromPo = computed(() => (typeof route.query.fromPo === 'string' ? route.query.fromPo : ''))

let receiptSessionVersion = 0
onBeforeUnmount(() => { receiptSessionVersion++ })

const pendingPos = ref<any[]>([])
const pendingLoading = ref(false)
const pendingError = ref('')
let pendingLoadVersion = 0

async function loadPendingPos() {
  if (!canReceive.value) return false
  const version = ++pendingLoadVersion
  pendingLoading.value = true
  pendingError.value = ''
  try {
    const res = await logisticsReceiptApi.listPendingPos({})
    if (version !== pendingLoadVersion) return false
    pendingPos.value = res || []
    return true
  } catch (error) {
    if (version === pendingLoadVersion) pendingError.value = `待收货列表未能刷新，请重新读取后操作。${userFacingError(error)}`
    return false
  } finally {
    if (version === pendingLoadVersion) pendingLoading.value = false
  }
}

const filteredPendingPos = computed(() =>
  fromPo.value ? pendingPos.value.filter(row => row.poNo === fromPo.value) : pendingPos.value,
)
const { page: poPage, pageSize: poPageSize, total: poTotal, pagedItems: pagedPending } = useTablePagination(filteredPendingPos)

// ── 登记收货 ──
const receiveVisible = ref(false)
const receiveTarget = ref<any>(null)
const receiveLines = ref<any[]>([])
const receiveRemark = ref('')
const receiveLoading = ref(false)
const receiveBusy = ref(false)
const receiveUncertain = ref(false)
const receiveContentChanged = ref(false)
const receiveFeedback = ref('')
const receiveRequestId = ref('')
const receiveTargetId = ref<number | null>(null)
const receivePayload = ref<any>(null)
const receiveResult = ref<any>(null)
const receiptAttempts = ref<ReceiptAttempt[]>([])
const receiptAttemptError = ref('')

watch([() => app.authenticatedUser?.id, canReceive], () => {
  receiptSessionVersion++
  pendingLoadVersion++
  pendingPos.value = []
  pendingLoading.value = false
  pendingError.value = ''
  receiveVisible.value = false
  receiveTarget.value = null
  receiveTargetId.value = null
  receiveBusy.value = false
  receiveLoading.value = false
  receiptAttempts.value = []
  receiptAttemptError.value = ''
  if (canReceive.value && app.authenticatedUser?.id) {
    refreshReceiptAttempts()
    void loadPendingPos()
  }
}, { flush: 'sync' })

function refreshReceiptAttempts() {
  if (!app.authenticatedUser?.id) return
  try {
    receiptAttempts.value = readReceiptAttempts(localStorage, app.authenticatedUser.id)
    receiptAttemptError.value = ''
  } catch (error) {
    receiptAttemptError.value = userFacingError(error)
  }
}

function openReceiptRecovery(attempt: ReceiptAttempt) {
  if (receiveBusy.value) return
  receiveTargetId.value = attempt.payload.poId
  receiveTarget.value = JSON.parse(JSON.stringify(attempt.target))
  receiveLines.value = JSON.parse(JSON.stringify(attempt.lines))
  receivePayload.value = JSON.parse(JSON.stringify(attempt.payload))
  receiveRemark.value = String(attempt.payload.remark || '')
  receiveRequestId.value = attempt.payload.clientRequestId
  receiveUncertain.value = true
  receiveContentChanged.value = attempt.contentChanged === true
  receiveResult.value = null
  receiveFeedback.value = attempt.contentChanged
    ? '这次收货已用于其他内容。请先核对收货记录，不要重试本次收货。'
    : '上次收货结果待核对。输入已保留，核对并重试将使用同一次操作标识，避免重复入仓。'
  receiveVisible.value = true
}

async function openReceive(requested: any) {
  if (!canReceive.value || receiveBusy.value || receiptAttemptError.value) return
  const sessionVersion = receiptSessionVersion
  refreshReceiptAttempts()
  const pendingAttempt = receiptAttempts.value.find(attempt => attempt.payload.poId === requested.id)
  if (pendingAttempt) { openReceiptRecovery(pendingAttempt); return }
  if (receiptAttemptError.value) return
  receiveVisible.value = true
  receiveLoading.value = true
  receiveTargetId.value = requested.id
  receiveTarget.value = null
  receiveLines.value = []
  receiveFeedback.value = ''
  receiveUncertain.value = false
  receiveContentChanged.value = false
  receivePayload.value = null
  receiveResult.value = null
  receiveRequestId.value = crypto.randomUUID()
  try {
    const loaded = await loadPendingPos()
    if (sessionVersion !== receiptSessionVersion) return
    if (!loaded) { receiveFeedback.value = pendingError.value || '单据读取已更新，请重新读取'; return }
    if (!receiveVisible.value || receiveTargetId.value !== requested.id) return
    const row = pendingPos.value.find(po => po.id === requested.id)
    if (!row) { receiveFeedback.value = '该采购单已收齐或状态已变化，请查看收货记录核对结果'; return }
    if (row.receiptIssue) { receiveFeedback.value = row.receiptIssue; return }
    receiveTarget.value = row
    receiveLines.value = row.lines
      .filter((l: any) => l.pendingQty > 0)
      .map((l: any) => ({
        ...l,
        name: l.name || l.productName || l.sku,
        spec: l.spec || '',
        actualQty: l.pendingQty,
        damagedQty: 0,
        _prevDamagedQty: 0,
        qcStatus: 'pass',
        qcRemark: '',
      }))
    receiveRemark.value = ''
  } finally {
    if (sessionVersion === receiptSessionVersion) receiveLoading.value = false
  }
}

function onDamagedChange(row: any) {
  const pending = Number(row.pendingQty) || 0
  const prevDamaged = Number(row._prevDamagedQty ?? 0)
  let damaged = Math.max(0, Number(row.damagedQty) || 0)
  damaged = Math.min(damaged, pending)
  row.damagedQty = damaged

  const delta = damaged - prevDamaged
  let actual = Number(row.actualQty) || 0
  if (delta !== 0) actual = Math.max(0, actual - delta)
  if (actual + damaged > pending) actual = Math.max(0, pending - damaged)
  row.actualQty = actual
  row._prevDamagedQty = damaged

  if (row.damagedQty > 0 && row.qcStatus === 'pass') row.qcStatus = 'fail'
}

function onActualChange(row: any) {
  const pending = Number(row.pendingQty) || 0
  let actual = Math.max(0, Number(row.actualQty) || 0)
  actual = Math.min(actual, pending)
  row.actualQty = actual
  const maxDamaged = Math.max(0, pending - actual)
  if ((Number(row.damagedQty) || 0) > maxDamaged) {
    row.damagedQty = maxDamaged
    row._prevDamagedQty = maxDamaged
  }
}

async function submitReceive(replay = false) {
  if (!receiveTarget.value || receiveBusy.value || receiveLoading.value || receiveResult.value || (!replay && receiveUncertain.value)) return
  const userId = app.authenticatedUser?.id
  if (!userId || !canReceive.value) return
  const sessionVersion = receiptSessionVersion
  const current = () => receiptSessionVersion === sessionVersion
  receiveFeedback.value = ''
  const items = receiveLines.value.filter(l => l.actualQty > 0 || l.damagedQty > 0)
  if (!replay && !items.length) { receiveFeedback.value = '请填写良品实收或破损数量'; return }
  for (const l of items) {
    if (![l.actualQty, l.damagedQty].every(qty => Number.isSafeInteger(Number(qty)) && Number(qty) >= 0 && Number(qty) <= 2147483647)) {
      receiveFeedback.value = '良品实收和破损数量须为非负整数'
      return
    }
    if (l.actualQty + l.damagedQty > l.pendingQty) {
      receiveFeedback.value = displaySkuText(`${displaySku(l)} 良品与破损合计超过待收 ${l.pendingQty}`)
      return
    }
  }
  receiveBusy.value = true
  try {
    await withReceiptAttemptLock(userId, async () => {
      if (!current()) return
      await sendReceipt(userId)
    })
  } catch (error) {
    if (current()) { receiveFeedback.value = userFacingError(error); refreshReceiptAttempts() }
  } finally {
    if (current()) receiveBusy.value = false
  }

  async function sendReceipt(actorId: number) {
    let sent = false
    try {
      const payload = replay ? receivePayload.value : {
        poId: receiveTarget.value.id,
        warehouseCode: receiveTarget.value.warehouseCode,
        remark: receiveRemark.value,
        clientRequestId: receiveRequestId.value,
        items: items.map(l => ({
          poItemId: l.id,
          sku: l.sku,
          actualQty: l.actualQty,
          expectedPendingQty: l.pendingQty,
          damagedQty: l.damagedQty || 0,
          qcStatus: l.qcStatus,
          qcRemark: l.qcRemark || undefined,
        })),
      }
      if (!payload) throw new Error('本次收货核对信息缺失，请重新读取单据')
      saveReceiptAttempt(localStorage, actorId, { payload, target: receiveTarget.value, lines: receiveLines.value })
      receivePayload.value = JSON.parse(JSON.stringify(payload))
      sent = true
      const result = await logisticsReceiptApi.create(payload)
      if (!current()) return
      assertReceiptAcknowledgement(result, payload)
      receiveResult.value = result
      receiveUncertain.value = false
      receiveContentChanged.value = false
      receiveFeedback.value = `${result.duplicate ? '已核对原收货记录' : '本次收货已确认'}：${result.receiptNo}。${result.poStatus === 'received' ? '采购单已收齐，良品已入中转仓库存' : '仍有待收数量，可返回列表继续收货'}。破损件单独记录，不增加可用库存。`
      try {
        clearReceiptAttempt(localStorage, actorId, payload.poId, payload.clientRequestId)
      } catch {
        receiveFeedback.value += ' 本地核对信息暂未清除，可使用原操作标识再次核对。'
      }
      refreshReceiptAttempts()
      await loadPendingPos()
    } catch (error) {
      if (!current()) return
      const status = Number((error as { status?: unknown })?.status)
      const text = `${error instanceof Error ? error.message : ''} ${userFacingError(error)}`
      if (receiptContentMismatch(text) && receivePayload.value && receiveTarget.value) {
        receiveUncertain.value = true
        receiveContentChanged.value = true
        try {
          saveReceiptAttempt(localStorage, actorId, { payload: receivePayload.value, target: receiveTarget.value, lines: receiveLines.value, contentChanged: true })
        } catch {
          // 原请求仍在，页面仍可结束。
        }
        receiveFeedback.value = `${userFacingError(error)}。请先核对收货记录，不要重试本次收货。`
        refreshReceiptAttempts()
        return
      }
      receiveContentChanged.value = false
      receiveUncertain.value = (sent || replay) && !(status === 400 || status === 412 || status === 422)
      receiveFeedback.value = receiveUncertain.value ? `收货结果暂无法确定，请核对并重试本次收货。${userFacingError(error)}` : userFacingError(error)
      if (!receiveUncertain.value && receivePayload.value) {
        try { clearReceiptAttempt(localStorage, actorId, receivePayload.value.poId, receivePayload.value.clientRequestId) } catch { /* retain safe replay metadata */ }
      }
      refreshReceiptAttempts()
      if (status === 412) receiveTarget.value = null
    }
  }
}

function endMismatchedReceipt() {
  const payload = receivePayload.value
  if (!receiveContentChanged.value || receiveBusy.value || !payload || !app.authenticatedUser) return
  try {
    clearReceiptAttempt(localStorage, app.authenticatedUser.id, payload.poId, payload.clientRequestId)
  } catch (error) {
    receiveFeedback.value = userFacingError(error)
    return
  }
  receiveContentChanged.value = false
  receiveUncertain.value = false
  receivePayload.value = null
  refreshReceiptAttempts()
  receiveFeedback.value = '已结束这次未能入账的收货。请先核对收货记录；若没有入仓，可以重新登记。'
}

function goReceipts() {
  if (receiveBusy.value) return
  const wh = receiveTarget.value?.warehouseCode
  receiveVisible.value = false
  router.push({ path: '/logistics-wh', query: { tab: 'receipts', ...(wh ? { wh } : {}) } })
}

function goLogisticsInventory() {
  if (receiveBusy.value) return
  receiveVisible.value = false
  router.push('/logistics-inventory')
}

onMounted(() => {
  loadPendingPos()
  refreshReceiptAttempts()
})
</script>

<template>
  <el-card>
    <template #header>
      <div class="page-header">
        <span class="page-title">待收货采购单</span>
        <div class="header-actions">
          <el-button size="small" :loading="pendingLoading" :disabled="receiveBusy" @click="loadPendingPos">重新读取待收货</el-button>
          <el-button v-if="canViewLogisticsWh" size="small" @click="goReceipts">查看收货记录</el-button>
          <el-button v-if="canViewLogisticsWh" size="small" @click="goLogisticsInventory">查看中转仓库存</el-button>
        </div>
      </div>
    </template>

    <el-alert v-if="receiptAttemptError" :title="receiptAttemptError" type="warning" :closable="false" role="alert" style="margin-bottom:12px" />
    <div v-if="canReceive && receiptAttempts.length" style="margin-bottom:12px">
      <p>有收货结果尚待核对。请先核对原操作，避免重复登记。</p>
      <el-button v-for="attempt in receiptAttempts" :key="attempt.payload.clientRequestId" :disabled="receiveBusy" @click="openReceiptRecovery(attempt)">核对收货 · {{ attempt.target.poNo }}</el-button>
    </div>

    <div v-if="fromPo" style="margin-bottom:12px">
      <p>当前采购单：{{ fromPo }}。可登记本次到货数量，确认收货后增加中转仓库存。</p>
      <el-button @click="router.push({ path: '/purchase', query: { poNo: fromPo } })">返回采购订单</el-button>
      <el-button @click="router.replace('/logistics-wh/pending')">查看全部待收货</el-button>
    </div>

    <el-alert type="info" :closable="false" show-icon style="margin-bottom:12px">
      采购审核通过的采购单，供应商送货至<strong>物流中转仓</strong>后在此登记收货。良品与破损均计入已收数量，只有良品增加可用库存；破损件单独留档。
    </el-alert>
    <el-alert v-if="pendingError" :title="pendingError" type="warning" :closable="false" role="alert" style="margin-bottom:12px" />

    <el-table v-loading="pendingLoading" :data="pagedPending" stripe border size="small" style="width: 100%">
      <el-table-column prop="poNo" label="采购单号" width="150">
        <template #default="{ row }"><span style="font-family:var(--font-mono);font-size:12px;color:#2563eb">{{ row.poNo }}</span></template>
      </el-table-column>
      <el-table-column prop="supplier" label="供应商" min-width="140" />
      <el-table-column prop="warehouseCode" label="目标中转仓" width="110" />
      <el-table-column prop="skuCount" label="待收 SKU" width="90" align="center" />
      <el-table-column label="SKU / 待收" min-width="220">
        <template #default="{ row }">
          <div v-for="item in row.lines" :key="item.id" class="line-preview">
            <span class="mono">{{ displaySku(item) }}</span>
            <span v-if="item.name" class="line-name" :title="item.name">{{ item.name }}</span>
            <span class="line-pending">× {{ item.pendingQty.toLocaleString() }}</span>
          </div>
          <span v-if="row.receiptIssue" style="color:var(--el-color-danger)">{{ row.receiptIssue }}</span>
        </template>
      </el-table-column>
      <el-table-column label="金额 (RMB)" width="120" align="right">
        <template #default="{ row }">¥ {{ row.amount.toLocaleString() }}</template>
      </el-table-column>
      <el-table-column prop="expectedArrival" label="预计到货" width="100" />
      <el-table-column label="操作" width="120" fixed="right">
        <template #default="{ row }">
          <el-button v-if="canReceive" type="primary" size="small" link :disabled="pendingLoading || receiveBusy || Boolean(pendingError) || Boolean(row.receiptIssue) || Boolean(receiptAttemptError)" @click="openReceive(row)">登记收货</el-button>
        </template>
      </el-table-column>
    </el-table>
    <ListPagination v-model:page="poPage" v-model:page-size="poPageSize" :total="poTotal" />
  </el-card>

  <!-- 登记收货 -->
  <el-dialog
    v-model="receiveVisible"
    :title="'登记收货 · ' + (receiveTarget?.poNo || '')"
    width="960px"
    class="receive-dialog"
    destroy-on-close
    :close-on-click-modal="!receiveBusy"
    :close-on-press-escape="!receiveBusy"
    :show-close="!receiveBusy"
  >
    <el-alert v-if="receiveFeedback" :title="receiveFeedback" :type="receiveResult ? 'success' : 'warning'" :closable="false" role="alert" style="margin-bottom:12px" />
    <el-button v-if="!receiveTarget && !receiveLoading && receiveTargetId" @click="openReceive({ id: receiveTargetId })">重新读取单据</el-button>
    <div v-loading="receiveLoading" style="min-height:80px">
      <template v-if="receiveTarget">
        <el-text>良品与破损计入采购单已收数量，破损不进入可用库存。可分批登记实际到货。</el-text>
        <el-descriptions :column="3" border size="small" class="receive-summary">
          <el-descriptions-item label="供应商" :span="2">{{ receiveTarget.supplier }}</el-descriptions-item>
          <el-descriptions-item label="目标仓库">{{ receiveTarget.warehouseCode }}</el-descriptions-item>
          <el-descriptions-item label="预计到货">{{ receiveTarget.expectedArrival || '—' }}</el-descriptions-item>
          <el-descriptions-item label="订单金额">¥ {{ receiveTarget.amount?.toLocaleString?.() ?? receiveTarget.amount }}</el-descriptions-item>
          <el-descriptions-item label="待收 SKU">{{ receiveTarget.skuCount }} 种</el-descriptions-item>
        </el-descriptions>
        <div class="receive-table-wrap">
          <el-table :data="receiveLines" size="small" border stripe style="width:100%">
            <el-table-column prop="sku" label="SKU" width="118" fixed="left" show-overflow-tooltip>
              <template #default="{ row }">
                <span class="mono">{{ displaySku(row) }}</span>
              </template>
            </el-table-column>
            <el-table-column prop="name" label="商品名" min-width="160" show-overflow-tooltip />
            <el-table-column prop="spec" label="规格" width="88" show-overflow-tooltip>
              <template #default="{ row }">{{ row.spec || '—' }}</template>
            </el-table-column>
            <el-table-column :label="receiveResult || receiveUncertain ? '提交前采购/已收/待收' : '采购/已收(含破损)/待收'" width="155" align="center">
              <template #default="{ row }">
                <span class="qty-cell">{{ row.quantity?.toLocaleString?.() ?? row.quantity }}</span>
                <span class="qty-sep">/</span>
                <span class="qty-cell muted">{{ row.receivedQty?.toLocaleString?.() ?? row.receivedQty }}</span>
                <span class="qty-sep">/</span>
                <strong class="qty-pending">{{ row.pendingQty.toLocaleString() }}</strong>
              </template>
            </el-table-column>
            <el-table-column label="良品实收" width="120" align="center">
              <template #default="{ row }">
                <el-input-number
                  v-model="row.actualQty"
                  :aria-label="`${row.sku} 良品实收`"
                  :disabled="receiveBusy || receiveUncertain || Boolean(receiveResult)"
                  :min="0"
                  :max="Math.max(0, row.pendingQty - (row.damagedQty || 0))"
                  size="small"
                  controls-position="right"
                  class="receive-qty-input"
                  @change="onActualChange(row)"
                />
              </template>
            </el-table-column>
            <el-table-column label="破损" width="112" align="center">
              <template #default="{ row }">
                <el-input-number
                  v-model="row.damagedQty"
                  :aria-label="`${row.sku} 破损数量`"
                  :disabled="receiveBusy || receiveUncertain || Boolean(receiveResult)"
                  :min="0"
                  :max="row.pendingQty"
                  size="small"
                  controls-position="right"
                  class="receive-qty-input"
                  @change="onDamagedChange(row)"
                />
              </template>
            </el-table-column>
            <el-table-column label="质检" width="96" align="center">
              <template #default="{ row }">
                <el-select v-model="row.qcStatus" :aria-label="`${row.sku} 质检结论`" :disabled="receiveBusy || receiveUncertain || Boolean(receiveResult) || row.damagedQty > 0" size="small" class="receive-qc-select">
                  <el-option label="通过" value="pass" />
                  <el-option label="异常" value="fail" />
                </el-select>
              </template>
            </el-table-column>
            <el-table-column label="质检备注" min-width="140">
              <template #default="{ row }">
                <el-input v-model="row.qcRemark" :disabled="receiveBusy || receiveUncertain || Boolean(receiveResult)" size="small" placeholder="破损说明等" clearable />
              </template>
            </el-table-column>
          </el-table>
        </div>
        <el-input v-model="receiveRemark" :disabled="receiveBusy || receiveUncertain || Boolean(receiveResult)" type="textarea" :rows="2" placeholder="整单备注（可选）" class="receive-remark" />
      </template>
    </div>
    <template #footer>
      <el-button :disabled="receiveBusy" @click="receiveVisible = false">返回列表</el-button>
      <template v-if="receiveResult">
        <el-button v-if="receiveResult.poStatus !== 'received'" type="primary" :disabled="receiveBusy" @click="openReceive({ id: receiveTarget.id })">继续本单收货</el-button>
        <el-button v-if="canViewLogisticsWh" @click="goReceipts">查看收货记录</el-button>
        <el-button v-if="canViewLogisticsWh" type="primary" @click="goLogisticsInventory">查看中转仓库存</el-button>
      </template>
      <el-button v-else-if="receiveUncertain && !receiveContentChanged" type="primary" :loading="receiveBusy" @click="submitReceive(true)">核对并重试本次收货</el-button>
      <el-button v-else-if="receiveContentChanged" :disabled="receiveBusy" @click="endMismatchedReceipt">已核对记录，结束本次</el-button>
      <el-button v-else type="primary" :loading="receiveBusy" :disabled="receiveLoading || !receiveTarget" @click="submitReceive()">确认收货入仓</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.page-header { display:flex; align-items:center; justify-content:space-between; }
.page-title { font-weight:600; font-size:15px; }
.header-actions { display:flex; gap:8px; align-items:center; }
.mono { font-family: var(--font-mono); font-size: 12px; }
.line-preview { display:flex; align-items:center; gap:6px; line-height:22px; flex-wrap:wrap; }
.line-name { max-width:120px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; color:#64748b; }
.line-pending { color:#1f9d92; font-size:12px; white-space:nowrap; }
.receive-summary { margin-bottom: 12px; }
.receive-table-wrap { width:100%; overflow-x:auto; margin-bottom:12px; }
.receive-table-wrap :deep(.el-table) { min-width: 880px; }
.receive-qty-input { width: 100%; max-width: 108px; }
.receive-qty-input :deep(.el-input__wrapper) { padding-left: 8px; padding-right: 28px; }
.receive-qc-select { width: 100%; }
.receive-remark { margin-top: 4px; }
:deep(.receive-dialog) { max-width: 96vw; }
:deep(.receive-dialog .el-dialog__body) { padding-top: 12px; }
:deep(.el-table) { width: 100%; }
</style>
