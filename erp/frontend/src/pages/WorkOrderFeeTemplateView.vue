<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { erpConfirm } from '@/utils/messageBox'
import { workOrderFeeTemplateApi } from '@/api/client.js'
import { useAppStore } from '@/stores/app'
import ListPagination from '@/components/ListPagination.vue'
import { userFacingError } from '@erp/shared/user-facing-error'
import {
  WORK_ORDER_BILLING_MODE_LABELS,
  WORK_ORDER_CURRENCIES,
  WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES,
  WORK_ORDER_SERVICE_TYPES,
  type WorkOrderBillingMode,
  type WorkOrderServiceType,
} from '@erp/shared/work-orders'

const app = useAppStore()
const canManage = computed(
  () => app.hasPerm('work_order_fee_template.manage') || app.authenticatedUser?.roleCode === 'admin',
)

const loading = ref(false)
const loadError = ref('')
const rows = ref<any[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = ref(20)

const warehouses = ref<{ warehouseCode: string; warehouseName: string; warehouseType?: string }[]>([])
const customers = ref<{ id: number; customerCode: string; customerName: string; label: string }[]>([])
const customerSearching = ref(false)

const filters = reactive({
  keyword: '',
  warehouseCode: '',
  status: '',
  customerScope: '',
  customerId: '' as number | '',
})

interface RuleFormItem {
  serviceType: WorkOrderServiceType
  serviceLabel: string
  enabled: boolean
  billingMode: WorkOrderBillingMode
  unitPrice: number | null
  remark: string
}

const dialogVisible = ref(false)
const dialogReadOnly = ref(false)
const saving = ref(false)
const editingId = ref<number | null>(null)
const editingVersion = ref<number | null>(null)

const form = reactive({
  templateName: '',
  customerMode: 'all' as 'all' | 'specific',
  customerId: null as number | null,
  warehouseCode: '',
  currency: 'CNY',
  effectiveAt: '',
  status: 'active' as 'active' | 'disabled',
  remark: '',
  items: [] as RuleFormItem[],
})

function defaultItems(): RuleFormItem[] {
  return WORK_ORDER_SERVICE_TYPES.map((st) => {
    const allowed = WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES[st.code]
    const defaultMode: WorkOrderBillingMode =
      st.code === 'other_service'
        ? 'manual_quote'
        : st.code === 'take_photo'
          ? 'per_photo'
          : st.code === 'take_video'
            ? 'per_time'
            : allowed[0]
    return {
      serviceType: st.code,
      serviceLabel: st.label,
      enabled: true,
      billingMode: defaultMode,
      unitPrice: defaultMode === 'manual_quote' ? null : 5,
      remark: '',
    }
  })
}

function allowedModesFor(serviceType: WorkOrderServiceType) {
  return WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES[serviceType].map((code) => ({
    code,
    label: WORK_ORDER_BILLING_MODE_LABELS[code],
  }))
}

function formatNowForPicker() {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`
}

function toPickerDateTime(val?: string | Date | null) {
  if (!val) return formatNowForPicker()
  const d = new Date(val)
  if (Number.isNaN(d.getTime())) return formatNowForPicker()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function formatFullDateTime(val?: string | Date | null) {
  if (!val) return '—'
  const d = new Date(val)
  if (Number.isNaN(d.getTime())) return String(val)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function loadOptions() {
  try {
    const data = await workOrderFeeTemplateApi.options()
    warehouses.value = data.warehouses || []
    customers.value = data.customers || []
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

async function searchCustomers(query: string) {
  customerSearching.value = true
  try {
    const data = await workOrderFeeTemplateApi.options(query.trim() ? { customerKeyword: query.trim() } : undefined)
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
    if (filters.keyword.trim()) params.keyword = filters.keyword.trim()
    if (filters.warehouseCode) params.warehouseCode = filters.warehouseCode
    if (filters.status) params.status = filters.status
    if (filters.customerScope === 'all_customers') params.customerScope = 'all_customers'
    else if (filters.customerId) params.customerId = filters.customerId

    const res = await workOrderFeeTemplateApi.list(params)
    rows.value = res.items || []
    total.value = Number(res.total || 0)
  } catch (err) {
    loadError.value = userFacingError(err)
  } finally {
    loading.value = false
  }
}

function resetFilters() {
  filters.keyword = ''
  filters.warehouseCode = ''
  filters.status = ''
  filters.customerScope = ''
  filters.customerId = ''
  page.value = 1
  loadList()
}

function openCreate() {
  editingId.value = null
  editingVersion.value = null
  dialogReadOnly.value = false
  form.templateName = ''
  form.customerMode = 'all'
  form.customerId = null
  form.warehouseCode = warehouses.value[0]?.warehouseCode || ''
  form.currency = 'CNY'
  form.effectiveAt = formatNowForPicker()
  form.status = 'active'
  form.remark = ''
  form.items = defaultItems()
  dialogVisible.value = true
}

function populateFormFromRow(row: any) {
  if (row.customerId && !customers.value.some((c) => c.id === row.customerId)) {
    customers.value = [
      {
        id: row.customerId,
        customerCode: row.customerCode || '',
        customerName: row.customerName || '',
        label: row.customerScopeLabel || String(row.customerId),
      },
      ...customers.value,
    ]
  }
  form.templateName = row.templateName || ''
  form.customerMode = row.customerId ? 'specific' : 'all'
  form.customerId = row.customerId || null
  form.warehouseCode = row.warehouseCode || ''
  form.currency = 'CNY'
  form.effectiveAt = toPickerDateTime(row.effectiveAt)
  form.status = row.status === 'disabled' ? 'disabled' : 'active'
  form.remark = row.remark || ''

  const itemMap = new Map<string, any>((row.items || []).map((it: any) => [it.serviceType, it]))
  form.items = WORK_ORDER_SERVICE_TYPES.map((st) => {
    const existing = itemMap.get(st.code)
    const allowed = WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES[st.code]
    const mode = (existing?.billingMode && allowed.includes(existing.billingMode)
      ? existing.billingMode
      : allowed[0]) as WorkOrderBillingMode
    return {
      serviceType: st.code,
      serviceLabel: st.label,
      enabled: existing ? Boolean(existing.enabled) : false,
      billingMode: mode,
      unitPrice: mode === 'manual_quote' ? null : (existing?.unitPrice != null ? Number(existing.unitPrice) : null),
      remark: existing?.remark || '',
    }
  })
}

function openView(row: any) {
  editingId.value = row.id
  editingVersion.value = row.version
  dialogReadOnly.value = true
  populateFormFromRow(row)
  dialogVisible.value = true
}

function openEdit(row: any) {
  editingId.value = row.id
  editingVersion.value = row.version
  dialogReadOnly.value = false
  populateFormFromRow(row)
  dialogVisible.value = true
}

function onBillingModeChange(item: any) {
  if (item.billingMode === 'manual_quote') {
    item.unitPrice = null
  } else if (item.unitPrice == null) {
    item.unitPrice = 0
  }
}

async function submitForm() {
  if (!form.templateName.trim()) {
    ElMessage.warning('请填写模板名称')
    return
  }
  if (!form.warehouseCode) {
    ElMessage.warning('请选择适用仓库')
    return
  }
  if (form.customerMode === 'specific' && !form.customerId) {
    ElMessage.warning('请选择指定客户')
    return
  }
  if (!form.effectiveAt) {
    ElMessage.warning('请选择生效时间')
    return
  }
  const enabledItems = form.items.filter((it) => it.enabled)
  if (!enabledItems.length) {
    ElMessage.warning('请至少启用一项服务类型的定价')
    return
  }
  for (const it of enabledItems) {
    if (it.billingMode !== 'manual_quote' && (!(Number(it.unitPrice) > 0))) {
      ElMessage.warning(`服务「${it.serviceLabel}」已启用，请填写大于 0 的单价`)
      return
    }
  }

  saving.value = true
  try {
    const payload = {
      templateName: form.templateName.trim(),
      customerId: form.customerMode === 'specific' ? form.customerId : null,
      warehouseCode: form.warehouseCode,
      currency: form.currency,
      effectiveAt: new Date(form.effectiveAt.replace(' ', 'T')).toISOString(),
      status: form.status,
      remark: form.remark.trim() || null,
      items: form.items.map((it) => ({
        serviceType: it.serviceType,
        enabled: it.enabled,
        billingMode: it.billingMode,
        unitPrice: it.billingMode === 'manual_quote' ? null : (it.unitPrice != null ? Number(it.unitPrice) : null),
        remark: it.remark.trim() || null,
      })),
    }
    if (editingId.value) {
      await workOrderFeeTemplateApi.update(editingId.value, payload)
      ElMessage.success('收费模板已更新（版本号已递增，不影响已完成工单）')
    } else {
      await workOrderFeeTemplateApi.create(payload)
      ElMessage.success('收费模板已创建')
    }
    dialogVisible.value = false
    await loadList()
  } catch (err) {
    ElMessage.error(userFacingError(err))
  } finally {
    saving.value = false
  }
}

async function toggleStatus(row: any) {
  const nextStatus = row.status === 'active' ? 'disabled' : 'active'
  const label = nextStatus === 'active' ? '启用' : '停用'
  try {
    await erpConfirm(
      nextStatus === 'disabled'
        ? `停用模板「${row.templateName}」后，新提交的工单将不能再使用该模板。确认停用？`
        : `确认重新启用模板「${row.templateName}」？系统将校验同一客户同一仓库是否存在启用冲突。`,
      `${label}收费模板`,
      { type: 'warning' },
    )
  } catch {
    return
  }
  try {
    await workOrderFeeTemplateApi.updateStatus(row.id, nextStatus)
    ElMessage.success(`模板已${label}`)
    await loadList()
  } catch (err) {
    ElMessage.error(userFacingError(err))
  }
}

function enabledRuleSummary(row: any) {
  const enabled = (row.items || []).filter((it: any) => it.enabled)
  if (!enabled.length) return '未启用任何服务'
  return enabled
    .slice(0, 3)
    .map((it: any) =>
      it.billingMode === 'manual_quote'
        ? `${it.serviceLabel}(人工报价)`
        : `${it.serviceLabel}(${it.unitPrice}/${it.billingModeLabel})`,
    )
    .join('、') + (enabled.length > 3 ? ` 等${enabled.length}项` : '')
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
          <span class="page-title">工单收费模板</span>
          <p class="page-subtitle">
            维护增值服务工单收费标准。OMS 仅读取客户生效模板计算预估费用，不可改价；修改模板不影响已完成工单的历史快照。
          </p>
        </div>
        <el-button v-if="canManage" type="primary" @click="openCreate">新建收费模板</el-button>
      </div>
    </template>

    <div class="filter-bar">
      <el-input
        v-model="filters.keyword"
        placeholder="模板名称 / 仓库 / 备注"
        clearable
        size="small"
        style="width: 200px"
        @keyup.enter="page = 1; loadList()"
      />
      <el-select v-model="filters.warehouseCode" placeholder="全部仓库" clearable filterable size="small" style="width: 180px">
        <el-option
          v-for="w in warehouses"
          :key="w.warehouseCode"
          :value="w.warehouseCode"
          :label="`${w.warehouseCode} · ${w.warehouseName}`"
        />
      </el-select>
      <el-select v-model="filters.customerScope" placeholder="客户范围" clearable size="small" style="width: 130px" @change="filters.customerId = ''">
        <el-option label="全部客户模板" value="all_customers" />
        <el-option label="指定客户模板" value="specific" />
      </el-select>
      <el-select
        v-if="filters.customerScope === 'specific'"
        v-model="filters.customerId"
        placeholder="搜索指定客户"
        clearable
        filterable
        remote
        reserve-keyword
        :remote-method="searchCustomers"
        :loading="customerSearching"
        size="small"
        style="width: 200px"
      >
        <el-option v-for="c in customers" :key="c.id" :value="c.id" :label="c.label" />
      </el-select>
      <el-select v-model="filters.status" placeholder="全部状态" clearable size="small" style="width: 120px">
        <el-option label="启用" value="active" />
        <el-option label="停用" value="disabled" />
      </el-select>
      <el-button type="primary" size="small" @click="page = 1; loadList()">查询</el-button>
      <el-button size="small" @click="resetFilters">重置</el-button>
    </div>

    <el-alert v-if="loadError" :title="loadError" type="error" show-icon class="mb-3" />

    <el-table v-loading="loading" :data="rows" stripe border size="small">
      <el-table-column prop="templateName" label="模板名称" min-width="180" />
      <el-table-column label="版本" width="76">
        <template #default="{ row }">
          <el-tag size="small" type="info">v{{ row.version }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="适用客户" min-width="150">
        <template #default="{ row }">
          <el-tag v-if="!row.customerId" size="small" type="primary" effect="plain">全部客户</el-tag>
          <span v-else>{{ row.customerScopeLabel }}</span>
        </template>
      </el-table-column>
      <el-table-column label="适用仓库" min-width="140">
        <template #default="{ row }">{{ row.warehouseCode }} · {{ row.warehouseName }}</template>
      </el-table-column>
      <el-table-column prop="currency" label="币种" width="76" />
      <el-table-column label="生效时间" width="165">
        <template #default="{ row }">{{ formatFullDateTime(row.effectiveAt) }}</template>
      </el-table-column>
      <el-table-column label="已定价服务摘要" min-width="240" show-overflow-tooltip>
        <template #default="{ row }">{{ enabledRuleSummary(row) }}</template>
      </el-table-column>
      <el-table-column label="状态" width="84">
        <template #default="{ row }">
          <el-tag :type="row.status === 'active' ? 'success' : 'info'" size="small">
            {{ row.status === 'active' ? '启用' : '停用' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="175" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" size="small" @click="openView(row)">查看</el-button>
          <el-button v-if="canManage" link type="primary" size="small" @click="openEdit(row)">编辑</el-button>
          <el-button
            v-if="canManage"
            link
            :type="row.status === 'active' ? 'warning' : 'success'"
            size="small"
            @click="toggleStatus(row)"
          >
            {{ row.status === 'active' ? '停用' : '启用' }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-empty v-if="!loading && !rows.length && !loadError" description="暂无工单收费模板，请点击右上角新建" />
    <ListPagination v-model:page="page" v-model:page-size="pageSize" :total="total" @change="loadList" />

    <el-dialog
      v-model="dialogVisible"
      :title="dialogReadOnly ? `查看收费模板（v${editingVersion}）` : editingId ? `编辑收费模板（当前 v${editingVersion}）` : '新建工单收费模板'"
      width="920px"
      top="4vh"
      destroy-on-close
    >
      <el-alert
        type="info"
        :closable="false"
        show-icon
        class="mb-3"
        title="同一客户同一仓库同一时间只能启用一个模板。修改模板仅影响后续新提交或尚未完成计费的工单，已完成工单保留当时的单价与版本快照。"
      />

      <el-form label-width="96px" size="small" :disabled="dialogReadOnly">
        <el-row :gutter="14">
          <el-col :span="12">
            <el-form-item label="模板名称" required>
              <el-input v-model="form.templateName" maxlength="120" placeholder="如 南非JHB标准增值服务价目表" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="适用仓库" required>
              <el-select v-model="form.warehouseCode" filterable placeholder="请选择适用仓库" style="width: 100%">
                <el-option
                  v-for="w in warehouses"
                  :key="w.warehouseCode"
                  :value="w.warehouseCode"
                  :label="`${w.warehouseCode} · ${w.warehouseName}`"
                />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="适用客户" required>
              <el-radio-group v-model="form.customerMode" @change="form.customerId = null">
                <el-radio value="all">全部客户</el-radio>
                <el-radio value="specific">指定客户</el-radio>
              </el-radio-group>
            </el-form-item>
          </el-col>
          <el-col v-if="form.customerMode === 'specific'" :span="12">
            <el-form-item label="选择客户" required>
              <el-select
                v-model="form.customerId"
                filterable
                remote
                reserve-keyword
                :remote-method="searchCustomers"
                :loading="customerSearching"
                placeholder="输入客户编码或名称搜索"
                style="width: 100%"
              >
                <el-option v-for="c in customers" :key="c.id" :value="c.id" :label="c.label" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="币种" required>
              <el-select v-model="form.currency" style="width: 100%">
                <el-option v-for="c in WORK_ORDER_CURRENCIES" :key="c.code" :value="c.code" :label="c.label" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="10">
            <el-form-item label="生效时间" required>
              <el-date-picker
                v-model="form.effectiveAt"
                type="datetime"
                value-format="YYYY-MM-DD HH:mm:ss"
                placeholder="选择生效时间"
                style="width: 100%"
              />
            </el-form-item>
          </el-col>
          <el-col :span="6">
            <el-form-item label="状态" required>
              <el-select v-model="form.status" style="width: 100%">
                <el-option label="启用" value="active" />
                <el-option label="停用" value="disabled" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="24">
            <el-form-item label="模板备注">
              <el-input v-model="form.remark" maxlength="500" placeholder="可选，说明计费口径或调价原因" />
            </el-form-item>
          </el-col>
        </el-row>

        <div class="section-title">服务类型定价明细（共 8 项，可逐项开启定价；「其它服务」支持人工报价）</div>
        <el-table :data="form.items" border size="small">
          <el-table-column prop="serviceLabel" label="服务类型" width="130" />
          <el-table-column label="启用定价" width="90" align="center">
            <template #default="{ row }">
              <el-switch v-model="row.enabled" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="计费方式" width="180">
            <template #default="{ row }">
              <el-select
                v-model="row.billingMode"
                size="small"
                style="width: 100%"
                :disabled="!row.enabled"
                @change="onBillingModeChange(row)"
              >
                <el-option
                  v-for="mode in allowedModesFor(row.serviceType)"
                  :key="mode.code"
                  :value="mode.code"
                  :label="mode.label"
                />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column :label="`单价（${form.currency}）`" width="160">
            <template #default="{ row }">
              <span v-if="row.billingMode === 'manual_quote'" class="muted-text">完成时仓库确认</span>
              <el-input-number
                v-else
                v-model="row.unitPrice"
                :disabled="!row.enabled"
                :min="0"
                :precision="2"
                :step="1"
                size="small"
                controls-position="right"
                style="width: 100%"
              />
            </template>
          </el-table-column>
          <el-table-column label="说明">
            <template #default="{ row }">
              <el-input v-model="row.remark" :disabled="!row.enabled" size="small" maxlength="200" placeholder="可选计费说明" />
            </template>
          </el-table-column>
        </el-table>
      </el-form>

      <template #footer>
        <el-button @click="dialogVisible = false">{{ dialogReadOnly ? '关闭' : '取消' }}</el-button>
        <el-button v-if="!dialogReadOnly" type="primary" :loading="saving" @click="submitForm">保存模板</el-button>
      </template>
    </el-dialog>
  </el-card>
</template>

<style scoped>
.page-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.page-title { font-size: 16px; font-weight: 600; }
.page-subtitle { margin: 4px 0 0; font-size: 12px; color: var(--el-text-color-secondary); }
.filter-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; background: #f8fafc; padding: 12px; border-radius: 8px; border: 1px solid var(--el-border-color-lighter); }
.section-title { font-weight: 600; font-size: 13px; margin: 12px 0 8px; color: var(--el-text-color-primary); }
.muted-text { font-size: 12px; color: var(--el-text-color-secondary); }
.mb-3 { margin-bottom: 12px; }
</style>
