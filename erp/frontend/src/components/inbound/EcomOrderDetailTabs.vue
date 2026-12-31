<script setup lang="ts">
import { ref, computed } from 'vue'
import { ElMessage } from 'element-plus'
import { inboundApi } from '@/api/client.js'
import { fmtTime } from '@/api/mappers.ts'
import { inboundCustomerSku } from '@erp/shared/inbound-customer-sku'
import { userFacingError } from '@erp/shared/user-facing-error'

const props = defineProps<{
  order: any
}>()

const emit = defineEmits<{
  (e: 'refresh'): void
}>()

const activeTab = ref('cartons')
const boxSearch = ref('')

const WORK_STATUS_META: Record<string, { label: string; type: string }> = {
  pending_receive: { label: '待收货', type: 'info' },
  pending_count: { label: '待清点', type: 'warning' },
  counting: { label: '清点中', type: 'warning' },
  pending_putaway: { label: '待上架', type: 'primary' },
  shelved: { label: '已上架', type: 'success' },
  exception_pending: { label: '异常待处理', type: 'danger' },
  exception_resolved: { label: '待重清点', type: 'warning' },
  voided: { label: '已作废', type: 'info' },
}

const filteredCartons = computed(() => {
  const kw = boxSearch.value.trim().toUpperCase()
  const list = props.order?.cartons || []
  if (!kw) return list
  return list.filter(
    (c: any) =>
      String(c.boxCode || '').toUpperCase().includes(kw) ||
      String(c.sku || '').toUpperCase().includes(kw) ||
      String(c.locationCode || '').toUpperCase().includes(kw),
  )
})

const summary = computed(() => props.order?.boxSummary || {})

