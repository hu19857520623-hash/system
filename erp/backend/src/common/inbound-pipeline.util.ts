export const INBOUND_TRANSIT_STATUSES = ['pending_receipt', 'pending_push', 'push_failed', 'pushed', 'arrived', 'receiving', 'exception']
export const INBOUND_PIPELINE_STATUSES = [...INBOUND_TRANSIT_STATUSES, 'pending_putaway', 'partial_putaway']

/** 两端库存使用同一组已提交入库单及同一数量口径；草稿、作废和完成单不计入途存。 */
type InboundPipelineOrder = {
  warehouseCode: string; status: string
  items: Array<{ sku: string; expectedQty: number; actualQty?: number | null; putawayQty?: number | null }>
}

export function buildInboundPipelineQtyMap<T extends InboundPipelineOrder>(
  orders: T[],
  keyOf: (order: T, sku: string) => string = (order, sku) => `${sku}::${order.warehouseCode}`,
) {
  const result = new Map<string, { inTransit: number; pendingPutaway: number }>()
  for (const order of orders) {
    if (!INBOUND_PIPELINE_STATUSES.includes(order.status)) continue
    for (const item of order.items) {
      const key = keyOf(order, item.sku)
      const value = result.get(key) || { inTransit: 0, pendingPutaway: 0 }
      if (order.status === 'partial_putaway') {
        const unreceived = Math.max(0, item.expectedQty - (item.actualQty ?? 0))
        value.inTransit += unreceived
        value.pendingPutaway += Math.max(0, (item.actualQty ?? 0) - (item.putawayQty ?? 0))
      } else if (INBOUND_TRANSIT_STATUSES.includes(order.status)) {
        const remaining = Math.max(0, item.expectedQty - (item.actualQty ?? 0))
        value.inTransit += remaining > 0 ? remaining : item.expectedQty
      } else {
        value.pendingPutaway += Math.max(0, (item.actualQty ?? item.expectedQty) - (item.putawayQty ?? 0))
      }
      result.set(key, value)
    }
  }
  return result
}
