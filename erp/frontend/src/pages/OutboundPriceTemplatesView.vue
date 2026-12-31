<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { erpConfirm } from '@/utils/messageBox'
import { clonePlain } from '@/utils/clonePlain'
import { outboundApi, outboundPricingApi } from '@/api/client.js'
import { useAppStore } from '@/stores/app'
import { userFacingError } from '@erp/shared/user-facing-error'
import {
  DEFAULT_PRICE_TEMPLATE,
  DEFAULT_REGION_DISPATCH_RULES,
  DEFAULT_STORAGE_TEMPLATE,
  DEFAULT_VOLUMETRIC_RATIO,
  defaultPickupRegionRule,
  defaultRegionShippingRates,
  enabledDispatchRules,
  regionLabel,
  syncPriceTemplateRegions,
  type PriceTemplate,
  type RegionDispatchRule,
  type StorageRentTemplate,
} from '@erp/shared/outbound-pricing'

const app = useAppStore()
const router = useRouter()

const canManage = computed(() => app.hasPerm('outbound_price_template.manage'))
const loading = ref(false)
const saving = ref(false)

const priceTemplates = ref<PriceTemplate[]>([])
const regionDispatchRules = ref<RegionDispatchRule[]>([...DEFAULT_REGION_DISPATCH_RULES])
const storageDraft = ref<StorageRentTemplate>({ ...DEFAULT_STORAGE_TEMPLATE })

const activeRegion = ref('jhb')
const selectedId = ref('')
const priceDraft = ref<PriceTemplate>(clonePlain(DEFAULT_PRICE_TEMPLATE))
const cartonSpecs = ref<any[]>([])
const cartonDraft = ref({ specCode: '', name: '', barcode: '', lengthCm: 20, widthCm: 15, heightCm: 10, unitPrice: 0, warehouseCode: '', enabled: true, sortOrder: 0, remark: '' })

async function loadCartonSpecs() {
  try { cartonSpecs.value = await outboundApi.cartonSpecs({}) as any[] } catch { cartonSpecs.value = [] }
}
async function saveCartonSpec() {
  try {
    await outboundApi.saveCartonSpec(cartonDraft.value)
    ElMessage.success('纸箱规格已保存')
    await loadCartonSpecs()
  } catch (e) { ElMessage.error(userFacingError(e)) }
}
function packagingDraft() {
  if (!priceDraft.value.packaging) {
    priceDraft.value.packaging = { originalCartonFree: true, customerCartonFree: true, customMode: 'none', customFixedAmount: 0, customRatePerCbm: 0 }
  }
  return priceDraft.value.packaging
}

const dispatchRules = computed(() => {
  const enabled = enabledDispatchRules(regionDispatchRules.value)
  return enabled.length ? enabled : regionDispatchRules.value
})

function templatesForRegion(code: string) {
  return priceTemplates.value.filter((t) => t.regionCode.toLowerCase() === code.toLowerCase())
}

const regionTemplates = computed(() => templatesForRegion(activeRegion.value))
const activeRule = computed(() =>
  dispatchRules.value.find((r) => r.code.toLowerCase() === activeRegion.value.toLowerCase()),
)

const activeShippingRates = computed(() => {
  const code = activeRegion.value
  return priceDraft.value.shippingByRegion?.[code] ?? defaultRegionShippingRates()
})

const activePickupRule = computed(() => {
  const code = activeRegion.value
  return priceDraft.value.pickupByRegion?.[code] ?? defaultPickupRegionRule()
})

const sharedVolumetricRatio = computed({
  get() {
    return activeShippingRates.value['卡派']?.volumetricRatio ?? DEFAULT_VOLUMETRIC_RATIO
  },
  set(val: number) {
    const code = activeRegion.value
    const current = priceDraft.value.shippingByRegion[code] ?? defaultRegionShippingRates()
    priceDraft.value = {
      ...priceDraft.value,
      shippingByRegion: {
        [code]: {
          ...current,
          卡派: { ...current['卡派'], volumetricRatio: val },
          快递: { ...current['快递'], volumetricRatio: val },
        },
      },
    }
  },
})

function updateChannelField(channel: '卡派' | '快递', field: 'ratePerKg' | 'minCharge', val: number) {
  const code = activeRegion.value
  const current = priceDraft.value.shippingByRegion[code] ?? defaultRegionShippingRates()
  priceDraft.value = {
    ...priceDraft.value,
    shippingByRegion: {
      [code]: {
        ...current,
        [channel]: {
          ...current[channel],
          mode: 'weight',
          [field]: val,
        },
      },
    },
  }
}

