<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { customerApi } from '@/api/client.js'
import { fmtTime } from '@/api/mappers'
import { useAppStore } from '@/stores/app'
import { userFacingError } from '@erp/shared/user-facing-error'
import {
  endChangedRecharge,
  newRechargeNo,
  readRecharge,
  runRecharge,
  type RechargeAttempt,
} from '@erp/shared/recharge-workflow'

defineOptions({ name: 'ManualRechargeView' })

interface CustomerOption {
  id: number
  customerCode: string
  customerName: string
  companyName?: string | null
  balance: number
  status: number
  readOnly?: boolean
}

interface RechargeRecordRow {
  id: number
  rechargeNo: string
  customerCode: string
  customerName: string
  amount: number
  paymentMethod: string
  status: string
  operatorName?: string
  remark?: string | null
  createdAt: string
}

const PAYMENT_METHODS = [
  { value: 'bank', label: '银行转账' },
  { value: 'alipay', label: '支付宝' },
  { value: 'wechat', label: '微信' },
  { value: 'cash', label: '现金' },
  { value: 'card', label: '银行卡' },
  { value: 'other', label: '其他' },
] as const

const METHOD_LABELS: Record<string, string> = Object.fromEntries(
  PAYMENT_METHODS.map((item) => [item.value, item.label]),
)
const STATUS_LABELS: Record<string, string> = {
  confirmed: '已确认',
  pending: '待确认',
  cancelled: '已取消',
  failed: '失败',
}

const app = useAppStore()
const route = useRoute()

const canRecharge = computed(
  () => app.authenticatedUser?.roleCode === 'admin' || app.hasPerm('budget_credit.create'),
)
const rechargeScope = computed(() => {
  const id = app.authenticatedUser?.id
  return id ? `erp:manual-recharge:${id}` : ''
})

const customers = ref<CustomerOption[]>([])
const customersLoading = ref(false)
const customerLoadError = ref('')

const selectedCustomerId = ref<number | undefined>()
const amount = ref<number | undefined>()
const paymentMethod = ref<string>('bank')
const remark = ref('')

const submitting = ref(false)
const submitError = ref('')
const submitSuccess = ref('')
const pendingAttempt = ref<RechargeAttempt | null>(null)
const pendingReadError = ref('')

const records = ref<RechargeRecordRow[]>([])
const recordsLoading = ref(false)
const recordsError = ref('')

const selectedCustomer = computed(() =>
  customers.value.find((item) => item.id === selectedCustomerId.value) ?? null,
)

const money = (value: number) => `¥${Number(value || 0).toFixed(2)}`

function mapOption(row: any): CustomerOption {
  return {
    id: Number(row.id),
    customerCode: String(row.customerCode || ''),
    customerName: String(row.customerName || ''),
    companyName: row.companyName ?? null,
    balance: Number(row.balance || 0),
    status: Number(row.status ?? 1),
    readOnly: Boolean(row.readOnly),
  }
}

function upsertCustomerOption(option: CustomerOption) {
  const index = customers.value.findIndex((item) => item.id === option.id)
  if (index >= 0) {
    customers.value[index] = option
  } else {
    customers.value = [option, ...customers.value]
  }
}

function refreshPendingState() {
  pendingAttempt.value = null
  pendingReadError.value = ''
  if (!rechargeScope.value) return
  try {
    pendingAttempt.value = readRecharge(localStorage, rechargeScope.value)
  } catch (error) {
    pendingReadError.value = userFacingError(error)
  }
}

async function loadCustomers(keyword = '') {
  customersLoading.value = true
  customerLoadError.value = ''
  try {
    const response = await customerApi.list({
      status: 1,
      keyword: keyword.trim() || undefined,
      page: 1,
      pageSize: 100,
    })
    const items = (response.items || [])
      .map(mapOption)
      .filter((item) => item.id > 0 && !item.readOnly && item.status === 1)
    const current = selectedCustomer.value
    customers.value = current && !items.some((item) => item.id === current.id)
      ? [current, ...items]
      : items
  } catch (error) {
    customerLoadError.value = userFacingError(error)
  } finally {
    customersLoading.value = false
  }
}

