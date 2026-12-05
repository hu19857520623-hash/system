import { Badge } from '../ui'
import { statusLabels, type InboundOrder, type InboundStatus } from '../../data/mockData'

const FLOW_STEPS = ['草稿', '在途', '收货上架'] as const

export function isReceivingOrShelvedStatus(status: InboundStatus) {
  return status === 'receiving' || status === 'partial' || status === 'completed' || status === 'shelved'
}

export function inboundFlowStageIndex(status: InboundStatus): number | null {
  if (status === 'draft') return 0
  if (status === 'on_the_way') return 1
  if (isReceivingOrShelvedStatus(status)) return 2
  return null
}

export function InboundReceiptStatus({
  order,
  showFlow = false,
}: {
  order: Pick<InboundOrder, 'status' | 'totalQty' | 'receivedQty'>
  showFlow?: boolean
}) {
  const shortage = order.status === 'shelved' ? Math.max(0, order.totalQty - order.receivedQty) : 0
  const label = order.status === 'shelved' && order.receivedQty === 0 && order.totalQty > 0 ? '零收货结束' : statusLabels[order.status]
  const stageIndex = showFlow ? inboundFlowStageIndex(order.status) : null

  return (
    <div className="inline-flex flex-col gap-1">
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <Badge status={order.status} label={label} />
        {shortage > 0 && <span className="text-xs font-medium text-amber-700">短收 {shortage} 件</span>}
      </span>
      {stageIndex !== null && (
        <div className="inline-flex items-center gap-1 whitespace-nowrap text-[10px]" aria-label={`入库流程：${FLOW_STEPS[stageIndex]}`}>
          {FLOW_STEPS.map((step, index) => {
            const done = index < stageIndex || (index === 2 && order.status === 'shelved')
            const active = index === stageIndex && !done
            const tone = done
              ? 'text-emerald-700 font-medium'
              : active
                ? 'text-primary-600 font-semibold'
                : 'text-text-muted'
            return (
              <span key={step} className="inline-flex items-center gap-1">
                {index > 0 && <span className="text-border">→</span>}
                <span className={tone}>{step}</span>
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}
