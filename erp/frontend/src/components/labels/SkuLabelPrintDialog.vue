<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { useAppStore } from '@/stores/app'
import {
  SKU_LABEL_ENCODINGS,
  SKU_LABEL_INFOS,
  SKU_LABEL_SIZES,
  encodeSkuLabel,
  loadSkuLabelDefaults,
  saveSkuLabelDefaults,
  validateSkuLabelPrint,
  type SkuLabelEncoding,
  type SkuLabelInfoKey,
  type SkuLabelItem,
  type SkuLabelPrintOptions,
} from '@/features/labels/skuLabelPrint'
import { closeSkuLabelPrint, skuLabelPrintItems } from '@/features/labels/skuLabelPrintHost'
import { downloadConfiguredSkuLabelPdf, printConfiguredSkuLabels, renderSkuLabelPreview } from '@/features/labels/skuLabelRender'

const app = useAppStore()
const rows = ref<SkuLabelItem[]>([])
const options = ref<SkuLabelPrintOptions>(loadSkuLabelDefaults(''))
const boxes = ref<number[]>([])
const batchQty = ref('')
const error = ref('')
const busy = ref(false)

const visible = computed(() => Boolean(skuLabelPrintItems.value))
const boxOptions = computed(() => [...new Set(rows.value.map(item => item.boxNo).filter((box): box is number => Number(box) > 0))].sort((a, b) => a - b))
const visibleRows = computed(() => boxes.value.length ? rows.value.filter(row => row.boxNo && boxes.value.includes(row.boxNo)) : rows.value)
const previewItem = computed(() => visibleRows.value[0])
const preview = computed(() => previewItem.value ? renderSkuLabelPreview(previewItem.value, options.value) : '')
const previewCode = computed(() => previewItem.value ? encodeSkuLabel(previewItem.value, options.value.encodings) : '')

watch(skuLabelPrintItems, (items) => {
  if (!items) return
  rows.value = items.map(item => ({ ...item, qty: 1, template: item.template || '默认' }))
  options.value = loadSkuLabelDefaults(String(app.authenticatedUser?.id || ''))
  boxes.value = []
  batchQty.value = ''
  error.value = ''
}, { immediate: true })

function applyBatchQty() {
  if (!batchQty.value.trim()) return
  const qty = Number(batchQty.value)
  if (!Number.isInteger(qty) || qty <= 0) {
    error.value = '批量数量必须为正整数'
    return
  }
  rows.value = rows.value.map(row => ({ ...row, qty }))
  error.value = ''
}

function toggleEncoding(id: SkuLabelEncoding) {
  options.value.encodings = options.value.encodings.includes(id)
    ? options.value.encodings.filter(item => item !== id)
    : [...options.value.encodings, id]
}
function toggleInfo(id: SkuLabelInfoKey) {
  options.value.infos = options.value.infos.includes(id)
    ? options.value.infos.filter(item => item !== id)
    : [...options.value.infos, id]
}

