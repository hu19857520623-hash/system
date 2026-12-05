import { inventoryOwnerKey } from '../inventory/inventory-source.util'

const CLOSED_RETURN_STATUSES = new Set(['draft', 'submission_pending', 'cancelled', 'completed'])

export type OpenReturnQtyOrder = {
  status: string
  omsCustomerCode?: string | null
  returnWarehouse?: string | null
  items: Array<{ sku: string; quantity: number }>
}

/** 未完成退件的 SKU 件数。键与库存行一致：客户、SKU、仓库。 */
export function openReturnQtyByOwner(orders: OpenReturnQtyOrder[]) {
  const totals = new Map<string, number>()
  for (const order of orders) {
    if (CLOSED_RETURN_STATUSES.has(order.status)) continue
    const customerCode = String(order.omsCustomerCode || '').trim()
    if (!customerCode) continue
    const bySku = new Map<string, number>()
    for (const item of order.items) {
      const sku = String(item.sku || '').trim()
      const qty = Number(item.quantity)
      if (!sku || !Number.isSafeInteger(qty) || qty <= 0) continue
      bySku.set(sku, (bySku.get(sku) || 0) + qty)
    }
    for (const [sku, qty] of bySku) {
      const key = inventoryOwnerKey(customerCode, sku, order.returnWarehouse || 'JHB3')
      totals.set(key, (totals.get(key) || 0) + qty)
    }
  }
  return totals
}
