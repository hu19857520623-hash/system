<script setup lang="ts">
import { ref, watch, onMounted } from 'vue'
import { ElMessage } from 'element-plus'
import { inboundApi } from '@/api/client.js'
import { fmtTime } from '@/api/mappers.ts'
import { userFacingError } from '@erp/shared/user-facing-error'
import ListPagination from '@/components/ListPagination.vue'
import { useAppStore } from '@/stores/app'

const props = defineProps<{
  mode: 'boxes' | 'discrepancies' | 'exceptions' | 'void_logs'
}>()

const emit = defineEmits<{
  (e: 'counts-updated', payload: { unreadDiscrepancies?: number; pendingExceptions?: number }): void
}>()

const app = useAppStore()
const canResolve = app.hasPerm('inbound.handle_exception')

const keyword = ref('')
const statusFilter = ref('all')
const typeFilter = ref('all')
const page = ref(1)
const pageSize = ref(20)
const total = ref(0)
const loading = ref(false)
const rows = ref<any[]>([])

// 异常解除对话框
const resolveVisible = ref(false)
const resolveTarget = ref<any>(null)
const resolveText = ref('')
const resolving = ref(false)

// 单箱详情追溯抽屉
const traceVisible = ref(false)
const traceLoading = ref(false)
const traceData = ref<any>(null)

const WORK_STATUS_TAG: Record<string, { label: string; type: string }> = {
  pending_receive: { label: '待收货', type: 'info' },
  pending_count: { label: '待清点', type: 'warning' },
  counting: { label: '清点中', type: 'warning' },
  pending_putaway: { label: '待上架', type: 'primary' },
  shelved: { label: '已上架', type: 'success' },
  exception_pending: { label: '异常待处理', type: 'danger' },
  exception_resolved: { label: '待重清点', type: 'warning' },
  voided: { label: '已作废', type: 'info' },
}

const INV_STATUS_LABEL: Record<string, string> = {
  none: '未入库',
  in_stock: '在库',
  partial_out: '部分出库',
  empty: '已清空',
  archived: '已归档',
}

async function load() {
  loading.value = true
  try {
    if (props.mode === 'boxes') {
      const res = await inboundApi.ecomSearchBoxes({
        page: page.value,
        pageSize: pageSize.value,
        keyword: keyword.value.trim() || undefined,
        workStatus: statusFilter.value !== 'all' ? statusFilter.value : undefined,
      })
      rows.value = res.items || []
      total.value = res.total || 0
    } else if (props.mode === 'discrepancies') {
      const res = await inboundApi.ecomListDiscrepancies({
        page: page.value,
        pageSize: pageSize.value,
        keyword: keyword.value.trim() || undefined,
        discrepancyType: typeFilter.value !== 'all' ? typeFilter.value : undefined,
      })
      rows.value = res.items || []
      total.value = res.total || 0
      emit('counts-updated', { unreadDiscrepancies: res.unreadCount ?? 0 })
    } else if (props.mode === 'void_logs') {
      const res = await inboundApi.ecomListVoidLogs({
        page: page.value,
        pageSize: pageSize.value,
        keyword: keyword.value.trim() || undefined,
      })
      rows.value = res.items || []
      total.value = res.total || 0
    } else {
      const res = await inboundApi.ecomListExceptions({
        page: page.value,
        pageSize: pageSize.value,
        keyword: keyword.value.trim() || undefined,
        status: statusFilter.value !== 'all' ? statusFilter.value : undefined,
        exceptionType: typeFilter.value !== 'all' ? typeFilter.value : undefined,
      })
      rows.value = res.items || []
      total.value = res.total || 0
      emit('counts-updated', { pendingExceptions: res.pendingCount ?? 0 })
    }
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    loading.value = false
  }
}

async function openTrace(boxCode: string) {
  traceVisible.value = true
  traceLoading.value = true
  traceData.value = null
  try {
    traceData.value = await inboundApi.ecomGetBoxStatus(boxCode)
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    traceLoading.value = false
  }
}

