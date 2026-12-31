import { useEffect, useState } from 'react'
import { pageNotice } from '../../utils/pageConfirm'
import type { SkuLabelItem } from '../../data/skuLabelPrint'
import { SkuLabelPrintDialog } from './SkuLabelPrintDialog'

let openDialog: ((items: SkuLabelItem[]) => void) | null = null

export function openSkuLabelPrint(items: SkuLabelItem[]) {
  if (!items.length) {
    pageNotice('请先选择要下载标签的 SKU')
    return
  }
  openDialog?.(items)
}

export function SkuLabelPrintHost() {
  const [items, setItems] = useState<SkuLabelItem[] | null>(null)
  useEffect(() => {
    openDialog = setItems
    return () => { openDialog = null }
  }, [])
  if (!items) return null
  return (
    <SkuLabelPrintDialog
      items={items}
      onClose={() => setItems(null)}
      onDone={message => {
        setItems(null)
        pageNotice(message)
      }}
    />
  )
}
