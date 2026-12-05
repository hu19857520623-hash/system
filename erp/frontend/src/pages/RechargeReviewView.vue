<script setup lang="ts">
import { computed, onActivated, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { rechargeApplicationApi, triggerBrowserDownload } from '@/api/client.js'
import { useAppStore } from '@/stores/app'
import { userFacingError } from '@erp/shared/user-facing-error'

withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false })

type Row = { rechargeNo: string; customerCode: string; customerName: string; amount: string; bankName: string; accountName: string; accountTail: string; bankReference: string; proofFilename: string; status: 'pending' | 'approved' | 'rejected'; createdAt: string; reviewNote?: string }
const statuses = { pending: '待审核', approved: '已入账', rejected: '未通过', all: '全部' }
const app = useAppStore()
const canReview = computed(() => app.authenticatedUser?.roleCode === 'admin' || app.hasPerm('budget_credit.create'))
const status = ref<keyof typeof statuses>('pending')
const rows = ref<Row[]>([])
const total = ref(0)
const page = ref(1)
const loading = ref(false)
const activeReview = ref('')
const error = ref('')
let sequence = 0

async function load() {
  const attempt = ++sequence
  loading.value = true
  error.value = ''
  try {
    const data = await rechargeApplicationApi.list({ status: status.value, page: page.value })
    if (attempt === sequence) { rows.value = data.items; total.value = data.total }
  } catch (e) {
    if (attempt === sequence) { rows.value = []; total.value = 0; error.value = userFacingError(e) }
  } finally {
    if (attempt === sequence) loading.value = false
  }
}

async function download(row: Row) {
  try {
    const result = await rechargeApplicationApi.proof(row.rechargeNo)
    triggerBrowserDownload(result.blob, result.fileName)
  } catch (e) { ElMessage.error(userFacingError(e)) }
}

async function review(row: Row, decision: 'approve' | 'reject') {
  if (activeReview.value || !canReview.value) return
  activeReview.value = row.rechargeNo
  try {
    const summary = `${row.customerCode} · ${row.rechargeNo} · ¥${Number(row.amount).toFixed(2)}（${row.bankName} 尾号 ${row.accountTail} · 流水号 ${row.bankReference}）`
    let note: string | undefined
    try {
      if (decision === 'approve') {
        await ElMessageBox.confirm(`${summary}。请确认银行实际到账金额和流水一致。审核通过后立即增加客户余额。`, '确认收款入账', { type: 'warning', confirmButtonText: '确认到账' })
      } else {
        const result = await ElMessageBox.prompt(summary, '填写驳回原因', { inputType: 'textarea', inputValidator: value => value?.trim() && value.trim().length <= 300 ? true : '请填写 1–300 个字符的原因', confirmButtonText: '驳回申请' })
        note = result.value.trim()
      }
    } catch { return }
    const result = await rechargeApplicationApi.review(row.rechargeNo, { decision, note })
    if (result.syncPending) ElMessage.warning('已入账，OMS 同步待刷新，请核对原申请')
    else ElMessage.success(decision === 'approve' ? '已确认收款并入账' : '已驳回充值申请')
    await load()
  } catch (e) {
    ElMessage.error(userFacingError(e))
    await load()
  } finally { activeReview.value = '' }
}

let initialLoadDone = false
onMounted(() => {
  initialLoadDone = true
  void load()
})
onActivated(() => {
  if (initialLoadDone) {
    initialLoadDone = false
    return
  }
  void load()
})
</script>

<template>
  <el-card shadow="never" :class="{ 'is-embedded': embedded }">
    <div v-if="!embedded" style="margin-bottom: 12px">
      <h2 style="margin: 0; font-size: 18px; font-weight: 650">收款审核</h2>
      <p style="margin: 4px 0 0; font-size: 12px; color: var(--text-muted)">核对 OMS 客户提交的银行转账凭证与交易流水号，审核通过后自动增加客户余额</p>
    </div>
    <el-space wrap class="mb-3">
      <el-select v-model="status" aria-label="审核状态" style="width: 150px" @change="page = 1; load()">
        <el-option v-for="(label, value) in statuses" :key="value" :label="label" :value="value" />
      </el-select>
      <el-button :loading="loading" @click="load">刷新</el-button>
    </el-space>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <el-table v-loading="loading" :data="rows" empty-text="暂无充值申请" row-key="rechargeNo">
      <el-table-column prop="rechargeNo" label="申请单号" min-width="230" />
      <el-table-column label="客户" min-width="140"><template #default="{ row }">{{ row.customerCode }} · {{ row.customerName }}</template></el-table-column>
      <el-table-column label="金额（人民币）" min-width="120" align="right"><template #default="{ row }">¥{{ Number(row.amount).toFixed(2) }}</template></el-table-column>
      <el-table-column label="收款账户" min-width="155"><template #default="{ row }">{{ row.bankName }} · 尾号 {{ row.accountTail }}</template></el-table-column>
      <el-table-column prop="bankReference" label="银行流水号" min-width="150" show-overflow-tooltip />
      <el-table-column label="状态" width="92"><template #default="{ row }">{{ statuses[row.status as keyof typeof statuses] }}</template></el-table-column>
      <el-table-column label="提交时间" min-width="165"><template #default="{ row }">{{ new Date(row.createdAt).toLocaleString() }}</template></el-table-column>
      <el-table-column prop="reviewNote" label="审核说明" min-width="135" show-overflow-tooltip />
      <el-table-column label="操作" fixed="right" min-width="205"><template #default="{ row }">
        <el-button link type="primary" @click="download(row as Row)">下载凭证</el-button>
        <template v-if="canReview && row.status === 'pending'">
          <el-button link type="success" :disabled="!!activeReview" @click="review(row as Row, 'approve')">通过</el-button>
          <el-button link type="danger" :disabled="!!activeReview" @click="review(row as Row, 'reject')">驳回</el-button>
        </template>
      </template></el-table-column>
    </el-table>
    <el-pagination v-model:current-page="page" :page-size="20" :total="total" layout="total, prev, pager, next" @current-change="load" />
  </el-card>
</template>
