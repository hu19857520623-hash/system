import { useAsyncViewScope } from '../../utils/useAsyncViewScope'
import { useInboundConfirmation } from './useInboundConfirmation'
import { userFacingError } from '../../utils/userFacingError'
import { displaySku, displaySkuText } from '../../data/skuDisplay'
import { sortInboundBoxLines } from '../../data/inboundBoxLines'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { X, Download } from 'lucide-react'
import { Button, MonoCode } from '../ui'
import { InboundReceiptStatus } from './InboundReceiptStatus'
import InboundVoidModal from './InboundVoidModal'
import {
  InboundOrder, DELIVERY_METHOD_LABELS, STOCK_SOURCE_LABELS,
  customerInboundTypeLabel, customerInboundStockLabel,
} from '../../data/mockData'
import { useRole } from '../../auth/RoleContext'
import { useDataScope } from '../../auth/useDataScope'
import { isSysAdmin } from '../../data/dataScope'
import { INBOUND_DOWNLOAD_ITEMS } from '../../data/customerShipFlows'
import { downloadInboundLabelHtml, type InboundLabelKind } from '../../data/inboundLabelPrint'
import { inboundOrderToSkuLabelItems } from '../../data/skuLabelItems'
import { openSkuLabelPrint } from '../labels/skuLabelPrintHost'
import { downloadInboundReceivingList } from '../../data/inboundReceivingListPrint'
import { useProducts } from '../../data/inventoryStore'
import { getInboundOrdersSnapshot, setInboundOrders } from '../../data/entityStore'
import { apiDelete, authSessionScope } from '../../api/client'
import { canEditInboundOrder, canDownloadInboundLabels, getInboundVoidEligibility, captureInboundWriteAccess, pendingInboundOperation } from '../../data/inboundStore'

interface InboundDetailDrawerProps {
  order: InboundOrder | null
  onClose: () => void
  onOrderChanged?: (order?: InboundOrder | null) => void
  mode?: 'drawer' | 'page'
}

const TIMELINE: Record<string, string[]> = {
  draft: ['草稿已保存'],
  on_the_way: ['已提交预约', '货物在途'],
  receiving: ['已提交预约', '仓库收货中'],
  partial: ['已提交预约', '部分收货'],
  completed: ['已提交预约', '收货完成'],
  shelved: ['已提交预约', '收货完成', '上架完成'],
  exception: ['已提交预约', '收货异常待处理'],
  voided: ['已作废', '原外箱标已永久失效'],
}