function updatePickupField(field: 'perOrder' | 'perUnit' | 'minCharge', val: number) {
  const code = activeRegion.value
  const current = priceDraft.value.pickupByRegion?.[code] ?? defaultPickupRegionRule()
  priceDraft.value = {
    ...priceDraft.value,
    pickupByRegion: {
      [code]: {
        ...current,
        [field]: val,
      },
    },
  }
}

function syncDraftSelection(preferredRegion?: string, preferredId?: string) {
  const regions = dispatchRules.value
  const targetRegion =
    preferredRegion && regions.some((r) => r.code === preferredRegion)
      ? preferredRegion
      : regions.some((r) => r.code === activeRegion.value)
        ? activeRegion.value
        : (regions[0]?.code ?? 'jhb')
  activeRegion.value = targetRegion

  const list = templatesForRegion(targetRegion)
  const picked = list.find((t) => t.id === (preferredId || selectedId.value)) ?? list[0]
  if (picked) {
    selectedId.value = picked.id
    priceDraft.value = clonePlain(picked)
  } else {
    const fallback = syncPriceTemplateRegions(
      {
        ...DEFAULT_PRICE_TEMPLATE,
        id: `pt-${targetRegion}-std`,
        regionCode: targetRegion,
        name: `${regionLabel(targetRegion, regionDispatchRules.value)} 标准价`,
        shippingByRegion: { [targetRegion]: defaultRegionShippingRates() },
        pickupByRegion: { [targetRegion]: defaultPickupRegionRule() },
      },
      regionDispatchRules.value,
    )
    selectedId.value = fallback.id
    priceDraft.value = fallback
  }
}

async function load(preferredRegion?: string, preferredId?: string) {
  loading.value = true
  try {
    const data = await outboundPricingApi.getBundle()
    priceTemplates.value = Array.isArray(data?.priceTemplates) ? data.priceTemplates : []
    regionDispatchRules.value = Array.isArray(data?.regionDispatchRules) && data.regionDispatchRules.length
      ? data.regionDispatchRules
      : [...DEFAULT_REGION_DISPATCH_RULES]
    storageDraft.value = data?.storageTemplate
      ? clonePlain(data.storageTemplate)
      : { ...DEFAULT_STORAGE_TEMPLATE }
    syncDraftSelection(preferredRegion, preferredId)
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '加载出库价格模板失败'))
  } finally {
    loading.value = false
  }
}

function selectRegion(code: string) {
  activeRegion.value = code
  const list = templatesForRegion(code)
  if (list[0]) {
    selectedId.value = list[0].id
    priceDraft.value = clonePlain(list[0])
  } else {
    syncDraftSelection(code)
  }
}

function selectTemplate(id: string) {
  const found = regionTemplates.value.find((t) => t.id === id)
  if (found) {
    selectedId.value = found.id
    priceDraft.value = clonePlain(found)
  }
}

async function createTemplate() {
  if (!canManage.value) return
  const code = activeRegion.value
  const count = regionTemplates.value.length
  const newTpl = syncPriceTemplateRegions(
    {
      ...DEFAULT_PRICE_TEMPLATE,
      id: `pt-${code}-${Date.now()}`,
      regionCode: code,
      name: `${regionLabel(code, regionDispatchRules.value)} · 模板 ${count + 1}`,
      shippingByRegion: { [code]: defaultRegionShippingRates() },
      pickupByRegion: { [code]: defaultPickupRegionRule() },
      status: 'draft',
      updatedAt: new Date().toISOString().slice(0, 10),
    },
    regionDispatchRules.value,
  )
  saving.value = true
  try {
    const data = await outboundPricingApi.createPriceTemplate(newTpl)
    priceTemplates.value = data.priceTemplates || []
    syncDraftSelection(code, newTpl.id)
    ElMessage.success(`已新建模板「${newTpl.name}」`)
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '新建模板失败'))
  } finally {
    saving.value = false
  }
}

async function duplicateTemplate() {
  if (!canManage.value) return
  const code = activeRegion.value
  const clone: PriceTemplate = {
    ...clonePlain(priceDraft.value),
    id: `pt-${code}-${Date.now()}`,
    name: `${priceDraft.value.name} (副本)`,
    status: 'draft',
    updatedAt: new Date().toISOString().slice(0, 10),
  }
  saving.value = true
  try {
    const data = await outboundPricingApi.createPriceTemplate(clone)
    priceTemplates.value = data.priceTemplates || []
    syncDraftSelection(code, clone.id)
    ElMessage.success(`已复制模板「${clone.name}」`)
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '复制模板失败'))
  } finally {
    saving.value = false
  }
}

