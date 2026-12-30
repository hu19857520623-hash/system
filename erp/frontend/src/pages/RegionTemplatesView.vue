<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { erpConfirm } from '@/utils/messageBox'
import { outboundPricingApi } from '@/api/client.js'
import { useAppStore } from '@/stores/app'
import { userFacingError } from '@erp/shared/user-facing-error'
import {
  DEFAULT_REGION_DISPATCH_RULES,
  regionDispatchLabel,
  type RegionDispatchMethod,
  type RegionDispatchRule,
} from '@erp/shared/outbound-pricing'

const app = useAppStore()
const router = useRouter()

const canManage = computed(() => app.hasPerm('outbound_price_template.manage'))
const loading = ref(false)
const saving = ref(false)

const draft = ref<RegionDispatchRule[]>([])
const newCode = ref('')
const newLabel = ref('')
const newMethod = ref<RegionDispatchMethod>('卡派')

async function load() {
  loading.value = true
  try {
    const data = await outboundPricingApi.getBundle()
    draft.value = Array.isArray(data?.regionDispatchRules) && data.regionDispatchRules.length
      ? structuredClone(data.regionDispatchRules)
      : structuredClone(DEFAULT_REGION_DISPATCH_RULES)
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '加载地区模板失败'))
  } finally {
    loading.value = false
  }
}

function addRegion() {
  if (!canManage.value) return
  const code = newCode.value.trim().toLowerCase()
  const label = newLabel.value.trim()
  if (!code || !label) {
    ElMessage.warning('请填写地区代码和名称')
    return
  }
  if (!/^[a-z0-9_-]+$/.test(code)) {
    ElMessage.warning('地区代码仅支持小写字母、数字、下划线、连字符')
    return
  }
  if (draft.value.some((r) => r.code.toLowerCase() === code)) {
    ElMessage.warning('该地区代码已存在')
    return
  }
  draft.value.push({
    id: `rd-${code}-${Date.now()}`,
    code,
    label,
    shippingMethod: newMethod.value,
    enabled: true,
    remark: '',
  })
  newCode.value = ''
  newLabel.value = ''
  newMethod.value = '卡派'
}