export default function InboundDetailDrawer({ order, onClose, onOrderChanged, mode = 'drawer' }: InboundDetailDrawerProps) {
  const { role, can } = useRole()
  const canWrite = can('inbound:write')
  const dataScope = useDataScope()
  const customerView = !isSysAdmin(role)
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(null)
  const [voidModalOpen, setVoidModalOpen] = useState(false)
  const products = useProducts()
  const sessionScope = authSessionScope()
  const confirmation = useInboundConfirmation(JSON.stringify([sessionScope, order?.id, order?.inboundNo, canWrite]))
  const view = useAsyncViewScope(JSON.stringify([sessionScope, order?.id, order?.inboundNo]))
  const captureView = () => { const valid = view.capture(); return () => valid() && authSessionScope() === sessionScope }

  useEffect(() => {
    setFeedback(null)
    setVoidModalOpen(false)
  }, [order?.id, sessionScope])

  if (!order) return null

  const timeline = order.status === 'shelved' && order.receivedQty === 0 && order.totalQty > 0
    ? ['已提交预约', '零收货结束'] : TIMELINE[order.status] ?? ['已提交预约']
  const customerCode = dataScope.getCustomerCode(order.customerId)

  const showFeedback = (type: 'ok' | 'err' | 'info', text: string) => {
    setFeedback({ type, text: displaySkuText(type === 'err' ? userFacingError(text) : text) })
  }

  const handleDownloadReceivingList = async () => {
    if (!canDownloadInboundLabels(order.status)) {
      showFeedback('err', '已作废的入库单禁止下载有效作业标签')
      return
    }
    try {
      await downloadInboundReceivingList(order, products)
      showFeedback('ok', '已下载入库清单 PDF')
    } catch (error) {
      showFeedback('err', error instanceof Error ? error.message : '下载入库清单失败')
    }
  }

  const handleDownload = async (kind: InboundLabelKind) => {
    if (!canDownloadInboundLabels(order.status)) {
      showFeedback('err', '已作废的入库单禁止下载有效作业标签')
      return
    }
    const currentView = captureView()
    if (kind === 'SKU 标签') {
      openSkuLabelPrint(inboundOrderToSkuLabelItems(order, products, customerCode))
      return
    }
    await downloadInboundLabelHtml(order, kind)
    if (!currentView()) return
    showFeedback('ok', '已下载 100×100mm 箱唛 PDF')
  }

  const handleCancel = async () => {
    const currentView = captureView()
    if (!canWrite) { showFeedback('err', '当前账号只有入库查看权限，不能修改单据'); return }
    if (order.status === 'draft') {
      const pending = pendingInboundOperation(order)
      if (pending.record || pending.error) { showFeedback('err', pending.error || '本单有待核对原请求，请先读取原单结果，不能删除记录'); return }
      if (!(await confirmation.confirm(`确认删除草稿入库单 ${order.inboundNo}？此操作不可恢复。`, '确认删除草稿')) || !currentView()) return
      try {
        const assertWrite = captureInboundWriteAccess()
        await apiDelete(`/inbound-orders/${encodeURIComponent(order.id)}`)
        assertWrite()
        setInboundOrders(getInboundOrdersSnapshot().filter(o => o.id !== order.id))
        if (!currentView()) return
        showFeedback('ok', '草稿已删除')
        onOrderChanged?.()
        onClose()
      } catch (error) {
        if (!currentView()) return
        showFeedback('err', `删除失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
  }

  const voidCheck = getInboundVoidEligibility(order)

  const handleOpenVoid = () => {
    if (!canWrite) { showFeedback('err', '当前账号只有入库查看权限，不能作废入库单'); return }
    if (!voidCheck.allowed) { showFeedback('err', voidCheck.reason || '当前入库单不可作废'); return }
    setVoidModalOpen(true)
  }

  return (
    <><div
      className={mode === 'page' ? 'mx-auto w-full max-w-5xl rounded-xl border border-border-light bg-white shadow-sm' : 'fixed inset-0 z-50 flex justify-end bg-slate-900/20 backdrop-blur-sm'}
      onClick={mode === 'drawer' ? onClose : undefined}
    >
      <div
        className={mode === 'page' ? 'flex min-h-[70vh] w-full flex-col' : 'flex h-full w-full max-w-2xl flex-col bg-white shadow-2xl'}
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border-light px-5 py-4">
          <div>
            <p className="text-sm font-semibold text-text-primary">预约入库详情</p>
            <MonoCode>{order.inboundNo}</MonoCode>
          </div>
          <button type="button" onClick={onClose} aria-label={mode === 'page' ? '返回入库记录' : '关闭入库详情'} className="flex items-center gap-1 rounded-lg p-2 text-sm text-text-muted hover:bg-surface-muted">
            {mode === 'page' ? '返回入库记录' : <X className="h-4 w-4" />}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {feedback && (
            <div role={feedback.type === 'ok' ? 'status' : 'alert'} className={`rounded-lg px-3 py-2 text-xs ${feedback.type === 'ok' ? 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-100' : feedback.type === 'info' ? 'bg-amber-50 text-amber-900 ring-1 ring-amber-100' : 'bg-red-50 text-red-800 ring-1 ring-red-100'}`}>
              {feedback.text}
            </div>
          )}

          <div className="flex items-center gap-2">
            <InboundReceiptStatus order={order} />
            <span className="rounded-md bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-text-secondary">
              {customerView ? customerInboundStockLabel(order.stockSource) : STOCK_SOURCE_LABELS[order.stockSource]}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3 text-sm">
            {[
              ['目的仓库', order.warehouse],
              ['入库类型', customerView ? customerInboundTypeLabel(order.inboundType) : order.inboundType],
              ['交货方式', DELIVERY_METHOD_LABELS[order.deliveryMethod]],
              ['预计到货', order.eta ?? '—'],
              ['跟踪号', order.trackingNo ?? '—'],
              ['参考号', order.referenceNo ?? '—'],
              ['联系人', order.contact ?? '—'],
              ['联系电话', order.contactPhone ?? '—'],
              ['箱数 / SKU', `${order.boxCount} 箱 · ${order.skuCount} SKU`],
              ['实收 / 应收', `${order.receivedQty} / ${order.totalQty}`],
            ].map(([k, v]) => (
              <div key={k}>
                <p className="text-[11px] text-text-muted">{k}</p>
                <p className="font-medium text-text-primary">{v}</p>
              </div>
            ))}
          </div>

          {order.remark ? (
            <div>
              <p className="mb-1 text-xs font-semibold text-text-secondary">备注</p>
              <p className="whitespace-pre-wrap text-sm text-text-primary">{order.remark}</p>
            </div>
          ) : null}

          <div>
            <p className="mb-2 text-xs font-semibold text-text-secondary">货品明细</p>
            {order.lineItems?.length ? (
              <div className="overflow-hidden rounded-lg ring-1 ring-border-light">
                <table className="w-full text-xs">
                  <thead className="bg-surface-muted text-text-muted">
                    <tr>
                      <th className="px-2 py-1.5 text-left font-medium">箱号</th>
                      <th className="px-2 py-1.5 text-left font-medium">外箱标（系统生成）</th>
                      <th className="px-2 py-1.5 text-left font-medium">SKU</th>
                      <th className="px-2 py-1.5 text-left font-medium">产品</th>
                      <th className="px-2 py-1.5 text-right font-medium">数量</th>
                      <th className="px-2 py-1.5 text-left font-medium">包装</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortInboundBoxLines(order.lineItems).map((line, index) => (
                      <tr key={`${line.sku}-${line.boxNo}-${index}`} className="border-t border-border-light">
                        <td className="px-2 py-1.5 text-text-secondary">{line.boxNo}</td>
                        <td className="px-2 py-1.5 text-text-secondary">
                          {line.boxCode ? <MonoCode>{line.boxCode}</MonoCode> : <span className="text-[11px] text-text-muted">提交后自动生成</span>}
                        </td>
                        <td className="px-2 py-1.5"><MonoCode>{displaySku(line.sku, order.customerId)}</MonoCode></td>
                        <td className="px-2 py-1.5 text-text-primary">{line.name}</td>
                        <td className="px-2 py-1.5 text-right font-semibold text-text-primary">{line.qty}</td>
                        <td className="px-2 py-1.5 text-text-secondary">{line.packType || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-text-muted">{displaySkuText(order.skuHint) || '暂无明细'}</p>
            )}
          </div>

          {order.attachments?.length ? (
            <div>
              <p className="mb-1 text-xs font-semibold text-text-secondary">附件</p>
              <ul className="space-y-1 text-xs text-text-secondary">
                {order.attachments.map((file, index) => (
                  <li key={`${file.fileName}-${index}`}>{file.fileName}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div>
            <p className="mb-2 text-xs font-semibold text-text-secondary">进度跟踪</p>
            <ul className="space-y-2">
              {timeline.map((step, i) => (
                <li key={i} className="flex items-center gap-2 text-xs text-text-secondary">
                  <span className={`h-2 w-2 rounded-full ${i === timeline.length - 1 ? 'bg-primary-500' : 'bg-emerald-400'}`} />
                  {step}
                </li>
              ))}
            </ul>
          </div>

          {order.status === 'voided' && (
            <div className="rounded-xl border border-red-200 bg-red-50/70 p-4 text-xs text-red-900">
              <p className="font-semibold text-red-800">入库单已作废（只读留档）</p>
              <p className="mt-1 text-red-700">
                原入库单及全部外箱标已永久失效，不可恢复、修改、重新下发或下载有效作业标签。如需重新发货，请新建入库单。
              </p>
              {order.voidInfo && (
                <div className="mt-2.5 grid grid-cols-2 gap-2 border-t border-red-200/80 pt-2 text-[11px] text-red-800">
                  <div>作废时间：{order.voidInfo.voidedAt ? order.voidInfo.voidedAt.replace('T', ' ').slice(0, 19) : '—'}</div>
                  <div>操作人员：{order.voidInfo.operatorName || order.voidInfo.operatorAccount || '—'}</div>
                  <div>未发货确认：{order.voidInfo.confirmNotShipped ? '已确认未发货' : '—'}</div>
                </div>
              )}
              {canWrite && (
                <div className="mt-3">
                  <Link to="/inbound">
                    <Button size="sm">新建入库单</Button>
                  </Link>
                </div>
              )}
            </div>
          )}

          {['on_the_way', 'draft'].includes(order.status) && (
            <div className="rounded-xl bg-amber-50 p-4 ring-1 ring-amber-100">
              <p className="text-xs font-semibold text-amber-900">
                {order.status === 'on_the_way' ? '入库单已下发锁定 · 请打印原始入库清单与标签' : '提交后请打印入库清单与标签'}
              </p>
              <p className="mt-1 text-[11px] text-amber-800">
                {order.status === 'on_the_way'
                  ? '下发 ERP 后不可修改或撤回草稿；若货物尚未发出且仓库未收货，可直接自主作废后新建入库单。'
                  : '在途即可在下方下载入库清单做人工清点；箱唛与 SKU 标签贴于外箱，便于海外仓收货'}
              </p>
            </div>
          )}
        </div>

        <div className="border-t border-border-light p-4 flex flex-wrap gap-2">
          {canWrite && canEditInboundOrder(order) && (
            <Link to={`/inbound?edit=${encodeURIComponent(order.id)}`}>
              <Button size="sm">编辑</Button>
            </Link>
          )}
          {canDownloadInboundLabels(order.status) && order.status !== 'draft' && (
            <Button variant="secondary" size="sm" onClick={handleDownloadReceivingList}>
              <Download className="h-3 w-3" />入库清单
            </Button>
          )}
          {canDownloadInboundLabels(order.status) && INBOUND_DOWNLOAD_ITEMS.map(l => (
            <Button key={l} variant="secondary" size="sm" onClick={() => void handleDownload(l as InboundLabelKind)}>
              <Download className="h-3 w-3" />{l}
            </Button>
          ))}
          {canWrite && order.status === 'on_the_way' && (
            <Button
              variant="danger-outline"
              size="sm"
              disabled={!voidCheck.allowed}
              title={voidCheck.allowed ? '自主作废入库单' : voidCheck.reason}
              onClick={handleOpenVoid}
            >
              作废
            </Button>
          )}
          {canWrite && order.status === 'draft' && !order.erpRevision && (
            <Button variant="danger-outline" size="sm" className="ml-auto" onClick={() => void handleCancel()}>
              删除草稿
            </Button>
          )}
          {canWrite && order.status === 'draft' && order.erpRevision && <p className="w-full text-xs text-text-muted">该记录已关联 ERP 入库单，不可删除或修改；请刷新同步最新状态。</p>}
        </div>
      </div>
    </div>
    {confirmation.dialog}
    <InboundVoidModal
      order={voidModalOpen ? order : null}
      onClose={() => setVoidModalOpen(false)}
      onVoided={(updated, warning) => {
        showFeedback(warning ? 'info' : 'ok', warning || '入库单已作废，原外箱标已永久失效')
        onOrderChanged?.(updated)
      }}
    /></>
  )
}