async function confirm() {
  const message = validateSkuLabelPrint(visibleRows.value, options.value)
  if (message) {
    error.value = message
    return
  }
  busy.value = true
  error.value = ''
  try {
    if (options.value.action === 'print' || options.value.action === 'printQr') await printConfiguredSkuLabels(visibleRows.value, options.value)
    else await downloadConfiguredSkuLabelPdf(visibleRows.value, options.value)
    ElMessage.success(options.value.action === 'print' || options.value.action === 'printQr' ? '已打开标签打印预览' : 'SKU 标签 PDF 已下载')
    closeSkuLabelPrint()
  } catch (err: any) {
    error.value = err?.message || '标签生成失败，请重试'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <el-dialog
    :model-value="visible"
    title="打印产品条码"
    width="960px"
    top="4vh"
    destroy-on-close
    :close-on-click-modal="false"
    @close="closeSkuLabelPrint"
  >
    <div class="sku-label-dialog">
      <label v-if="boxOptions.length" class="box-row">
        <span>箱号:</span>
        <el-select v-model="boxes" multiple placeholder="Select Some Options" style="flex:1">
          <el-option v-for="box in boxOptions" :key="box" :label="String(box)" :value="box" />
        </el-select>
      </label>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>sku</th>
              <th>产品名称</th>
              <th>产品品类</th>
              <th>
                数量
                <input v-model="batchQty" class="qty-input" @blur="applyBatchQty" @keydown.enter="applyBatchQty" />
              </th>
              <th>SKU 模板</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in visibleRows" :key="row.id">
              <td class="mono">{{ row.sku }}</td>
              <td>{{ row.name || '—' }}</td>
              <td>{{ row.category || '—' }}</td>
              <td><input v-model.number="row.qty" type="number" min="1" class="qty-input" /></td>
              <td>
                <select v-model="row.template">
                  <option>默认</option>
                </select>
              </td>
            </tr>
          </tbody>
        </table>
        <div class="table-space" />
      </div>

      <div class="option-row">
        <label>字体大小: <input v-model.number="options.fontSize" type="number" class="qty-input" /></label>
        <span class="hint">打印编码字体大小(12 ~ 50)</span>
      </div>
      <div class="option-row">
        <span>操作类型:</span>
        <label><input v-model="options.action" type="radio" value="print" /> 打印</label>
        <label><input v-model="options.action" type="radio" value="exportPdf" /> 导出 PDF</label>
        <label><input v-model="options.action" type="radio" value="printQr" /> 二维码打印</label>
        <label><input v-model="options.action" type="radio" value="exportQr" /> 导出二维码</label>
        <el-button class="default-btn" size="small" @click="saveSkuLabelDefaults(String(app.authenticatedUser?.id || ''), options)">将当前打印选项设为默认</el-button>
      </div>
      <div class="option-row">
        <span>打印尺寸:</span>
        <label v-for="size in SKU_LABEL_SIZES" :key="size"><input v-model="options.size" type="radio" :value="size" /> {{ size }}</label>
      </div>
      <div class="option-row">
        <span>打印编码:</span>
        <label v-for="item in SKU_LABEL_ENCODINGS" :key="item.id">
          <input type="checkbox" :checked="options.encodings.includes(item.id)" @change="toggleEncoding(item.id)" /> {{ item.label }}
        </label>
      </div>
      <div class="option-row">
        <span>产品信息链接:</span>
        <label v-for="item in SKU_LABEL_INFOS" :key="item.id">
          <input type="checkbox" :checked="options.infos.includes(item.id)" @change="toggleInfo(item.id)" /> {{ item.label }}
        </label>
      </div>
      <p class="remark">备注：SKU名称和打印条码数量,适合批量打印多个SKU条码使用</p>
      <div class="preview-row">
        <div class="preview">
          <img v-if="preview" :src="preview" :alt="previewCode" />
          <span v-else>暂无预览</span>
        </div>
        <table class="spec">
          <thead><tr><th>产品编码 尺寸</th><th>产品编码 字符位数</th></tr></thead>
          <tbody>
            <tr><td>50*30</td><td>13 位</td></tr>
            <tr><td>70*30</td><td>15 位</td></tr>
            <tr><td>100*30</td><td>20 位</td></tr>
          </tbody>
        </table>
      </div>
      <p v-if="error" class="error">{{ error }}</p>
    </div>
    <template #footer>
      <el-button type="primary" :loading="busy" @click="confirm">确定(OK)</el-button>
      <el-button :disabled="busy" @click="closeSkuLabelPrint">取消</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.sku-label-dialog { max-height: 72vh; overflow: auto; font-size: 13px; }
.box-row, .option-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 10px; }
.table-wrap { max-height: 240px; overflow: auto; border: 1px solid #e5e7eb; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 8px; text-align: left; border-bottom: 1px solid #f1f5f9; }
thead { position: sticky; top: 0; background: #f8fafc; }
.table-space { height: 72px; }
.qty-input { width: 64px; border: 1px solid #cbd5e1; border-radius: 4px; padding: 2px 6px; }
.hint { color: #64748b; font-size: 12px; }
.default-btn { margin-left: auto; }
.remark { color: #dc2626; font-size: 12px; }
.preview-row { display: grid; grid-template-columns: 1fr 220px; gap: 16px; margin-top: 12px; }
.preview { min-height: 110px; display: flex; align-items: center; justify-content: center; border: 1px solid #e5e7eb; }
.preview img { max-height: 110px; }
.spec { border: 1px solid #cbd5e1; text-align: center; }
.spec th, .spec td { border: 1px solid #cbd5e1; text-align: center; }
.error { color: #dc2626; }
.mono { font-family: ui-monospace, monospace; }
</style>