async function removeRegion(row: any) {
  if (!canManage.value) return
  try {
    await erpConfirm(
      `确定删除地区「${row.label}」？价格模板中该地区的历史费率将保留，如需清理请在出库价格模板中调整。`,
      '删除地区',
      { type: 'warning', confirmButtonText: '确认删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  const persisted = await (async () => {
    try {
      await outboundPricingApi.deleteRegionRule(row.id)
      return true
    } catch {
      return false
    }
  })()
  draft.value = draft.value.filter((r) => r.id !== row.id)
  ElMessage.success(persisted ? '地区规则已删除' : '已从编辑列表移除')
}

function resetDefaults() {
  if (!canManage.value) return
  draft.value = structuredClone(DEFAULT_REGION_DISPATCH_RULES)
  ElMessage.info('已恢复默认地区规则到列表，点击「保存」生效')
}

async function save() {
  if (!canManage.value) return
  if (!draft.value.length) {
    ElMessage.warning('至少保留一条地区配送规则')
    return
  }
  const seen = new Set<string>()
  for (const r of draft.value) {
    const code = String(r.code || '').trim().toLowerCase()
    if (!code || !String(r.label || '').trim()) {
      ElMessage.warning('地区代码和名称不能为空')
      return
    }
    if (seen.has(code)) {
      ElMessage.warning(`地区代码「${code}」重复`)
      return
    }
    seen.add(code)
  }
  saving.value = true
  try {
    const data = await outboundPricingApi.saveRegionRules(draft.value)
    draft.value = Array.isArray(data?.regionDispatchRules) ? data.regionDispatchRules : draft.value
    ElMessage.success('地区模板已保存，已同步到 OMS 出库试算')
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '保存地区模板失败'))
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="region-page" v-loading="loading">
    <header class="page-hero">
      <div>
        <p class="eyebrow">REGION DISPATCH TEMPLATES</p>
        <h1>地区模板</h1>
        <p class="subtitle">
          维护发货目的地区及默认配送方式（卡派 / 快递）；OMS 预约发货与出库试算实时读取此处规则。
        </p>
      </div>
      <div class="hero-actions">
        <el-button @click="router.push('/outbound-price-templates')">出库价格模板</el-button>
        <el-button v-if="canManage" @click="resetDefaults">恢复默认</el-button>
        <el-button v-if="canManage" type="primary" :loading="saving" @click="save">保存</el-button>
      </div>
    </header>

    <el-alert
      type="info"
      :closable="false"
      show-icon
      title="地区匹配说明"
      description="Takealot 入仓按目的仓映射到 jhb / cpt / dbn 等地区代码（保持与原 OMS 一致，不改动 ERP Takealot 目的仓配置）。新增或启用地区并保存后，将自动在出库价格模板中初始化默认物流费与自提费。"
    />

    <el-card v-if="canManage" shadow="never" class="add-card">
      <div class="add-title">添加地区</div>
      <div class="add-row">
        <el-input v-model="newCode" size="small" placeholder="地区代码（如 pe / pta）" style="width: 180px" />
        <el-input v-model="newLabel" size="small" placeholder="地区名称（如 Pretoria 比勒陀利亚）" style="width: 260px" />
        <el-select v-model="newMethod" size="small" style="width: 140px">
          <el-option label="卡派" value="卡派" />
          <el-option label="快递" value="快递" />
        </el-select>
        <el-button type="primary" size="small" @click="addRegion">添加地区</el-button>
      </div>
    </el-card>

    <div class="overview-grid">
      <el-card v-for="rule in draft" :key="rule.id" shadow="never" class="region-card">
        <div class="region-card-label">{{ rule.label }}</div>
        <div class="region-card-code mono">{{ rule.code }}</div>
        <div class="region-card-method">{{ rule.shippingMethod }}</div>
        <el-tag :type="rule.enabled ? 'success' : 'info'" size="small">
          {{ rule.enabled ? '已启用' : '已停用' }}
        </el-tag>
      </el-card>
    </div>

    <el-card shadow="never" class="table-card">
      <el-table :data="draft" size="small" border>
        <el-table-column label="代码" width="130">
          <template #default="{ row }">
            <el-input
              v-model="row.code"
              size="small"
              :disabled="!canManage"
              class="mono"
              @blur="row.code = String(row.code || '').trim().toLowerCase()"
            />
          </template>
        </el-table-column>
        <el-table-column label="地区名称" min-width="180">
          <template #default="{ row }">
            <el-input v-model="row.label" size="small" :disabled="!canManage" />
          </template>
        </el-table-column>
        <el-table-column label="默认配送方式" width="130">
          <template #default="{ row }">
            <el-select v-model="row.shippingMethod" size="small" :disabled="!canManage" style="width: 100%">
              <el-option label="卡派" value="卡派" />
              <el-option label="快递" value="快递" />
            </el-select>
          </template>
        </el-table-column>
        <el-table-column label="说明" min-width="200">
          <template #default="{ row }">
            <el-input v-model="row.remark" size="small" :disabled="!canManage" placeholder="备注说明" />
          </template>
        </el-table-column>
        <el-table-column label="启用" width="90" align="center">
          <template #default="{ row }">
            <el-switch v-model="row.enabled" size="small" :disabled="!canManage" />
          </template>
        </el-table-column>
        <el-table-column label="OMS 预约发货展示" min-width="180">
          <template #default="{ row }">
            <span class="preview-text">{{ row.enabled ? regionDispatchLabel(row as any) : '—' }}</span>
          </template>
        </el-table-column>
        <el-table-column v-if="canManage" label="操作" width="90" align="center">
          <template #default="{ row }">
            <el-button link type="danger" size="small" @click="removeRegion(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>
  </section>
</template>

<style scoped>
.region-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.page-hero {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 22px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: linear-gradient(120deg, rgba(14, 165, 233, 0.07), transparent 55%), #fff;
}
.eyebrow {
  margin: 0 0 6px;
  color: var(--primary);
  font: 700 10px/1 var(--font-mono, Consolas, monospace);
  letter-spacing: 0.14em;
}
.page-hero h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
}
.subtitle {
  margin: 6px 0 0;
  color: var(--text-muted);
  font-size: 13px;
}
.hero-actions {
  display: flex;
  gap: 8px;
}
.add-card,
.table-card,
.region-card {
  border-radius: 14px;
  border: 1px solid var(--border);
}
.add-title {
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 700;
}
.add-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.overview-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 12px;
}
.region-card {
  text-align: center;
}
.region-card-label {
  font-size: 13px;
  font-weight: 700;
}
.region-card-code {
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-muted);
}
.region-card-method {
  margin: 8px 0 6px;
  font-size: 18px;
  font-weight: 700;
  color: var(--primary);
}
.mono {
  font-family: var(--font-mono, Consolas, monospace);
}
.preview-text {
  font-size: 12px;
  color: var(--text-secondary);
}
</style>