async function deleteTemplate() {
  if (!canManage.value) return
  if (regionTemplates.value.length <= 1) {
    ElMessage.warning(`${regionLabel(activeRegion.value, regionDispatchRules.value)} 至少保留一个价格模板`)
    return
  }
  try {
    await erpConfirm(
      `确定删除模板「${priceDraft.value.name}」？已绑定该模板的客户将回退到该地区默认生效模板。`,
      '删除价格模板',
      { type: 'warning', confirmButtonText: '确认删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  saving.value = true
  try {
    const data = await outboundPricingApi.deletePriceTemplate(priceDraft.value.id)
    priceTemplates.value = data.priceTemplates || []
    syncDraftSelection(activeRegion.value)
    ElMessage.success('模板已删除')
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '删除模板失败'))
  } finally {
    saving.value = false
  }
}

function resetDraftDefaults() {
  if (!canManage.value) return
  const code = activeRegion.value
  priceDraft.value = syncPriceTemplateRegions(
    {
      ...DEFAULT_PRICE_TEMPLATE,
      id: priceDraft.value.id,
      name: priceDraft.value.name,
      regionCode: code,
      shippingByRegion: { [code]: defaultRegionShippingRates() },
      pickupByRegion: { [code]: defaultPickupRegionRule() },
    },
    regionDispatchRules.value,
  )
  storageDraft.value = { ...DEFAULT_STORAGE_TEMPLATE, id: storageDraft.value.id }
  ElMessage.info('已恢复默认费率到编辑草稿，点击「保存模板」后生效')
}

async function saveAll() {
  if (!canManage.value) return
  if (!priceDraft.value.name.trim()) {
    ElMessage.warning('请填写价格模板名称')
    return
  }
  const rates = activeShippingRates.value
  const ratio = rates['卡派']?.volumetricRatio ?? DEFAULT_VOLUMETRIC_RATIO
  if (
    !Number.isFinite(ratio)
    || ratio <= 0
    || Object.values(rates).some(
      (rule) =>
        !Number.isFinite(rule.ratePerKg)
        || (rule.ratePerKg ?? -1) < 0
        || !Number.isFinite(rule.minCharge)
        || rule.minCharge < 0,
    )
  ) {
    ElMessage.warning('请填写大于 0 的抛重比，以及不小于 0 的物流单价和最低收费')
    return
  }

  saving.value = true
  try {
    const existsInList = priceTemplates.value.some((t) => t.id === priceDraft.value.id)
    const nextList = existsInList
      ? priceTemplates.value.map((t) => (t.id === priceDraft.value.id ? priceDraft.value : t))
      : [...priceTemplates.value, priceDraft.value]
    const data = await outboundPricingApi.saveBundle({
      priceTemplates: nextList,
      storageTemplate: storageDraft.value,
      regionDispatchRules: regionDispatchRules.value,
    })
    priceTemplates.value = data.priceTemplates || []
    storageDraft.value = data.storageTemplate || storageDraft.value
    regionDispatchRules.value = data.regionDispatchRules || regionDispatchRules.value
    syncDraftSelection(activeRegion.value, priceDraft.value.id)
    ElMessage.success('出库价格模板与仓租模板已保存')
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '保存失败'))
  } finally {
    saving.value = false
  }
}

// ── 费用试算抽屉 ──
const simVisible = ref(false)
const simLoading = ref(false)
const simForm = ref({
  destRegion: 'jhb',
  shippingMethod: '卡派',
  templateId: '',
  sku: 'DEMO-SKU-01',
  qty: 10,
  lengthCm: 30,
  widthCm: 20,
  heightCm: 15,
  weightKg: 1.5,
})
const simResult = ref<any>(null)

function openSimulator() {
  simForm.value.destRegion = activeRegion.value
  simForm.value.shippingMethod = activeRule.value?.shippingMethod || '卡派'
  simForm.value.templateId = priceDraft.value.id
  simResult.value = null
  simVisible.value = true
}