async function ensureCustomerFromRoute() {
  const raw = route.query.customerId
  if (raw == null || raw === '' || Array.isArray(raw)) return
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) return
  if (!customers.value.some((item) => item.id === id)) {
    try {
      const detail = await customerApi.detail(id)
      const option = mapOption(detail)
      if (option.id > 0 && !option.readOnly && option.status === 1) {
        upsertCustomerOption(option)
      }
    } catch {
      return
    }
  }
  if (customers.value.some((item) => item.id === id)) {
    selectedCustomerId.value = id
  }
}

async function loadRecords() {
  recordsLoading.value = true
  recordsError.value = ''
  try {
    const result = await customerApi.rechargeRecords({
      customerId: selectedCustomerId.value || undefined,
      page: 1,
      pageSize: 20,
    })
    records.value = Array.isArray(result?.items) ? result.items : []
  } catch (error) {
    records.value = []
    recordsError.value = userFacingError(error)
  } finally {
    recordsLoading.value = false
  }
}

async function executeAttempt(attempt: RechargeAttempt) {
  if (!canRecharge.value || submitting.value) return
  if (!attempt.customerId || attempt.customerId <= 0) {
    submitError.value = '请选择要充值的客户'
    return
  }
  submitting.value = true
  submitError.value = ''
  submitSuccess.value = ''
  try {
    const outcome = await runRecharge(
      localStorage,
      rechargeScope.value,
      attempt,
      (payload) =>
        customerApi.recharge(payload.customerId!, {
          rechargeNo: payload.rechargeNo,
          amount: payload.amount,
          paymentMethod: payload.paymentMethod || 'bank',
          remark: payload.remark || undefined,
        }),
    )
    const updated = customers.value.find((item) => item.id === attempt.customerId)
    if (updated) {
      updated.balance = Number(outcome.result.balance)
    }
    refreshPendingState()
    if (outcome.completed) {
      submitSuccess.value = `${attempt.customerCode} 充值 ${money(attempt.amount)} 已到账，最新余额 ${money(outcome.result.balance)}（单号 ${attempt.rechargeNo}）`
      ElMessage.success('客户手动充值已到账')
      amount.value = undefined
      remark.value = ''
    } else {
      ElMessage.warning(outcome.message)
      submitError.value = outcome.message
    }
    await loadRecords()
  } catch (error) {
    refreshPendingState()
    const message = userFacingError(error)
    submitError.value = message
    ElMessage.error(message)
  } finally {
    submitting.value = false
  }
}

