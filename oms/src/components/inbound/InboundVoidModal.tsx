import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle } from 'lucide-react'
import { Button, MonoCode } from '../ui'
import type { InboundOrder } from '../../data/mockData'
import { voidInboundOrder } from '../../data/inboundStore'

interface InboundVoidModalProps {
  order: InboundOrder | null
  onClose: () => void
  onVoided: (updated: InboundOrder, warning?: string) => void
}

export default function InboundVoidModal({ order, onClose, onVoided }: InboundVoidModalProps) {
  const [confirmed, setConfirmed] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submittingRef = useRef(false)

  useEffect(() => {
    setConfirmed(false)
    setSubmitting(false)
    setError(null)
    submittingRef.current = false
  }, [order?.id, order?.inboundNo])

  if (!order) return null

  const handleConfirm = async () => {
    if (!confirmed || submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const result = await voidInboundOrder(order, { confirmNotShipped: true })
      if (!result.ok) {
        setError(result.error)
        return
      }
      onVoided(result.order, result.warning)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '暂时无法核实仓库作业状态，请稍后重试。')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
      onKeyDown={e => {
        if (e.key === 'Escape' && !submitting) {
          e.preventDefault()
          onClose()
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="inbound-void-modal-title"
        className="w-full max-w-md rounded-xl border border-border-light bg-white p-5 shadow-2xl"
      >
        <h2 id="inbound-void-modal-title" className="text-center text-base font-semibold text-text-primary">
          确认作废入库单
        </h2>

        <div className="mt-4 space-y-1.5 rounded-lg bg-surface-muted/70 px-3.5 py-3 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="text-text-muted">入库单号</span>
            <MonoCode>{order.inboundNo}</MonoCode>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-text-muted">预报箱数</span>
            <span className="font-semibold text-text-primary">{order.boxCount} 箱</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-text-muted">预报数量</span>
            <span className="font-semibold text-text-primary">{order.totalQty} 件</span>
          </div>
        </div>

        <div className="mt-4 rounded-lg border border-red-200 bg-red-50/90 p-3.5 text-xs text-red-800">
          <p className="flex items-center gap-1.5 font-semibold text-red-700">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            作废后将产生以下影响
          </p>
          <ul className="mt-2 space-y-1 pl-1 text-red-700">
            <li>· 原入库单不可恢复</li>
            <li>· 原外箱标全部失效</li>
            <li>· 仓库无法使用原箱标正常收货</li>
            <li>· 重新发货需要新建入库单</li>
          </ul>
        </div>

        <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-lg border border-border-light px-3 py-2.5 text-xs text-text-primary hover:bg-surface-muted/50">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={submitting}
            onChange={e => {
              setConfirmed(e.target.checked)
              if (error) setError(null)
            }}
            className="mt-0.5 rounded border-border text-red-600 focus:ring-red-500"
          />
          <span className="leading-relaxed">我确认该批货物尚未发出，并已知晓上述作废影响。</span>
        </label>

        {error && (
          <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {error}
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="danger"
            size="sm"
            disabled={!confirmed || submitting}
            onClick={() => void handleConfirm()}
          >
            {submitting ? '作废中…' : '确认作废'}
          </Button>
        </div>
      </section>
    </div>,
    document.body,
  )
}