async function reprintLabel(boxCode: string) {
  try {
    await inboundApi.ecomReprintBoxLabel(boxCode)
    ElMessage.success(`已下载外箱标 ${boxCode}（沿用原箱码）`)
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

async function acknowledgeDiff(row: any) {
  try {
    await inboundApi.ecomAcknowledgeDiscrepancy(row.id)
    ElMessage.success('已确认差异通知')
    await load()
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

function openResolve(row: any) {
  resolveTarget.value = row
  resolveText.value = ''
  resolveVisible.value = true
}

async function submitResolve() {
  if (!resolveTarget.value || resolveText.value.trim().length < 2) {
    ElMessage.warning('请填写至少2个字的异常处理说明')
    return
  }
  resolving.value = true
  try {
    const res = await inboundApi.ecomResolveException(resolveTarget.value.id, {
      resolution: resolveText.value.trim(),
      clientRequestId: crypto.randomUUID(),
    })
    ElMessage.success(res.message || '异常已解除')
    resolveVisible.value = false
    await load()
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    resolving.value = false
  }
}

watch(() => props.mode, () => {
  page.value = 1
  statusFilter.value = 'all'
  typeFilter.value = 'all'
  void load()
})
watch([statusFilter, typeFilter], () => { page.value = 1; void load() })
watch([page, pageSize], load)
onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <div>
    <div class="filter-bar">
      <el-input
        v-model="keyword"
        placeholder="外箱标 / 入库单号 / SKU / 客户"
        clearable
        size="small"
        style="width: 260px"
        @keyup.enter="page = 1; load()"
      />
      <el-select v-if="mode === 'boxes'" v-model="statusFilter" size="small" style="width: 140px">
        <el-option label="全部状态" value="all" />
        <el-option label="待收货" value="pending_receive" />
        <el-option label="待清点" value="pending_count" />
        <el-option label="清点中" value="counting" />
        <el-option label="待上架" value="pending_putaway" />
        <el-option label="已上架" value="shelved" />
        <el-option label="异常待处理" value="exception_pending" />
        <el-option label="待重清点" value="exception_resolved" />
        <el-option label="已作废" value="voided" />
      </el-select>
      <el-select v-if="mode === 'discrepancies'" v-model="typeFilter" size="small" style="width: 130px">
        <el-option label="全部差异" value="all" />
        <el-option label="少收" value="short" />
        <el-option label="多收" value="over" />
        <el-option label="空箱" value="empty" />
      </el-select>
      <el-select v-if="mode === 'exceptions'" v-model="statusFilter" size="small" style="width: 130px">
        <el-option label="全部状态" value="all" />
        <el-option label="待处理" value="pending" />
        <el-option label="待重清点" value="recount_pending" />
        <el-option label="已闭环" value="closed" />
      </el-select>
      <el-select v-if="mode === 'exceptions'" v-model="typeFilter" size="small" style="width: 130px">
        <el-option label="全部异常类型" value="all" />
        <el-option label="混装" value="mixed_box" />
        <el-option label="错货" value="wrong_goods" />
        <el-option label="破损" value="damaged" />
        <el-option label="空箱" value="empty_box" />
        <el-option label="外箱标损坏" value="label_damaged" />
        <el-option label="作废单异常到货" value="voided_arrival" />
      </el-select>
      <el-button type="primary" size="small" @click="page = 1; load()">查询</el-button>
    </div>

    <!-- 外箱追溯列表 -->
    <el-table v-if="mode === 'boxes'" v-loading="loading" :data="rows" border stripe size="small">
      <el-table-column prop="boxCode" label="外箱标" min-width="170">
        <template #default="{ row }">
          <el-button link type="primary" class="mono" @click="openTrace(row.boxCode)">{{ row.boxCode }}</el-button>
        </template>
      </el-table-column>
      <el-table-column prop="inboundNo" label="入库单号" min-width="145"><template #default="{ row }"><span class="mono">{{ row.inboundNo }}</span></template></el-table-column>
      <el-table-column prop="customerCode" label="客户" width="95"><template #default="{ row }"><span class="mono">{{ row.customerCode || '—' }}</span></template></el-table-column>
      <el-table-column prop="sku" label="SKU" min-width="140"><template #default="{ row }"><span class="mono">{{ row.sku || '—' }}</span></template></el-table-column>
      <el-table-column prop="forecastQty" label="预报" width="68" align="right" />
      <el-table-column label="实收" width="68" align="right"><template #default="{ row }">{{ row.actualQty ?? '—' }}</template></el-table-column>
      <el-table-column label="差异" width="68" align="right">
        <template #default="{ row }">
          <span :class="row.diffQty < 0 ? 'text-err' : row.diffQty > 0 ? 'text-warn' : ''">{{ row.diffQty > 0 ? `+${row.diffQty}` : row.diffQty }}</span>
        </template>
      </el-table-column>
      <el-table-column prop="putawayQty" label="上架" width="68" align="right" />
      <el-table-column prop="remainingQty" label="剩余" width="68" align="right" />
      <el-table-column label="库位" width="100"><template #default="{ row }"><span class="mono">{{ row.locationCode || '—' }}</span></template></el-table-column>
      <el-table-column label="作业状态" width="102" align="center">
        <template #default="{ row }">
          <el-tag size="small" :type="(WORK_STATUS_TAG[row.workStatus]?.type || 'info') as any">{{ WORK_STATUS_TAG[row.workStatus]?.label || row.workStatus }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="库存状态" width="84" align="center">
        <template #default="{ row }">{{ INV_STATUS_LABEL[row.inventoryStatus] || row.inventoryStatus }}</template>
      </el-table-column>
      <el-table-column label="操作" width="128" fixed="right" align="center">
        <template #default="{ row }">
          <el-button link type="primary" size="small" @click="openTrace(row.boxCode)">追溯</el-button>
          <el-button v-if="row.workStatus !== 'voided'" link type="primary" size="small" @click="reprintLabel(row.boxCode)">补打箱标</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 数量差异通知列表 -->
    <el-table v-if="mode === 'discrepancies'" v-loading="loading" :data="rows" border stripe size="small">
      <el-table-column prop="inboundNo" label="入库单号" min-width="145"><template #default="{ row }"><span class="mono">{{ row.inboundNo }}</span></template></el-table-column>
      <el-table-column prop="boxCode" label="外箱标" min-width="165">
        <template #default="{ row }"><el-button link type="primary" class="mono" @click="openTrace(row.boxCode)">{{ row.boxCode }}</el-button></template>
      </el-table-column>
      <el-table-column prop="customerCode" label="客户" width="95" />
      <el-table-column prop="sku" label="SKU" min-width="140"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
      <el-table-column prop="forecastQty" label="预报数量" width="85" align="right" />
      <el-table-column prop="actualQty" label="实收数量" width="85" align="right" />
      <el-table-column label="差异数量" width="88" align="right">
        <template #default="{ row }">
          <el-tag size="small" :type="row.diffQty < 0 ? 'danger' : 'warning'">{{ row.diffQty > 0 ? `+${row.diffQty}` : row.diffQty }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="operatorName" label="操作人员" width="96" />
      <el-table-column label="操作时间" width="142"><template #default="{ row }">{{ fmtTime(row.createdAt) }}</template></el-table-column>
      <el-table-column label="通知状态" width="106" fixed="right" align="center">
        <template #default="{ row }">
          <el-tag v-if="row.acknowledged" size="small" type="success">已确认</el-tag>
          <el-button v-else link type="primary" size="small" @click="acknowledgeDiff(row)">确认知晓</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 异常箱管理列表 -->
    <el-table v-if="mode === 'exceptions'" v-loading="loading" :data="rows" border stripe size="small">
      <el-table-column prop="inboundNo" label="入库单号" min-width="145"><template #default="{ row }"><span class="mono">{{ row.inboundNo }}</span></template></el-table-column>
      <el-table-column prop="boxCode" label="外箱标" min-width="165">
        <template #default="{ row }"><el-button link type="primary" class="mono" @click="openTrace(row.boxCode)">{{ row.boxCode }}</el-button></template>
      </el-table-column>
      <el-table-column prop="sku" label="SKU" min-width="135"><template #default="{ row }"><span class="mono">{{ row.sku || '—' }}</span></template></el-table-column>
      <el-table-column prop="exceptionTypeLabel" label="异常类型" width="96" align="center">
        <template #default="{ row }"><el-tag size="small" :type="row.blocking ? 'danger' : 'warning'">{{ row.exceptionTypeLabel }}</el-tag></template>
      </el-table-column>
      <el-table-column prop="description" label="异常说明" min-width="160" show-overflow-tooltip />
      <el-table-column prop="reportedByName" label="登记人" width="88" />
      <el-table-column label="登记时间" width="140"><template #default="{ row }">{{ fmtTime(row.reportedAt) }}</template></el-table-column>
      <el-table-column label="状态" width="96" align="center">
        <template #default="{ row }">
          <el-tag size="small" :type="row.status === 'pending' ? 'danger' : row.status === 'recount_pending' ? 'warning' : 'success'">
            {{ row.status === 'pending' ? '待处理' : row.status === 'recount_pending' ? '待重清点' : '已闭环' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="resolution" label="处理结果" min-width="140" show-overflow-tooltip />
      <el-table-column label="操作" width="148" fixed="right" align="center">
        <template #default="{ row }">
          <el-button v-if="row.status === 'pending' && canResolve" link type="primary" size="small" @click="openResolve(row)">处理解除</el-button>
          <el-button v-if="row.exceptionType !== 'voided_arrival'" link type="primary" size="small" @click="reprintLabel(row.boxCode)">补打箱标</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 入库单作废审计记录 -->
    <el-table v-if="mode === 'void_logs'" v-loading="loading" :data="rows" border stripe size="small">
      <el-table-column prop="inboundNo" label="入库单号" min-width="150"><template #default="{ row }"><span class="mono">{{ row.inboundNo }}</span></template></el-table-column>
      <el-table-column prop="customerCode" label="客户编号" width="100"><template #default="{ row }"><span class="mono">{{ row.customerCode || '—' }}</span></template></el-table-column>
      <el-table-column prop="operatorName" label="操作人员" width="110" />
      <el-table-column prop="operatorAccount" label="操作账号" width="120" />
      <el-table-column label="操作时间" width="148"><template #default="{ row }">{{ fmtTime(row.operatedAt || row.createdAt) }}</template></el-table-column>
      <el-table-column prop="source" label="操作来源" width="130">
        <template #default="{ row }">{{ row.source === 'oms_admin' ? 'OMS 管理员' : 'OMS 客户自主作废' }}</template>
      </el-table-column>
      <el-table-column label="预报箱数/数量" width="120" align="right">
        <template #default="{ row }">{{ row.forecastBoxCount }} 箱 / {{ row.forecastQty }} 件</template>
      </el-table-column>
      <el-table-column label="未发货确认" width="96" align="center">
        <template #default="{ row }"><el-tag size="small" :type="row.confirmNotShipped ? 'success' : 'info'">{{ row.confirmNotShipped ? '已确认' : '—' }}</el-tag></template>
      </el-table-column>
      <el-table-column label="作废外箱码" min-width="180" show-overflow-tooltip>
        <template #default="{ row }"><span class="mono">{{ (row.boxCodes || []).join(', ') || '—' }}</span></template>
      </el-table-column>
    </el-table>

    <ListPagination v-model:page="page" v-model:page-size="pageSize" :total="total" />

    <!-- 异常处理对话框 -->
    <el-dialog v-model="resolveVisible" :title="`处理异常箱 · ${resolveTarget?.boxCode || ''}`" width="520px">
      <el-alert type="info" :closable="false" show-icon style="margin-bottom: 12px" title="解除阻断异常后，该箱将进入「待重新清点」状态，须由仓库人员重新核对实物并清点确认后方可上架。" />
      <el-form label-width="90px">
        <el-form-item label="异常类型">{{ resolveTarget?.exceptionTypeLabel }}</el-form-item>
        <el-form-item label="异常说明">{{ resolveTarget?.description || '—' }}</el-form-item>
        <el-form-item label="处理结果" required>
          <el-input v-model="resolveText" type="textarea" :rows="3" maxlength="500" show-word-limit placeholder="填写异常核实与处理结果（至少2字）" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="resolveVisible = false">取消</el-button>
        <el-button type="primary" :loading="resolving" @click="submitResolve">确认解除异常</el-button>
      </template>
    </el-dialog>

    <!-- 外箱全生命周期追溯对话框 -->
    <el-dialog v-model="traceVisible" :title="`外箱全流程追溯 · ${traceData?.boxCode || ''}`" width="760px">
      <div v-loading="traceLoading">
        <template v-if="traceData">
          <el-descriptions :column="3" border size="small">
            <el-descriptions-item label="外箱标"><span class="mono">{{ traceData.boxCode }}</span></el-descriptions-item>
            <el-descriptions-item label="入库单号"><span class="mono">{{ traceData.inboundNo }}</span></el-descriptions-item>
            <el-descriptions-item label="客户"><span class="mono">{{ traceData.customerCode || '—' }}</span></el-descriptions-item>
            <el-descriptions-item label="仓库"><span class="mono">{{ traceData.warehouseCode }}</span></el-descriptions-item>
            <el-descriptions-item label="SKU"><span class="mono">{{ traceData.sku }}</span></el-descriptions-item>
            <el-descriptions-item label="作业状态"><el-tag size="small">{{ traceData.workStatusLabel }}</el-tag></el-descriptions-item>
            <el-descriptions-item label="预报 / 实收 / 差异">{{ traceData.forecastQty }} / {{ traceData.actualQty ?? '—' }} / {{ traceData.diffQty }}</el-descriptions-item>
            <el-descriptions-item label="上架 / 已出 / 剩余">{{ traceData.putawayQty }} / {{ traceData.outboundQty }} / {{ traceData.remainingQty }}</el-descriptions-item>
            <el-descriptions-item label="所在库位"><span class="mono">{{ traceData.locationCode || '—' }}</span></el-descriptions-item>
            <el-descriptions-item label="收货人 / 时间">{{ traceData.receivedByName || '—' }} · {{ traceData.receivedAt ? fmtTime(traceData.receivedAt) : '—' }}</el-descriptions-item>
            <el-descriptions-item label="清点人 / 时间">{{ traceData.countedByName || '—' }} · {{ traceData.countedAt ? fmtTime(traceData.countedAt) : '—' }}</el-descriptions-item>
            <el-descriptions-item label="上架人 / 时间">{{ traceData.putawayByName || '—' }} · {{ traceData.putawayAt ? fmtTime(traceData.putawayAt) : '—' }}</el-descriptions-item>
          </el-descriptions>
          <div v-if="traceData.operationLogs?.length" style="margin-top: 14px">
            <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">操作日志</div>
            <el-table :data="traceData.operationLogs" border size="small" max-height="220">
              <el-table-column prop="action" label="动作" width="160" />
              <el-table-column prop="operatorName" label="操作人" width="100" />
              <el-table-column label="时间" width="150"><template #default="{ row }">{{ fmtTime(row.createdAt) }}</template></el-table-column>
              <el-table-column label="说明" min-width="200">
                <template #default="{ row }">{{ row.detail?.response?.message || row.detail?.resolution || row.detail?.description || '—' }}</template>
              </el-table-column>
            </el-table>
          </div>
        </template>
      </div>
    </el-dialog>
  </div>
</template>

<style scoped>
.filter-bar { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
.mono { font-family: var(--font-mono, Consolas, monospace); font-size: 12px; }
.text-err { color: var(--el-color-danger); font-weight: 600; }
.text-warn { color: var(--el-color-warning); font-weight: 600; }
</style>