async function submitManualRecharge() {
  if (!canRecharge.value || submitting.value) return
  submitError.value = ''
  submitSuccess.value = ''
  if (pendingReadError.value || pendingAttempt.value) {
    submitError.value = '当前存在待核对的原充值单，请先处理上方原充值单后再发起新充值'
    return
  }
  const customer = selectedCustomer.value
  if (!customer) {
    submitError.value = '请选择要充值的客户'
    return
  }
  const numericAmount = Number(amount.value)
  if (!Number.isFinite(numericAmount) || numericAmount <= 0 || !/^\d{1,12}(\.\d{1,2})?$/.test(String(numericAmount))) {
    submitError.value = '请输入有效的充值金额（大于 0，最多两位小数）'
    return
  }
  const trimmedRemark = remark.value.trim()
  if (trimmedRemark.length > 500) {
    submitError.value = '充值备注最多 500 个字符'
    return
  }
  const methodLabel = METHOD_LABELS[paymentMethod.value] || paymentMethod.value
  try {
    await ElMessageBox.confirm(
      `确认为客户「${customer.customerCode} · ${customer.customerName}」手动充值 ${money(numericAmount)}（${methodLabel}）？确认后立即增加客户余额并同步至 OMS。`,
      '确认手动充值',
      { type: 'warning', confirmButtonText: '确认充值', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  const attempt: RechargeAttempt = {
    customerId: customer.id,
    customerCode: customer.customerCode,
    customerName: customer.customerName,
    rechargeNo: newRechargeNo(),
    amount: Number(numericAmount.toFixed(2)),
    paymentMethod: paymentMethod.value,
    remark: trimmedRemark || undefined,
  }
  await executeAttempt(attempt)
}

async function retryPending() {
  if (!pendingAttempt.value) return
  await executeAttempt(pendingAttempt.value)
}

function dismissChangedPending() {
  if (!pendingAttempt.value || !rechargeScope.value) return
  try {
    endChangedRecharge(localStorage, rechargeScope.value, pendingAttempt.value)
    refreshPendingState()
    submitError.value = ''
    ElMessage.info('已结束异常原充值单，请核对充值记录和客户余额')
  } catch (error) {
    ElMessage.error(userFacingError(error))
  }
}

async function refreshAll() {
  await Promise.all([loadCustomers(), loadRecords()])
}

onMounted(async () => {
  refreshPendingState()
  await loadCustomers()
  await ensureCustomerFromRoute()
  await loadRecords()
})

watch(() => route.query.customerId, () => {
  void ensureCustomerFromRoute()
})

watch(selectedCustomerId, () => {
  void loadRecords()
})

watch(() => app.authenticatedUser?.id, () => {
  refreshPendingState()
})
</script>

<template>
  <div class="manual-recharge-page">
    <el-card shadow="never">
      <div class="page-head">
        <div>
          <h2>客户充值</h2>
          <p>财务手动为客户账户入账，确认后立即增加客户余额并自动同步至 OMS</p>
        </div>
        <el-button :loading="customersLoading || recordsLoading" @click="refreshAll">刷新</el-button>
      </div>

      <el-alert
        v-if="pendingReadError"
        :title="pendingReadError"
        type="error"
        :closable="false"
        show-icon
        class="mb-3"
      />

      <el-alert
        v-if="pendingAttempt"
        type="warning"
        :closable="false"
        show-icon
        class="mb-3"
        :title="`存在待核对充值单：${pendingAttempt.customerCode} · ${pendingAttempt.rechargeNo} · ${money(pendingAttempt.amount)}`"
      >
        <div class="pending-actions">
          <el-button
            v-if="!pendingAttempt.contentChanged"
            type="warning"
            size="small"
            :loading="submitting"
            @click="retryPending"
          >
            重试原充值单
          </el-button>
          <el-button
            v-else
            type="danger"
            size="small"
            @click="dismissChangedPending"
          >
            已核对记录，结束此异常单
          </el-button>
        </div>
      </el-alert>

      <el-alert
        v-if="customerLoadError"
        :title="`客户列表读取失败：${customerLoadError}`"
        type="error"
        :closable="false"
        show-icon
        class="mb-3"
      />

      <el-alert
        v-if="submitSuccess"
        :title="submitSuccess"
        type="success"
        :closable="false"
        show-icon
        class="mb-3"
      />

      <el-alert
        v-if="submitError"
        :title="submitError"
        type="error"
        :closable="false"
        show-icon
        class="mb-3"
      />

      <el-form
        label-width="110px"
        novalidate
        :disabled="submitting || !canRecharge || !!pendingAttempt || !!pendingReadError"
        class="recharge-form"
        @submit.prevent="submitManualRecharge"
      >
        <el-form-item label="选择客户" required>
          <el-select
            v-model="selectedCustomerId"
            filterable
            remote
            clearable
            reserve-keyword
            placeholder="输入客户代码或名称搜索"
            :remote-method="loadCustomers"
            :loading="customersLoading"
            style="width: 420px; max-width: 100%"
          >
            <el-option
              v-for="item in customers"
              :key="item.id"
              :value="item.id"
              :label="`${item.customerCode} · ${item.customerName}（余额 ${money(item.balance)}）`"
            />
          </el-select>
        </el-form-item>

        <el-form-item v-if="selectedCustomer" label="当前账户余额">
          <div class="balance-info">
            <strong>{{ money(selectedCustomer.balance) }}</strong>
            <span v-if="selectedCustomer.companyName" class="balance-company">{{ selectedCustomer.companyName }}</span>
          </div>
        </el-form-item>

        <el-form-item label="充值金额(RMB)" required>
          <el-input-number
            v-model="amount"
            :min="0.01"
            :max="999999999999.99"
            :step="0.01"
            :precision="2"
            :controls="false"
            placeholder="请输入充值金额"
            style="width: 240px"
          />
        </el-form-item>

        <el-form-item label="支付方式" required>
          <el-select v-model="paymentMethod" style="width: 240px">
            <el-option
              v-for="item in PAYMENT_METHODS"
              :key="item.value"
              :value="item.value"
              :label="item.label"
            />
          </el-select>
        </el-form-item>

        <el-form-item label="充值备注">
          <el-input
            v-model="remark"
            type="textarea"
            :rows="2"
            maxlength="500"
            show-word-limit
            placeholder="选填：如银行转账流水号、线下收款说明等"
            style="width: 420px; max-width: 100%"
          />
        </el-form-item>

        <el-form-item>
          <el-button
            type="primary"
            native-type="submit"
            :loading="submitting"
            :disabled="!canRecharge || !selectedCustomerId || !amount || !!pendingAttempt || !!pendingReadError"
          >
            确认充值入账
          </el-button>
        </el-form-item>
      </el-form>
    </el-card>

    <el-card shadow="never">
      <div class="records-head">
        <h3>{{ selectedCustomer ? `${selectedCustomer.customerCode} 最近充值记录` : '最近客户充值记录' }}</h3>
        <el-button size="small" :loading="recordsLoading" @click="loadRecords">刷新记录</el-button>
      </div>
      <el-alert v-if="recordsError" :title="recordsError" type="error" :closable="false" class="mb-3" />
      <el-table v-loading="recordsLoading" :data="records" row-key="id" border stripe empty-text="暂无充值记录">
        <el-table-column label="充值时间" width="165">
          <template #default="{ row }">{{ fmtTime(row.createdAt) }}</template>
        </el-table-column>
        <el-table-column prop="rechargeNo" label="充值单号" min-width="200" show-overflow-tooltip />
        <el-table-column label="客户" min-width="180" show-overflow-tooltip>
          <template #default="{ row }">{{ row.customerCode }} · {{ row.customerName }}</template>
        </el-table-column>
        <el-table-column label="充值金额(RMB)" width="140" align="right">
          <template #default="{ row }">{{ money(row.amount) }}</template>
        </el-table-column>
        <el-table-column label="支付方式" width="110">
          <template #default="{ row }">{{ METHOD_LABELS[row.paymentMethod] || row.paymentMethod }}</template>
        </el-table-column>
        <el-table-column label="状态" width="95">
          <template #default="{ row }">
            <el-tag :type="row.status === 'confirmed' ? 'success' : 'info'">
              {{ STATUS_LABELS[row.status] || row.status }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="operatorName" label="操作人" min-width="110" />
        <el-table-column prop="remark" label="备注" min-width="200" show-overflow-tooltip />
      </el-table>
    </el-card>
  </div>
</template>

<style scoped>
.manual-recharge-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
.page-head h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
}
.page-head p {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-muted);
}
.recharge-form {
  max-width: 600px;
}
.balance-info {
  display: flex;
  align-items: baseline;
  gap: 12px;
}
.balance-info strong {
  font-size: 16px;
  color: var(--el-color-success);
}
.balance-company {
  font-size: 12px;
  color: var(--text-muted);
}
.records-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.records-head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.pending-actions {
  margin-top: 8px;
}
.mb-3 {
  margin-bottom: 12px;
}
</style>
