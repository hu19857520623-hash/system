export interface OmsOutboundRelabelItemInput {
  sku: string
  qty: number
  needsRelabel?: boolean
}

export interface OmsOutboundRelabelAttachmentInput {
  fileType?: string
  labelRole?: string
  sku?: string
}

/**
 * Validates OMS outbound relabeling rules on the server:
 * 1. If the customer did not upload any SKU label file, items default to `needsRelabel = false`
 *    unless explicitly checked as `true` (which is then blocked because the label file is missing).
 * 2. If any item has `needsRelabel === true`, cropped unit labels (`fileType='skuLabel'`, `labelRole='unitCrop'`)
 *    must exist and strictly match the requested quantity (no missing/short/extra labels).
 */
export function enforceOutboundRelabelLabels<
  TItem extends OmsOutboundRelabelItemInput,
  TAtt extends OmsOutboundRelabelAttachmentInput,
>(
  items: TItem[],
  attachments: TAtt[],
): { items: Array<TItem & { needsRelabel: boolean }>; error: string | null } {
  const hasSkuLabelFile = attachments.some(
    att => att.fileType === 'skuLabel' && att.labelRole !== 'unitCrop',
  )
  const cropCountBySku = new Map<string, number>()
  for (const att of attachments) {
    if (att.fileType === 'skuLabel' && att.labelRole === 'unitCrop' && att.sku) {
      const sku = att.sku.trim()
      cropCountBySku.set(sku, (cropCountBySku.get(sku) || 0) + 1)
    }
  }

  const normalizedItems = items.map(item => ({
    ...item,
    needsRelabel:
      item.needsRelabel !== undefined
        ? Boolean(item.needsRelabel)
        : hasSkuLabelFile && (cropCountBySku.get(item.sku.trim()) || 0) > 0,
  }))

  const relabelQtyBySku = new Map<string, number>()
  for (const item of normalizedItems) {
    if (!item.needsRelabel) continue
    const sku = item.sku.trim()
    if (!sku) continue
    relabelQtyBySku.set(sku, (relabelQtyBySku.get(sku) || 0) + Math.max(0, Math.floor(Number(item.qty) || 0)))
  }

  if (relabelQtyBySku.size === 0) {
    return { items: normalizedItems, error: null }
  }

  if (!hasSkuLabelFile) {
    return {
      items: normalizedItems,
      error: '存在勾选换标的 SKU，但尚未上传 SKU 标签文件，请上传完整标签或取消换标后再提交',
    }
  }

  const problems: string[] = []
  for (const [sku, qty] of relabelQtyBySku) {
    const matched = cropCountBySku.get(sku) || 0
    if (matched < qty) {
      problems.push(`${sku} 需换标 ${qty} 件，仅上传 ${matched} 张标签（少传 ${qty - matched} 张）`)
    } else if (matched > qty) {
      problems.push(`${sku} 需换标 ${qty} 件，上传了 ${matched} 张标签（多出 ${matched - qty} 张）`)
    }
  }

  if (problems.length > 0) {
    return {
      items: normalizedItems,
      error: `SKU 换标标签数量不完整，已拦截提交：${problems.join('；')}`,
    }
  }

  return { items: normalizedItems, error: null }
}
