<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { warehouseApi, logisticsReceiptApi } from '@/api/client.js'
import { mapWarehouse, mapLogisticsReceipt } from '@/api/mappers.ts'
import { useListLoader, withAction } from '@/composables/useListLoader.ts'
import { useTablePagination } from '@/composables/useTablePagination.ts'
import { useRowActions } from '@/composables/useRowActions'
import ListPagination from '@/components/ListPagination.vue'
import { useAppStore } from '@/stores/app'

const { confirmAction, showDetail } = useRowActions()
const router = useRouter()
const route = useRoute()
const app = useAppStore()
const canManage = computed(() => app.hasPerm('logistics_wh.manage'))

const VALID_TABS = ['manage', 'receipts', 'files'] as const

function resolveTab(raw: unknown): (typeof VALID_TABS)[number] {
  const value = String(raw || '')
  return (VALID_TABS as readonly string[]).includes(value)
    ? (value as (typeof VALID_TABS)[number])
    : 'manage'
}

function redirectLegacyTab(raw: unknown): boolean {
  const value = String(raw || '')
  if (value === 'stock') {
    void router.replace('/logistics-inventory')
    return true
  }
  if (value === 'pending') {
    const fromPo = typeof route.query.fromPo === 'string' && route.query.fromPo.trim()
      ? route.query.fromPo.trim()
      : ''
    void router.replace({ path: '/logistics-wh/pending', query: fromPo ? { fromPo } : {} })
    return true
  }
  return false
}

const tab = ref<(typeof VALID_TABS)[number]>(resolveTab(route.query.tab))
const receiptWarehouse = ref(String(route.query.wh || 'all'))

const { loading: whLoading, items: warehouses, load: loadWarehouses } = useListLoader(async () => {
  const res = await warehouseApi.list({ type: 'logistics' })
  const rows = (Array.isArray(res) ? res : res.items || []).map(mapWarehouse)
  return { items: rows, total: rows.length }
})

const fileConfigLoading = ref(false)
const fileConfigWarehouses = ref<any[]>([])

async function loadFileConfigWarehouses() {
  fileConfigLoading.value = true
  try {
    const res = await warehouseApi.list({})
    fileConfigWarehouses.value = (Array.isArray(res) ? res : res.items || []).map(mapWarehouse)
  } finally {
    fileConfigLoading.value = false
  }
}

const { loading: receiptLoading, items: receipts, load: loadReceipts } = useListLoader(async () => {
  const params: any = { pageSize: 100 }
  if (receiptWarehouse.value !== 'all') params.warehouseCode = receiptWarehouse.value
  const res = await logisticsReceiptApi.list(params)
  return { items: (res.items || []).map(mapLogisticsReceipt), total: res.total }
})

onMounted(() => {
  if (redirectLegacyTab(route.query.tab)) return
  loadWarehouses()
  if (tab.value === 'receipts') loadReceipts()
  if (tab.value === 'files') loadFileConfigWarehouses()
})

watch(() => route.query.tab, (raw) => {
  if (redirectLegacyTab(raw)) return
  const next = resolveTab(raw)
  if (tab.value !== next) tab.value = next
})

watch(tab, (t) => {
  if (t === 'receipts') loadReceipts()
  if (t === 'files') loadFileConfigWarehouses()
})

watch(receiptWarehouse, () => {
  if (tab.value === 'receipts') loadReceipts()
})

const { page: whPage, pageSize: whPageSize, total: whTotal, pagedItems: pagedWarehouses } = useTablePagination(warehouses)
const { page: rcPage, pageSize: rcPageSize, total: rcTotal, pagedItems: pagedReceipts } = useTablePagination(receipts)

// ── 仓库管理 ──
const whDialogVisible = ref(false)
const whEditingId = ref<number | null>(null)
const whForm = ref({
  warehouseCode: '',
  warehouseName: '',
  city: '',
  address: '',
  contactName: '',
  contactPhone: '',
  requiredOutboundFiles: [] as string[],
  totalVolumeCbm: null as number | null,
})