async function runSimulate() {
  simLoading.value = true
  try {
    simResult.value = await outboundPricingApi.simulate({
      destRegion: simForm.value.destRegion,
      shippingMethod: simForm.value.shippingMethod,
      templateId: simForm.value.templateId || undefined,
      items: [
        {
          sku: simForm.value.sku.trim() || 'SIM-SKU',
          qty: Number(simForm.value.qty) || 1,
          lengthCm: Number(simForm.value.lengthCm) || 10,
          widthCm: Number(simForm.value.widthCm) || 10,
          heightCm: Number(simForm.value.heightCm) || 10,
          weightKg: Number(simForm.value.weightKg) || 0.5,
        },
      ],
    })
  } catch (e: any) {
    ElMessage.error(userFacingError(e, undefined, '费用试算失败'))
  } finally {
    simLoading.value = false
  }
}

onMounted(() => {
  void load()
  void loadCartonSpecs()
})
</script>

<template>
  <section class="pricing-page" v-loading="loading">
    <header class="page-hero">
      <div>
        <p class="eyebrow">OUTBOUND PRICING & STORAGE</p>
        <h1>出库价格模板</h1>
        <p class="subtitle">
          统一维护按收货地区划分的出库预扣模板与仓租模板；OMS 下单试算与出库预扣实时读取此处配置。
        </p>
      </div>
      <div class="hero-actions">
        <el-button @click="router.push('/region-templates')">地区模板</el-button>
        <el-button @click="openSimulator">费用试算</el-button>
        <el-button v-if="canManage" @click="resetDraftDefaults">恢复默认</el-button>
        <el-button v-if="canManage" type="primary" :loading="saving" @click="saveAll">保存模板</el-button>
      </div>
    </header>

    <el-alert
      type="warning"
      :closable="false"
      show-icon
      class="rule-banner"
      title="预扣款计费规则（与原 OMS 严格一致）"
      description="客户提交出库单时，系统按目的地区读取客户绑定的对应地区价格模板；卡派/快递按计费重（实重与体积重取大，体积重 = 长×宽×高 cm³ ÷ 抛重比）× 单价并与最低收费取大；自提按自提费 + 操作费计费。历史出库单与历史账单保留当时快照，不随模板改动重算。"
    />

    <div class="region-tabs">
      <button
        v-for="r in dispatchRules"
        :key="r.code"
        type="button"
        class="region-pill"
        :class="{ 'is-active': activeRegion === r.code }"
        @click="selectRegion(r.code)"
      >
        <span>{{ r.label }}</span>
        <span class="pill-count">({{ templatesForRegion(r.code).length }} 套)</span>
      </button>
    </div>

    <el-card shadow="never" class="selector-card">
      <div class="selector-row">
        <div class="selector-field">
          <label>{{ regionLabel(activeRegion, regionDispatchRules) }} · 编辑模板</label>
          <el-select
            :model-value="selectedId"
            style="width: 260px"
            @change="selectTemplate"
          >
            <el-option
              v-for="tpl in regionTemplates"
              :key="tpl.id"
              :label="`${tpl.name}${tpl.status === 'draft' ? '（草稿）' : ''}`"
              :value="tpl.id"
            />
          </el-select>
        </div>
        <div v-if="canManage" class="selector-actions">
          <el-button size="small" :loading="saving" @click="createTemplate">
            新建{{ regionLabel(activeRegion, regionDispatchRules) }}模板
          </el-button>
          <el-button size="small" :loading="saving" @click="duplicateTemplate">复制当前模板</el-button>
          <el-button size="small" type="danger" plain :loading="saving" @click="deleteTemplate">删除</el-button>
        </div>
      </div>
      <p v-if="activeRule" class="region-hint">
        地区默认配送方式：<strong>{{ activeRule.shippingMethod }}</strong>
        <span v-if="activeRule.remark"> · {{ activeRule.remark }}</span>
      </p>
    </el-card>

    <div class="template-grid">
      <!-- 左侧：出库预扣价格模板 -->
      <el-card shadow="never" class="panel-card">
        <template #header>
          <div class="card-head">
            <div>
              <h2>{{ regionLabel(activeRegion, regionDispatchRules) }} · 出库预扣</h2>
              <p class="card-meta">模板 ID: <span class="mono">{{ priceDraft.id }}</span> · 更新 {{ priceDraft.updatedAt }}</p>
            </div>
            <el-tag :type="priceDraft.status === 'active' ? 'success' : 'info'" size="small">
              {{ priceDraft.status === 'active' ? '生效中' : '草稿' }}
            </el-tag>
          </div>
        </template>

        <el-form label-position="top" size="small" :disabled="!canManage">
          <div class="grid-2">
            <el-form-item label="模板名称" required>
              <el-input v-model="priceDraft.name" placeholder="如 JHB 标准价" />
            </el-form-item>
            <el-form-item label="状态">
              <el-select v-model="priceDraft.status" style="width: 100%">
                <el-option label="生效中" value="active" />
                <el-option label="草稿" value="draft" />
              </el-select>
            </el-form-item>
          </div>

          <div class="block-title">操作费</div>
          <div class="grid-3">
            <el-form-item label="每单基础 (¥)">
              <el-input-number v-model="priceDraft.handling.perOrderBase" :min="0" :precision="2" :step="0.5" controls-position="right" style="width: 100%" />
            </el-form-item>
            <el-form-item label="每件 (¥)">
              <el-input-number v-model="priceDraft.handling.perUnit" :min="0" :precision="2" :step="0.1" controls-position="right" style="width: 100%" />
            </el-form-item>
            <el-form-item label="每 SKU 行 (¥)">
              <el-input-number v-model="priceDraft.handling.perSkuLine" :min="0" :precision="2" :step="0.5" controls-position="right" style="width: 100%" />
            </el-form-item>
          </div>

          <div class="block-title">物流费</div>
          <p class="block-desc">
            实重与抛重取较大值计费：抛重(kg) = 长×宽×高(cm³) ÷ 抛重比；物流费 = max(计费重 × 单价, 最低收费)。抛重比默认 {{ DEFAULT_VOLUMETRIC_RATIO }}，卡派与快递共用。
          </p>
          <div class="grid-2">
            <div v-for="channel in (['卡派', '快递'] as const)" :key="channel" class="channel-box">
              <div class="channel-head">{{ channel }}</div>
              <el-form-item label="单价 (¥/kg)">
                <el-input-number
                  :model-value="activeShippingRates[channel]?.ratePerKg ?? 0"
                  :min="0"
                  :precision="2"
                  :step="0.5"
                  controls-position="right"
                  style="width: 100%"
                  @update:model-value="(v: number | undefined) => updateChannelField(channel, 'ratePerKg', Number(v ?? 0))"
                />
              </el-form-item>
              <el-form-item label="最低收费 (¥)">
                <el-input-number
                  :model-value="activeShippingRates[channel]?.minCharge ?? 0"
                  :min="0"
                  :precision="2"
                  :step="1"
                  controls-position="right"
                  style="width: 100%"
                  @update:model-value="(v: number | undefined) => updateChannelField(channel, 'minCharge', Number(v ?? 0))"
                />
              </el-form-item>
              <el-form-item v-if="channel === '卡派'" label="抛重比（卡派 / 快递共用）">
                <el-input-number
                  v-model="sharedVolumetricRatio"
                  :min="1"
                  :step="100"
                  controls-position="right"
                  style="width: 100%"
                />
              </el-form-item>
            </div>
          </div>

          <div class="block-title" style="margin-top: 14px">自提费</div>
          <p class="block-desc">客户选择自提时，按每单 + 每件计费（含最低收费）。</p>
          <div class="pickup-box grid-3">
            <el-form-item label="每单 (¥)">
              <el-input-number
                :model-value="activePickupRule.perOrder"
                :min="0"
                :precision="2"
                :step="0.5"
                controls-position="right"
                style="width: 100%"
                @update:model-value="(v: number | undefined) => updatePickupField('perOrder', Number(v ?? 0))"
              />
            </el-form-item>
            <el-form-item label="每件 (¥)">
              <el-input-number
                :model-value="activePickupRule.perUnit"
                :min="0"
                :precision="2"
                :step="0.1"
                controls-position="right"
                style="width: 100%"
                @update:model-value="(v: number | undefined) => updatePickupField('perUnit', Number(v ?? 0))"
              />
            </el-form-item>
            <el-form-item label="最低收费 (¥)">
              <el-input-number
                :model-value="activePickupRule.minCharge"
                :min="0"
                :precision="2"
                :step="1"
                controls-position="right"
                style="width: 100%"
                @update:model-value="(v: number | undefined) => updatePickupField('minCharge', Number(v ?? 0))"
              />
            </el-form-item>
          </div>

          <div class="block-title" style="margin-top: 14px">包材收费</div>
          <p class="block-desc">纸箱单价以本页纸箱规格及客户专属价为准，禁止把示例价格当作正式收费标准。未配置自定义规则时，自定义尺寸纸箱不能生成正式金额。</p>
          <div class="grid-2">
            <el-form-item label="原箱发货免收纸箱费">
              <el-switch :model-value="packagingDraft().originalCartonFree !== false" @update:model-value="(v: string | number | boolean) => { packagingDraft().originalCartonFree = Boolean(v) }" />
            </el-form-item>
            <el-form-item label="客户自备纸箱免收">
              <el-switch :model-value="packagingDraft().customerCartonFree !== false" @update:model-value="(v: string | number | boolean) => { packagingDraft().customerCartonFree = Boolean(v) }" />
            </el-form-item>
            <el-form-item label="自定义纸箱规则">
              <el-select :model-value="packagingDraft().customMode || 'none'" style="width: 100%" @update:model-value="(v: 'none' | 'fixed' | 'volume') => { packagingDraft().customMode = v }">
                <el-option label="未配置" value="none" />
                <el-option label="每箱固定收费" value="fixed" />
                <el-option label="按体积收费" value="volume" />
              </el-select>
            </el-form-item>
            <el-form-item v-if="packagingDraft().customMode === 'fixed'" label="自定义每箱 (¥)">
              <el-input-number :model-value="packagingDraft().customFixedAmount || 0" :min="0" :precision="2" style="width: 100%" @update:model-value="(v: number | undefined) => { packagingDraft().customFixedAmount = Number(v || 0) }" />
            </el-form-item>
            <el-form-item v-if="packagingDraft().customMode === 'volume'" label="自定义体积单价 (¥/m³)">
              <el-input-number :model-value="packagingDraft().customRatePerCbm || 0" :min="0" :precision="2" style="width: 100%" @update:model-value="(v: number | undefined) => { packagingDraft().customRatePerCbm = Number(v || 0) }" />
            </el-form-item>
          </div>
        </el-form>
      </el-card>

      <el-card shadow="never" class="panel-card">
        <template #header>
          <div class="card-head">
            <div>
              <h2>纸箱规格</h2>
              <p>维护纸箱编号、条码、尺寸与收费单价。示例尺寸仅供参考，正式价格以后台配置为准。</p>
            </div>
          </div>
        </template>
        <el-form label-position="top" size="small" :disabled="!canManage">
          <div class="grid-3">
            <el-form-item label="纸箱编号"><el-input v-model="cartonDraft.specCode" placeholder="如 L01" /></el-form-item>
            <el-form-item label="纸箱名称"><el-input v-model="cartonDraft.name" placeholder="大号纸箱" /></el-form-item>
            <el-form-item label="规格条码"><el-input v-model="cartonDraft.barcode" placeholder="可与编号相同" /></el-form-item>
            <el-form-item label="长 cm"><el-input-number v-model="cartonDraft.lengthCm" :min="0.1" :precision="1" style="width: 100%" /></el-form-item>
            <el-form-item label="宽 cm"><el-input-number v-model="cartonDraft.widthCm" :min="0.1" :precision="1" style="width: 100%" /></el-form-item>
            <el-form-item label="高 cm"><el-input-number v-model="cartonDraft.heightCm" :min="0.1" :precision="1" style="width: 100%" /></el-form-item>
            <el-form-item label="收费单价 (¥)"><el-input-number v-model="cartonDraft.unitPrice" :min="0" :precision="2" style="width: 100%" /></el-form-item>
            <el-form-item label="仓库"><el-input v-model="cartonDraft.warehouseCode" placeholder="空表示全部仓库" /></el-form-item>
            <el-form-item label="排序"><el-input-number v-model="cartonDraft.sortOrder" :min="0" style="width: 100%" /></el-form-item>
          </div>
          <el-button type="primary" :disabled="!canManage" @click="saveCartonSpec">保存纸箱规格</el-button>
        </el-form>
        <el-table :data="cartonSpecs" size="small" style="margin-top: 12px">
          <el-table-column prop="specCode" label="编号" width="90" />
          <el-table-column prop="name" label="名称" />
          <el-table-column prop="barcode" label="条码" />
          <el-table-column label="尺寸" min-width="140">
            <template #default="{ row }">{{ row.lengthCm }}×{{ row.widthCm }}×{{ row.heightCm }} cm</template>
          </el-table-column>
          <el-table-column prop="unitPrice" label="单价" width="90" />
          <el-table-column prop="warehouseCode" label="仓库" width="90" />
        </el-table>
      </el-card>

      <!-- 右侧：仓租模板 -->
      <el-card shadow="never" class="panel-card">
        <template #header>
          <div class="card-head">
            <div>
              <h2>仓租模板</h2>
              <p class="card-meta">仓库 {{ storageDraft.warehouseId }} · 更新 {{ storageDraft.updatedAt }}</p>
            </div>
            <el-tag :type="storageDraft.status === 'active' ? 'success' : 'info'" size="small">
              {{ storageDraft.status === 'active' ? '生效中' : '草稿' }}
            </el-tag>
          </div>
        </template>

        <el-form label-position="top" size="small" :disabled="!canManage">
          <div class="grid-2">
            <el-form-item label="模板名称" required>
              <el-input v-model="storageDraft.name" placeholder="jhb1 标准仓租" />
            </el-form-item>
            <el-form-item label="状态">
              <el-select v-model="storageDraft.status" style="width: 100%">
                <el-option label="生效中" value="active" />
                <el-option label="草稿" value="draft" />
              </el-select>
            </el-form-item>
          </div>

          <el-form-item label="计费维度">
            <el-select v-model="storageDraft.billingUnit" style="width: 100%">
              <el-option label="按体积 (m³/天)" value="volume" />
              <el-option label="按件数 (件/天)" value="piece" />
            </el-select>
          </el-form-item>

          <div class="grid-2">
            <el-form-item v-if="storageDraft.billingUnit === 'volume'" label="仓租单价 (¥/m³/天)">
              <el-input-number v-model="storageDraft.pricePerCbmPerDay" :min="0" :precision="2" :step="0.1" controls-position="right" style="width: 100%" />
            </el-form-item>
            <el-form-item v-else label="仓租单价 (¥/件/天)">
              <el-input-number v-model="storageDraft.pricePerPiecePerDay" :min="0" :precision="4" :step="0.01" controls-position="right" style="width: 100%" />
            </el-form-item>
            <el-form-item label="每日最低收费 (¥)">
              <el-input-number v-model="storageDraft.minChargePerDay" :min="0" :precision="2" :step="1" controls-position="right" style="width: 100%" />
            </el-form-item>
          </div>

          <el-form-item label="免租期 (天)">
            <el-input-number v-model="storageDraft.freeStorageDays" :min="0" :step="1" controls-position="right" style="width: 100%" />
          </el-form-item>
        </el-form>

        <div class="binding-tip">
          <div class="binding-tip-title">客户绑定说明</div>
          <ul>
            <li>在「财务 → 客户列表」行操作「价格模板」中，为每个客户分别选择 JHB / CPT / DBN 的出库价格模板。</li>
            <li>发往 CPT 的出库单使用 CPT 模板，与 JHB、DBN 互不影响。</li>
            <li>未单独绑定的地区将自动使用该地区首个生效中的默认模板。</li>
          </ul>
          <el-button link type="primary" size="small" @click="router.push('/customers')">前往客户列表配置客户绑定 →</el-button>
        </div>
      </el-card>
    </div>

    <!-- 费用试算抽屉 -->
    <el-drawer v-model="simVisible" title="出库预扣费用试算" size="460px">
      <el-form label-position="top" size="small">
        <div class="grid-2">
          <el-form-item label="目的地区">
            <el-select v-model="simForm.destRegion" style="width: 100%">
              <el-option v-for="r in dispatchRules" :key="r.code" :label="r.label" :value="r.code" />
            </el-select>
          </el-form-item>
          <el-form-item label="配送方式">
            <el-select v-model="simForm.shippingMethod" style="width: 100%">
              <el-option label="卡派" value="卡派" />
              <el-option label="快递" value="快递" />
              <el-option label="自提" value="自提" />
            </el-select>
          </el-form-item>
        </div>
        <el-form-item label="指定模板（留空则按地区默认模板）">
          <el-select v-model="simForm.templateId" clearable style="width: 100%" placeholder="自动按地区默认生效模板">
            <el-option v-for="t in priceTemplates" :key="t.id" :label="`${t.name} (${t.regionCode.toUpperCase()})`" :value="t.id" />
          </el-select>
        </el-form-item>
        <div class="grid-2">
          <el-form-item label="测试 SKU">
            <el-input v-model="simForm.sku" />
          </el-form-item>
          <el-form-item label="件数">
            <el-input-number v-model="simForm.qty" :min="1" controls-position="right" style="width: 100%" />
          </el-form-item>
        </div>
        <div class="grid-2">
          <el-form-item label="长 (cm)">
            <el-input-number v-model="simForm.lengthCm" :min="0.1" :precision="1" controls-position="right" style="width: 100%" />
          </el-form-item>
          <el-form-item label="宽 (cm)">
            <el-input-number v-model="simForm.widthCm" :min="0.1" :precision="1" controls-position="right" style="width: 100%" />
          </el-form-item>
          <el-form-item label="高 (cm)">
            <el-input-number v-model="simForm.heightCm" :min="0.1" :precision="1" controls-position="right" style="width: 100%" />
          </el-form-item>
          <el-form-item label="单件重量 (kg)">
            <el-input-number v-model="simForm.weightKg" :min="0.01" :precision="2" controls-position="right" style="width: 100%" />
          </el-form-item>
        </div>
        <el-button type="primary" :loading="simLoading" style="width: 100%" @click="runSimulate">开始试算</el-button>
      </el-form>

      <div v-if="simResult" class="sim-result">
        <div class="sim-total">
          <span>预扣总计</span>
          <strong>¥ {{ Number(simResult.preDeductTotal || 0).toFixed(2) }}</strong>
        </div>
        <p class="sim-meta">
          命中模板：{{ simResult.priceTemplateName }}（{{ simResult.priceTemplateId }}）<br />
          总体积：{{ Number(simResult.totalVolumeM3 || 0).toFixed(4) }} m³ · 总实重：{{ Number(simResult.totalWeightKg || 0).toFixed(2) }} kg
        </p>
        <div v-for="line in simResult.lines" :key="line.label" class="sim-line">
          <div class="sim-line-top">
            <span>{{ line.label }}</span>
            <strong>¥ {{ Number(line.amount || 0).toFixed(2) }}</strong>
          </div>
          <div class="sim-line-detail">{{ line.detail }}</div>
        </div>
      </div>
    </el-drawer>
  </section>
