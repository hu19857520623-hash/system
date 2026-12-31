import { ElMessage } from 'element-plus'
import { ref } from 'vue'
import type { SkuLabelItem } from './skuLabelPrint'

export const skuLabelPrintItems = ref<SkuLabelItem[] | null>(null)

export function openSkuLabelPrint(items: SkuLabelItem[]) {
  if (!items.length) {
    ElMessage.warning('请先选择要下载标签的 SKU')
    return
  }
  skuLabelPrintItems.value = items
}

export function closeSkuLabelPrint() {
  skuLabelPrintItems.value = null
}