const outboundFileOptions = [
  { value: 'outerLabel', label: '外箱标签' },
  { value: 'skuLabel', label: 'SKU 标签' },
  { value: 'deliveryList', label: '送货清单' },
  { value: 'appointment', label: '预约文件' },
]

function openAddWarehouse() {
  whEditingId.value = null
  whForm.value = { warehouseCode: '', warehouseName: '', city: '', address: '', contactName: '', contactPhone: '', requiredOutboundFiles: [], totalVolumeCbm: null }
  whDialogVisible.value = true
}

function openEditWarehouse(row: any) {
  whEditingId.value = row.id
  whForm.value = {
    warehouseCode: row.code,
    warehouseName: row.name,
    city: row.city,
    address: row.address,
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    requiredOutboundFiles: [...(row.requiredOutboundFiles || [])],
    totalVolumeCbm: row.totalVolumeCbm != null ? Number(row.totalVolumeCbm) : null,
  }
  whDialogVisible.value = true
}

async function submitWarehouse() {
  if (!whForm.value.warehouseCode.trim() || !whForm.value.warehouseName.trim()) {
    ElMessage.warning('请填写仓库编码和名称')
    return
  }
  const ok = await withAction(async () => {
    if (whEditingId.value) {
      await warehouseApi.update(whEditingId.value, {
        warehouseName: whForm.value.warehouseName.trim(),
        city: whForm.value.city.trim() || undefined,
        address: whForm.value.address.trim() || undefined,
        contactName: whForm.value.contactName.trim() || undefined,
        contactPhone: whForm.value.contactPhone.trim() || undefined,
        requiredOutboundFiles: whForm.value.requiredOutboundFiles,
        totalVolumeCbm: whForm.value.totalVolumeCbm,
      })
    } else {
      await warehouseApi.create({
        warehouseCode: whForm.value.warehouseCode.trim(),
        warehouseName: whForm.value.warehouseName.trim(),
        warehouseType: 'logistics',
        city: whForm.value.city.trim() || undefined,
        address: whForm.value.address.trim() || undefined,
        contactName: whForm.value.contactName.trim() || undefined,
        contactPhone: whForm.value.contactPhone.trim() || undefined,
        requiredOutboundFiles: whForm.value.requiredOutboundFiles,
        country: 'China',
        totalVolumeCbm: whForm.value.totalVolumeCbm,
      })
    }
    await loadWarehouses()
    if (tab.value === 'files') await loadFileConfigWarehouses()
  }, whEditingId.value ? '仓库信息已更新' : '物流仓库已添加')
  if (ok) whDialogVisible.value = false
}

async function toggleWarehouseStatus(row: any) {
  const next = row.statusCode === 1 ? 0 : 1
  const label = next === 1 ? '启用' : '停用'
  if (!await confirmAction(`确认${label}仓库 ${row.name}？`, `${label}仓库`)) return
  const ok = await withAction(async () => {
    await warehouseApi.update(row.id, { status: next })
    await loadWarehouses()
  }, `已${label}`)
  if (!ok) return
}

function receiptDetail(row: any) {
  showDetail(`收货记录 · ${row.receiptNo}`, [
    ['收货单号', row.receiptNo], ['采购单', row.poNo], ['仓库', row.warehouseCode],
    ['操作人', row.operatorName], ['收货时间', row.receivedAt],
    ['备注', row.remark || '—'],
    ['SKU 明细', row.items.map((i: any) => {
      const dmg = i.damagedQty ? ` 破损${i.damagedQty}` : ''
      const qc = i.qcStatus === 'fail' ? ' [质检异常]' : ''
      return `${i.sku} ${i.productName} 良品×${i.actualQty}${dmg}${qc}${i.qcRemark ? ` (${i.qcRemark})` : ''}`
    }).join('\n')],
  ])
}

const warehouseOptions = computed(() => warehouses.value.filter(w => w.statusCode === 1))
</script>

