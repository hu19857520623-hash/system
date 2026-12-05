const closedReturnStatuses = new Set(['draft', 'submission_pending', 'cancelled', 'completed'])

function sameWarehouse(returnWarehouse: string | undefined, inventoryWarehouse: string) {
  const left = String(returnWarehouse || 'jhb').toLowerCase()
  const right = String(inventoryWarehouse || 'jhb').toLowerCase()
  if (left.includes('jhb') && right.includes('jhb')) return true
  if (left.includes('cpt') && right.includes('cpt')) return true
  if (left.includes('dbn') && right.includes('dbn')) return true
  return left === right
}

/** 同一客户、同一仓库、尚未完结的退件件数。 */
export function returnQtyForSku(
  orders: Array<{ customerId?: string; status: string; returnWarehouse?: string; lineItems: Array<{ sku: string; qty: number }> }>,
  item: { customerId?: string; sku: string; warehouse: string },
) {
  return orders.reduce((sum, order) => {
    if (closedReturnStatuses.has(order.status)) return sum
    if ((order.customerId || '') !== (item.customerId || '')) return sum
    if (!sameWarehouse(order.returnWarehouse, item.warehouse)) return sum
    return sum + order.lineItems.reduce((lineSum, line) => line.sku === item.sku && Number.isFinite(line.qty) ? lineSum + line.qty : lineSum, 0)
  }, 0)
}