</template>

<style scoped>
.pricing-page {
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
  background: linear-gradient(120deg, rgba(49, 87, 213, 0.06), transparent 55%), #fff;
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
  flex-wrap: wrap;
}
.rule-banner {
  border-radius: 10px;
}
.region-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.region-pill {
  padding: 8px 16px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fff;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}
.region-pill:hover {
  border-color: var(--primary);
  color: var(--primary);
}
.region-pill.is-active {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.pill-count {
  margin-left: 6px;
  font-weight: 400;
  opacity: 0.85;
}
.selector-card,
.panel-card {
  border-radius: 14px;
  border: 1px solid var(--border);
}
.selector-row {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.selector-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.selector-field label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}
.selector-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.region-hint {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--text-muted);
}
.template-grid {
  display: grid;
  grid-template-columns: 1.2fr 0.8fr;
  gap: 16px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.card-head h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}
.card-meta {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-muted);
}
.mono {
  font-family: var(--font-mono, Consolas, monospace);
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.block-title {
  margin: 6px 0 8px;
  font-size: 13px;
  font-weight: 700;
  color: var(--text);
}
.block-desc {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.5;
}
.channel-box {
  padding: 12px;
  border-radius: 10px;
  background: var(--panel-soft, #f8fafc);
  border: 1px solid var(--border);
}
.channel-head {
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 700;
  color: var(--primary);
}
.pickup-box {
  padding: 12px;
  border-radius: 10px;
  background: rgba(16, 185, 129, 0.06);
  border: 1px solid rgba(16, 185, 129, 0.2);
}
.binding-tip {
  margin-top: 16px;
  padding: 14px;
  border-radius: 10px;
  background: rgba(49, 87, 213, 0.05);
  border: 1px solid rgba(49, 87, 213, 0.16);
  font-size: 12px;
  color: var(--text-secondary);
}
.binding-tip-title {
  font-weight: 700;
  color: var(--primary);
  margin-bottom: 8px;
}
.binding-tip ul {
  margin: 0 0 8px;
  padding-left: 16px;
  line-height: 1.7;
}
.sim-result {
  margin-top: 18px;
  padding: 14px;
  border-radius: 10px;
  background: #f8fafc;
  border: 1px solid var(--border);
}
.sim-total {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 14px;
}
.sim-total strong {
  font-size: 20px;
  color: var(--primary);
}
.sim-meta {
  margin: 8px 0 12px;
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.6;
}
.sim-line {
  padding: 8px 0;
  border-top: 1px dashed var(--border);
}
.sim-line-top {
  display: flex;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
}
.sim-line-detail {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.5;
}
@media (max-width: 960px) {
  .template-grid {
    grid-template-columns: 1fr;
  }
}
</style>