<template>
  <el-card>
    <template #header>
      <div class="page-header">
        <span class="page-title">物流中转仓</span>
        <div class="header-actions">
          <el-select v-if="tab === 'receipts'" v-model="receiptWarehouse" size="small" style="width:160px">
            <el-option label="全部物流仓" value="all" />
            <el-option v-for="wh in warehouseOptions" :key="wh.code" :label="wh.name" :value="wh.code" />
          </el-select>
          <el-button v-if="tab === 'manage' && canManage" type="primary" size="small" @click="openAddWarehouse">添加物流仓库</el-button>
        </div>
      </div>
    </template>

    <el-tabs v-model="tab" type="card">
      <el-tab-pane label="中转仓管理" name="manage" />
      <el-tab-pane label="收货记录" name="receipts" />
      <el-tab-pane label="出库文件配置" name="files" />
    </el-tabs>

    <!-- 物流仓库管理 -->
    <template v-if="tab === 'manage'">
      <el-table v-loading="whLoading" :data="pagedWarehouses" stripe border size="small" style="width: 100%">
        <el-table-column prop="code" label="仓库编码" width="120">
          <template #default="{ row }"><span style="font-family:var(--font-mono);font-size:12px">{{ row.code }}</span></template>
        </el-table-column>
        <el-table-column prop="name" label="仓库名称" min-width="140" />
        <el-table-column prop="city" label="城市" width="80" />
        <el-table-column prop="address" label="地址" min-width="160" show-overflow-tooltip />
        <el-table-column prop="contactName" label="联系人" width="90" />
        <el-table-column prop="contactPhone" label="电话" width="120" />
        <el-table-column label="总库容 m³" width="110">
          <template #default="{ row }">{{ row.totalVolumeCbm != null ? row.totalVolumeCbm : '未设置' }}</template>
        </el-table-column>
        <el-table-column label="出库必传文件" min-width="190">
          <template #default="{ row }">
            <span v-if="!row.requiredOutboundFiles?.length">不限制</span>
            <el-tag v-for="fileType in row.requiredOutboundFiles" :key="fileType" size="small" style="margin-right:4px">
              {{ outboundFileOptions.find(item => item.value === fileType)?.label || fileType }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="80">
          <template #default="{ row }">
            <el-tag :type="row.statusCode === 1 ? 'success' : 'info'" size="small">{{ row.status }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="140" fixed="right">
          <template #default="{ row }">
            <el-button v-if="canManage" link type="primary" size="small" @click="openEditWarehouse(row)">编辑</el-button>
            <el-button v-if="canManage" link :type="row.statusCode === 1 ? 'warning' : 'success'" size="small" @click="toggleWarehouseStatus(row)">
              {{ row.statusCode === 1 ? '停用' : '启用' }}
            </el-button>
          </template>
        </el-table-column>
      </el-table>
      <ListPagination v-model:page="whPage" v-model:page-size="whPageSize" :total="whTotal" />
    </template>

    <template v-if="tab === 'files'">
      <el-alert type="info" :closable="false" show-icon style="margin-bottom:12px">
        可按海外仓或物流仓分别配置。勾选后，创建该仓库的出库单必须上传对应文件。
      </el-alert>
      <el-table v-loading="fileConfigLoading" :data="fileConfigWarehouses" stripe border size="small">
        <el-table-column prop="code" label="仓库编码" width="140" />
        <el-table-column prop="name" label="仓库名称" min-width="150" />
        <el-table-column prop="type" label="类型" width="100" />
        <el-table-column label="总库容 m³" width="110">
          <template #default="{ row }">{{ row.totalVolumeCbm != null ? row.totalVolumeCbm : '未设置' }}</template>
        </el-table-column>
        <el-table-column label="必传文件" min-width="280">
          <template #default="{ row }">
            <span v-if="!row.requiredOutboundFiles?.length">不限制</span>
            <el-tag v-for="fileType in row.requiredOutboundFiles" :key="fileType" size="small" style="margin-right:4px">
              {{ outboundFileOptions.find(item => item.value === fileType)?.label || fileType }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="90">
          <template #default="{ row }">
            <el-button v-if="canManage" link type="primary" size="small" @click="openEditWarehouse(row)">配置</el-button>
          </template>
        </el-table-column>
      </el-table>
    </template>

    <!-- 收货记录 -->
    <template v-if="tab === 'receipts'">
      <el-table v-loading="receiptLoading" :data="pagedReceipts" stripe border size="small" style="width: 100%">
        <el-table-column prop="receiptNo" label="收货单号" min-width="130">
          <template #default="{ row }"><span style="font-family:var(--font-mono);font-size:12px">{{ row.receiptNo }}</span></template>
        </el-table-column>
        <el-table-column prop="poNo" label="采购单" min-width="150">
          <template #default="{ row }"><span style="font-family:var(--font-mono);font-size:12px">{{ row.poNo }}</span></template>
        </el-table-column>
        <el-table-column prop="warehouseCode" label="仓库" min-width="110" />
        <el-table-column prop="skuCount" label="SKU数" width="80" align="center" />
        <el-table-column label="实收总量" width="100" align="right">
          <template #default="{ row }">{{ row.totalQty.toLocaleString() }}</template>
        </el-table-column>
        <el-table-column label="良品" width="70" align="right">
          <template #default="{ row }">{{ row.goodQty.toLocaleString() }}</template>
        </el-table-column>
        <el-table-column label="破损" width="70" align="right">
          <template #default="{ row }">
            <span :style="{ color: row.damagedQty > 0 ? '#e85d5d' : '#8b95a8' }">{{ row.damagedQty || 0 }}</span>
          </template>
        </el-table-column>
        <el-table-column label="质检" width="70" align="center">
          <template #default="{ row }">
            <el-tag v-if="row.hasQcIssue" type="danger" size="small">异常</el-tag>
            <el-tag v-else type="success" size="small">正常</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="operatorName" label="操作人" min-width="100" />
        <el-table-column prop="receivedAt" label="收货时间" min-width="140" />
        <el-table-column label="操作" width="80" align="center">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="receiptDetail(row)">详情</el-button>
          </template>
        </el-table-column>
      </el-table>
      <ListPagination v-model:page="rcPage" v-model:page-size="rcPageSize" :total="rcTotal" />
    </template>
  </el-card>

  <!-- 添加/编辑仓库 -->
  <el-dialog v-model="whDialogVisible" :title="whEditingId ? '编辑物流仓库' : '添加物流仓库'" width="520px">
    <el-form label-width="90px">
      <el-form-item label="仓库编码" required>
        <el-input v-model="whForm.warehouseCode" placeholder="如 LW-SZ-02" :readonly="!!whEditingId" />
      </el-form-item>
      <el-form-item label="仓库名称" required>
        <el-input v-model="whForm.warehouseName" placeholder="如 深圳华运物流仓" />
      </el-form-item>
      <el-form-item label="城市"><el-input v-model="whForm.city" placeholder="如 深圳" /></el-form-item>
      <el-form-item label="地址"><el-input v-model="whForm.address" placeholder="详细地址" /></el-form-item>
      <el-form-item label="联系人"><el-input v-model="whForm.contactName" /></el-form-item>
      <el-form-item label="联系电话"><el-input v-model="whForm.contactPhone" /></el-form-item>
      <el-form-item label="总库容 m³">
        <el-input-number v-model="whForm.totalVolumeCbm" :min="0" :precision="4" :step="10" controls-position="right" style="width:100%" />
        <div style="color:#8b95a8;font-size:12px;line-height:18px">仓级上限，容量预警按此计算，不按库位加总。</div>
      </el-form-item>
      <el-form-item label="出库必传">
        <el-checkbox-group v-model="whForm.requiredOutboundFiles">
          <el-checkbox v-for="item in outboundFileOptions" :key="item.value" :value="item.value">
            {{ item.label }}
          </el-checkbox>
        </el-checkbox-group>
        <div style="color:#8b95a8;font-size:12px;line-height:18px">勾选后，创建该仓库出库单时缺少对应文件将无法提交。</div>
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="whDialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="whLoading" @click="submitWarehouse">保存</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.page-header { display:flex; align-items:center; justify-content:space-between; }
.page-title { font-weight:600; font-size:15px; }
.header-actions { display:flex; gap:8px; align-items:center; }
:deep(.el-table) { width: 100%; }
</style>