async function reprintBox(boxCode: string) {
  try {
    await inboundApi.ecomReprintBoxLabel(boxCode)
    ElMessage.success(`已补打原外箱标 ${boxCode}`)
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

function qcStatusLabel(status?: string | null) {
  if (status === 'pass') return '通过'
  if (status === 'fail') return '异常'
  if (status === 'pending') return '待检'
  return status || '—'
}
</script>

<template>
  <div class="detail-tabs-wrap">
    <!-- 进度统计条 -->
    <div v-if="summary.forecastBoxCount > 0" class="progress-cards">
      <div class="p-card"><span class="p-num">{{ summary.forecastBoxCount }}</span><span class="p-lbl">预报箱数</span></div>
      <div class="p-card"><span class="p-num">{{ summary.receivedBoxCount }}</span><span class="p-lbl">已收货</span></div>
      <div class="p-card"><span class="p-num">{{ summary.countedBoxCount }}</span><span class="p-lbl">已清点</span></div>
      <div class="p-card ok"><span class="p-num">{{ summary.shelvedBoxCount }}</span><span class="p-lbl">已上架</span></div>
      <div class="p-card err"><span class="p-num">{{ summary.exceptionBoxCount }}</span><span class="p-lbl">异常箱</span></div>
      <div class="p-card"><span class="p-num">{{ summary.unreceivedBoxCount }}</span><span class="p-lbl">未收货</span></div>
      <div class="p-card"><span class="p-num">{{ summary.forecastQty }}</span><span class="p-lbl">预报件数</span></div>
      <div class="p-card"><span class="p-num">{{ summary.actualQty }}</span><span class="p-lbl">实收件数</span></div>
      <div class="p-card ok"><span class="p-num">{{ summary.putawayQty }}</span><span class="p-lbl">已上架件数</span></div>
    </div>

    <el-tabs v-model="activeTab" size="small">
      <el-tab-pane :label="`外箱明细 (${order.cartons?.length || 0})`" name="cartons">
        <div style="margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center;">
          <el-input v-model="boxSearch" placeholder="按外箱标 / SKU / 库位搜索" clearable size="small" style="width: 240px" />
          <el-button size="small" @click="emit('refresh')">刷新最新箱状态</el-button>
        </div>
        <el-table :data="filteredCartons" border size="small" max-height="320">
          <el-table-column prop="boxCode" label="外箱标" min-width="155"><template #default="{ row }"><span class="mono">{{ row.boxCode }}</span></template></el-table-column>
          <el-table-column prop="sku" label="SKU" min-width="125"><template #default="{ row }"><span class="mono">{{ row.sku || '—' }}</span></template></el-table-column>
          <el-table-column prop="forecastQty" label="预报" width="60" align="right" />
          <el-table-column label="实收" width="60" align="right"><template #default="{ row }">{{ row.actualQty ?? '—' }}</template></el-table-column>
          <el-table-column label="差异" width="60" align="right">
            <template #default="{ row }"><span :class="row.diffQty < 0 ? 'diff-err' : row.diffQty > 0 ? 'diff-warn' : ''">{{ row.diffQty > 0 ? `+${row.diffQty}` : row.diffQty }}</span></template>
          </el-table-column>
          <el-table-column prop="putawayQty" label="上架" width="60" align="right" />
          <el-table-column prop="remainingQty" label="剩余" width="60" align="right" />
          <el-table-column label="状态" width="96" align="center">
            <template #default="{ row }">
              <el-tag size="small" :type="(WORK_STATUS_META[row.workStatus]?.type || 'info') as any">{{ WORK_STATUS_META[row.workStatus]?.label || row.workStatus }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="库位" width="90"><template #default="{ row }"><span class="mono">{{ row.locationCode || '—' }}</span></template></el-table-column>
          <el-table-column label="收货/清点/上架" min-width="180" show-overflow-tooltip>
            <template #default="{ row }">
              <div class="op-line" v-if="row.receivedAt">收：{{ row.receivedByName || '-' }} {{ fmtTime(row.receivedAt) }}</div>
              <div class="op-line" v-if="row.countedAt">点：{{ row.countedByName || '-' }} {{ fmtTime(row.countedAt) }}</div>
              <div class="op-line" v-if="row.putawayAt">上：{{ row.putawayByName || '-' }} {{ fmtTime(row.putawayAt) }}</div>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="84" fixed="right" align="center">
            <template #default="{ row }"><el-button link type="primary" size="small" @click="reprintBox(row.boxCode)">补打箱标</el-button></template>
          </el-table-column>
        </el-table>
      </el-tab-pane>

      <el-tab-pane :label="`SKU 汇总 (${order.items?.length || 0})`" name="items">
        <el-table :data="order.items || []" border size="small">
          <el-table-column prop="sku" label="SKU" min-width="150">
            <template #default="{ row }"><span class="mono">{{ inboundCustomerSku(row, order.omsCustomerCode) }}</span></template>
          </el-table-column>
          <el-table-column prop="productName" label="品名" min-width="140" show-overflow-tooltip />
          <el-table-column label="预期" width="76" align="right"><template #default="{ row }">{{ row.expectedQty ?? 0 }}</template></el-table-column>
          <el-table-column label="实收" width="76" align="right"><template #default="{ row }">{{ row.actualQty ?? '—' }}</template></el-table-column>
          <el-table-column label="已上架" width="76" align="right"><template #default="{ row }">{{ row.putawayQty ?? 0 }}</template></el-table-column>
          <el-table-column label="差异" width="68" align="right"><template #default="{ row }">{{ row.diffQty ?? 0 }}</template></el-table-column>
          <el-table-column label="QC" width="72"><template #default="{ row }">{{ qcStatusLabel(row.qcStatus) }}</template></el-table-column>
        </el-table>
      </el-tab-pane>

      <el-tab-pane :label="`上架记录 (${order.putawayItems?.length || 0})`" name="putaway">
        <el-table :data="order.putawayItems || []" border size="small" max-height="260">
          <el-table-column label="外箱标" min-width="160"><template #default="{ row }"><span class="mono">{{ row.boxCode || '货盘按SKU上架' }}</span></template></el-table-column>
          <el-table-column prop="locationCode" label="库位" width="110"><template #default="{ row }"><span class="mono">{{ row.locationCode }}</span></template></el-table-column>
          <el-table-column prop="qty" label="上架数量" width="90" align="right" />
          <el-table-column label="上架时间" width="150"><template #default="{ row }">{{ fmtTime(row.putawayAt) }}</template></el-table-column>
        </el-table>
      </el-tab-pane>

      <el-tab-pane :label="`数量差异 (${order.discrepancies?.length || 0})`" name="discrepancies">
        <el-table :data="order.discrepancies || []" border size="small" max-height="260">
          <el-table-column prop="boxCode" label="外箱标" min-width="155"><template #default="{ row }"><span class="mono">{{ row.boxCode }}</span></template></el-table-column>
          <el-table-column prop="sku" label="SKU" min-width="130"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
          <el-table-column prop="forecastQty" label="预报" width="72" align="right" />
          <el-table-column prop="actualQty" label="实收" width="72" align="right" />
          <el-table-column label="差异" width="76" align="right">
            <template #default="{ row }"><el-tag size="small" :type="row.diffQty < 0 ? 'danger' : 'warning'">{{ row.diffQty > 0 ? `+${row.diffQty}` : row.diffQty }}</el-tag></template>
          </el-table-column>
          <el-table-column prop="operatorName" label="操作人" width="90" />
          <el-table-column label="时间" width="145"><template #default="{ row }">{{ fmtTime(row.createdAt) }}</template></el-table-column>
        </el-table>
      </el-tab-pane>

      <el-tab-pane :label="`异常记录 (${order.exceptions?.length || 0})`" name="exceptions">
        <el-table :data="order.exceptions || []" border size="small" max-height="260">
          <el-table-column prop="boxCode" label="外箱标" min-width="155"><template #default="{ row }"><span class="mono">{{ row.boxCode }}</span></template></el-table-column>
          <el-table-column prop="exceptionType" label="类型" width="100" />
          <el-table-column prop="description" label="说明" min-width="150" show-overflow-tooltip />
          <el-table-column prop="status" label="状态" width="105" />
          <el-table-column prop="resolution" label="处理结果" min-width="140" show-overflow-tooltip />
          <el-table-column label="时间" width="145"><template #default="{ row }">{{ fmtTime(row.reportedAt) }}</template></el-table-column>
        </el-table>
      </el-tab-pane>

      <el-tab-pane :label="`操作日志 (${order.operationLogs?.length || 0})`" name="logs">
        <el-table :data="order.operationLogs || []" border size="small" max-height="260">
          <el-table-column prop="action" label="动作" width="150" />
          <el-table-column prop="targetId" label="对象" min-width="150"><template #default="{ row }"><span class="mono">{{ row.targetId }}</span></template></el-table-column>
          <el-table-column prop="operatorName" label="操作人" width="95" />
          <el-table-column label="时间" width="145"><template #default="{ row }">{{ fmtTime(row.createdAt) }}</template></el-table-column>
        </el-table>
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<style scoped>
.detail-tabs-wrap { margin-top: 8px; }
.progress-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(92px, 1fr)); gap: 8px; margin-bottom: 12px; }
.p-card { background: #f6f8fa; border: 1px solid #e5e7eb; border-radius: 6px; padding: 8px 6px; text-align: center; display: flex; flex-direction: column; }
.p-card.ok { background: #ecfdf5; border-color: #a7f3d0; }
.p-card.err { background: #fef2f2; border-color: #fecaca; }
.p-num { font-size: 16px; font-weight: 700; color: #1f2937; }
.p-card.ok .p-num { color: #059669; }
.p-card.err .p-num { color: #dc2626; }
.p-lbl { font-size: 11px; color: #6b7280; margin-top: 2px; }
.mono { font-family: var(--font-mono, Consolas, monospace); font-size: 12px; }
.diff-err { color: var(--el-color-danger); font-weight: 600; }
.diff-warn { color: var(--el-color-warning); font-weight: 600; }
.op-line { font-size: 11px; line-height: 1.4; color: #4b5563; }
</style>
