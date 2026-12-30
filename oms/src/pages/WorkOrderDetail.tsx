import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { AlertCircle, ArrowLeft, Download, Play, RefreshCw, Upload, XCircle } from 'lucide-react'
import { Button, Card, CardHeader, MonoCode, PageHeader } from '../components/ui'
import { useRole } from '../auth/RoleContext'
import { useDataScope } from '../auth/useDataScope'
import { isSysAdmin } from '../data/dataScope'
import { pageConfirm } from '../utils/pageConfirm'
import { notifyIfUserError, notifySuccess } from '../utils/userNotify'
import {
  WORK_ORDER_ALLOWED_FILE_ACCEPT,
  WORK_ORDER_FILE_MAX_BYTES,
  WORK_ORDER_STATUS_BADGE_CLASSES,
  cancelWorkOrder,
  fetchWorkOrderAttachmentBlob,
  formatWorkOrderMoney,
  getWorkOrderDetail,
  isAllowedWorkOrderFile,
  uploadWorkOrderAttachment,
  workOrderRefTypeLabel,
  type WorkOrderAttachment,
  type WorkOrderDetail as WorkOrderDetailType,
} from '../api/workOrders'

function fmtDateTime(val?: string | null) {
  if (!val) return '—'
  const d = new Date(val)
  if (Number.isNaN(d.getTime())) return val
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function fmtSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(2)} MB`
}

function sceneLabel(scene: string) {
  const map: Record<string, string> = {
    customer_label: '客户新标签',
    customer_attachment: '客户附件',
    result_photo: '仓库回传照片',
    result_video: '仓库回传视频',
    result_attachment: '仓库回传附件',
  }
  return map[scene] || scene
}

export default function WorkOrderDetail() {
  const { workOrderNo = '' } = useParams()
  const navigate = useNavigate()
  const { role, can, customerCode: sessionCustomerCode } = useRole()
  const dataScope = useDataScope()
  const admin = isSysAdmin(role)
  const canWrite = admin || can('work_order:write')
  const effectiveCustomerCode = admin
    ? (dataScope.customerFilter === 'all' ? undefined : dataScope.activeCustomerCode)
    : sessionCustomerCode

  const [detail, setDetail] = useState<WorkOrderDetailType | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [uploadingScene, setUploadingScene] = useState('')
  const [mediaUrls, setMediaUrls] = useState<Record<number, string>>({})
  const [loadingMediaId, setLoadingMediaId] = useState<number | null>(null)

  const revokeAllMedia = useCallback(() => {
    setMediaUrls((prev) => {
      Object.values(prev).forEach((url) => URL.revokeObjectURL(url))
      return {}
    })
  }, [])

  useEffect(() => revokeAllMedia, [revokeAllMedia])

  const loadPreview = useCallback(async (orderNo: string, att: WorkOrderAttachment, custCode?: string) => {
    setLoadingMediaId(att.id)
    try {
      const blob = await fetchWorkOrderAttachmentBlob(orderNo, att.id, { customerCode: custCode })
      const url = URL.createObjectURL(blob)
      setMediaUrls((prev) => {
        if (prev[att.id]) URL.revokeObjectURL(prev[att.id])
        return { ...prev, [att.id]: url }
      })
    } catch (err) {
      notifyIfUserError(err)
    } finally {
      setLoadingMediaId((cur) => (cur === att.id ? null : cur))
    }
  }, [])

  const loadDetail = useCallback(async () => {
    if (!workOrderNo) return
    setLoading(true)
    setError('')
    try {
      const data = await getWorkOrderDetail(workOrderNo, effectiveCustomerCode)
      setDetail(data)
      // 自动加载图片缩略图
      for (const att of data.attachments || []) {
        if (att.mimeType?.startsWith('image/') || att.scene === 'result_photo') {
          void loadPreview(data.workOrderNo, att, effectiveCustomerCode || data.customerCode)
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载工单详情失败')
    } finally {
      setLoading(false)
    }
  }, [effectiveCustomerCode, loadPreview, workOrderNo])

  useEffect(() => {
    void loadDetail()
  }, [loadDetail])

  const handleDownload = async (att: WorkOrderAttachment) => {
    if (!detail) return
    try {
      const blob = await fetchWorkOrderAttachmentBlob(detail.workOrderNo, att.id, {
        customerCode: effectiveCustomerCode || detail.customerCode,
        download: true,
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = att.fileName
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch (err) {
      notifyIfUserError(err)
    }
  }

  const handleSupplementUpload = async (
    scene: 'customer_label' | 'customer_attachment',
    evt: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const files = Array.from(evt.target.files || [])
    evt.target.value = ''
    if (!files.length || !detail) return
    setUploadingScene(scene)
    let successCount = 0
    try {
      for (const file of files) {
        if (!isAllowedWorkOrderFile(file)) {
          notifyIfUserError(new Error(`文件「${file.name}」格式不支持（仅支持图片、PDF、Office、CSV、TXT、ZIP）`))
          continue
        }
        if (file.size > WORK_ORDER_FILE_MAX_BYTES) {
          notifyIfUserError(new Error(`文件「${file.name}」超过 5MB 大小限制`))
          continue
        }
        try {
          await uploadWorkOrderAttachment(detail.workOrderNo, scene, file, effectiveCustomerCode || detail.customerCode)
          successCount += 1
        } catch (err) {
          notifyIfUserError(err)
        }
      }
      if (successCount > 0) {
        notifySuccess(`已补充上传 ${successCount} 个文件`)
        await loadDetail()
      }
    } finally {
      setUploadingScene('')
    }
  }

  const handleCancel = async () => {
    if (!detail) return
    const ok = await pageConfirm({
      title: '取消工单',
      message: `确认取消待处理工单 ${detail.workOrderNo}？取消后不可恢复。`,
      confirmLabel: '确认取消',
      danger: true,
    })
    if (!ok) return
    setCancelling(true)
    try {
      await cancelWorkOrder(detail.workOrderNo, {
        customerCode: effectiveCustomerCode || detail.customerCode,
      })
      notifySuccess(`工单 ${detail.workOrderNo} 已取消`)
      await loadDetail()
    } catch (err) {
      notifyIfUserError(err)
    } finally {
      setCancelling(false)
    }
  }

  if (loading) {
    return <div className="py-16 text-center text-sm text-text-muted">加载工单详情中...</div>
  }

  if (error || !detail) {
    return (
      <div className="space-y-4">
        <Button variant="secondary" size="sm" onClick={() => navigate('/work-orders')}>
          <ArrowLeft className="h-3.5 w-3.5" />
          返回工单列表
        </Button>
        <div role="alert" className="flex items-center justify-between rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error || '未找到工单'}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void loadDetail()}>重试</Button>
        </div>
      </div>
    )
  }

  const customerAtts = detail.attachments.filter((a) => a.uploadedBySide === 'oms')
  const resultPhotos = detail.attachments.filter((a) => a.scene === 'result_photo')
  const resultVideos = detail.attachments.filter((a) => a.scene === 'result_video')
  const resultOthers = detail.attachments.filter((a) => a.scene === 'result_attachment')

  const progressSteps = [
    { key: 'pending', label: '待处理', active: true },
    { key: 'processing', label: '处理中', active: ['processing', 'completed', 'rejected'].includes(detail.status) },
    {
      key: 'end',
      label: detail.status === 'rejected' ? '已驳回' : detail.status === 'cancelled' ? '已取消' : '已完成',
      active: ['completed', 'rejected', 'cancelled'].includes(detail.status),
    },
  ]

  return (
    <div className="space-y-5">
      <PageHeader
        title={`工单详情 · ${detail.workOrderNo}`}
        desc={`${detail.serviceLabel} · ${detail.warehouseCode} (${detail.warehouseName})`}
        action={
          <>
            <Button variant="secondary" size="sm" onClick={() => navigate('/work-orders')}>
              <ArrowLeft className="h-3.5 w-3.5" />
              返回列表
            </Button>
            <Button variant="secondary" size="sm" onClick={() => void loadDetail()}>
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </Button>
            {canWrite && detail.status === 'pending' && (
              <Button variant="danger-outline" size="sm" disabled={cancelling} onClick={() => void handleCancel()}>
                <XCircle className="h-3.5 w-3.5" />
                {cancelling ? '取消中...' : '取消工单'}
              </Button>
            )}
          </>
        }
      />

      {/* 处理进度 */}
      <Card padding>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className={`inline-flex rounded-full px-3 py-1 text-xs font-semibold ${WORK_ORDER_STATUS_BADGE_CLASSES[detail.status] || 'bg-slate-100 text-slate-600'}`}>
              {detail.statusLabel}
            </span>
            <span className="text-xs text-text-secondary">
              当前处理人：<strong>{detail.assigneeName || '待仓库领取'}</strong>
            </span>
            {detail.completedAt && (
              <span className="text-xs text-text-muted">完成时间：{fmtDateTime(detail.completedAt)}</span>
            )}
          </div>
          <div className="flex items-center gap-2 text-xs">
            {progressSteps.map((step, idx) => (
              <div key={step.key} className="flex items-center gap-2">
                <span className={`rounded-full px-2.5 py-0.5 font-medium ${step.active ? 'bg-primary-100 text-primary-700' : 'bg-surface-muted text-text-muted'}`}>
                  {idx + 1}. {step.label}
                </span>
                {idx < progressSteps.length - 1 && <span className="text-text-muted">→</span>}
              </div>
            ))}
          </div>
        </div>

        {detail.status === 'rejected' && detail.rejectReason && (
          <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            <strong>仓库驳回原因：</strong>{detail.rejectReason}
          </div>
        )}
      </Card>

      {/* 客户提交内容 */}
      <Card>
        <CardHeader title="客户提交内容" desc="OMS 端仅可查看，不能修改处理结果" />
        <div className="grid gap-4 p-5 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <div><span className="text-xs text-text-muted">工单号</span><div className="mt-0.5"><MonoCode>{detail.workOrderNo}</MonoCode></div></div>
          <div><span className="text-xs text-text-muted">服务类型</span><div className="mt-0.5 font-medium">{detail.serviceLabel}</div></div>
          <div><span className="text-xs text-text-muted">仓库</span><div className="mt-0.5">{detail.warehouseCode} · {detail.warehouseName}</div></div>
          <div><span className="text-xs text-text-muted">SKU</span><div className="mt-0.5">{detail.primarySku || '—'}</div></div>
          <div><span className="text-xs text-text-muted">箱号</span><div className="mt-0.5">{detail.boxNo || '—'}</div></div>
          <div><span className="text-xs text-text-muted">申请数量</span><div className="mt-0.5 font-medium">{detail.applyQty}</div></div>
          <div><span className="text-xs text-text-muted">关联单据</span><div className="mt-0.5">{detail.refNo ? `${workOrderRefTypeLabel(detail.refType)} ${detail.refNo}`.trim() : '—'}</div></div>
          {Boolean(detail.servicePayload?.productName) && (
            <div><span className="text-xs text-text-muted">商品名称</span><div className="mt-0.5">{String(detail.servicePayload.productName)}</div></div>
          )}
          {detail.servicePayload?.durationMinutes != null && Number(detail.servicePayload.durationMinutes) > 0 && (
            <div><span className="text-xs text-text-muted">视频时长（分钟）</span><div className="mt-0.5">{Number(detail.servicePayload.durationMinutes)} 分钟</div></div>
          )}
          <div><span className="text-xs text-text-muted">提交时间</span><div className="mt-0.5">{fmtDateTime(detail.createdAt)}</div></div>
          <div>
            <span className="text-xs text-text-muted">提交时预估费用</span>
            <div className="mt-0.5 font-medium">
              {detail.estimatedIsManualQuote ? '人工报价待确认' : formatWorkOrderMoney(detail.estimatedCurrency, detail.estimatedAmount)}
            </div>
          </div>

          {Boolean(detail.servicePayload?.operationNote) && (
            <div className="sm:col-span-2 lg:col-span-3">
              <span className="text-xs text-text-muted">操作说明</span>
              <div className="mt-0.5 whitespace-pre-wrap rounded-lg bg-surface-muted/50 p-3 text-xs">{String(detail.servicePayload.operationNote)}</div>
            </div>
          )}
          {Boolean(detail.servicePayload?.labelRequirement) && (
            <div className="sm:col-span-2 lg:col-span-3">
              <span className="text-xs text-text-muted">标签要求</span>
              <div className="mt-0.5 whitespace-pre-wrap rounded-lg bg-surface-muted/50 p-3 text-xs">{String(detail.servicePayload.labelRequirement)}</div>
            </div>
          )}
          {Boolean(detail.servicePayload?.stocktakeScope) && (
            <div className="sm:col-span-2 lg:col-span-3">
              <span className="text-xs text-text-muted">盘点范围</span>
              <div className="mt-0.5 text-xs">
                {detail.servicePayload.stocktakeScope === 'warehouse'
                  ? '整仓盘点'
                  : detail.servicePayload.stocktakeScope === 'location'
                    ? `按库位：${String(detail.servicePayload.locationCodes || '')}`
                    : `按 SKU：${String(detail.servicePayload.skuList || detail.primarySku || '')}`}
              </div>
            </div>
          )}
          {Boolean(detail.servicePayload?.shootRequirement) && (
            <div className="sm:col-span-2 lg:col-span-3">
              <span className="text-xs text-text-muted">拍摄要求</span>
              <div className="mt-0.5 whitespace-pre-wrap rounded-lg bg-surface-muted/50 p-3 text-xs">{String(detail.servicePayload.shootRequirement)}</div>
            </div>
          )}
          {Boolean(detail.servicePayload?.serviceDescription) && (
            <div className="sm:col-span-2 lg:col-span-3">
              <span className="text-xs text-text-muted">服务说明</span>
              <div className="mt-0.5 whitespace-pre-wrap rounded-lg bg-surface-muted/50 p-3 text-xs">{String(detail.servicePayload.serviceDescription)}</div>
            </div>
          )}
          {detail.customerRemark && (
            <div className="sm:col-span-2 lg:col-span-3">
              <span className="text-xs text-text-muted">客户备注</span>
              <div className="mt-0.5 text-xs">{detail.customerRemark}</div>
            </div>
          )}
        </div>

        {detail.items.length > 0 && (
          <div className="border-t border-border-light px-5 py-4">
            <p className="mb-2 text-xs font-semibold text-text-secondary">工单明细（共 {detail.items.length} 项）</p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border-light bg-surface-muted/60 text-text-secondary">
                  <tr>
                    <th className="px-3 py-2">SKU</th>
                    <th className="px-3 py-2">商品名称</th>
                    <th className="px-3 py-2">库位</th>
                    <th className="px-3 py-2">箱号</th>
                    <th className="px-3 py-2 text-right">申请数</th>
                    <th className="px-3 py-2 text-right">实际数</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-light">
                  {detail.items.map((item) => (
                    <tr key={item.id}>
                      <td className="px-3 py-2 font-mono">{item.sku || '—'}</td>
                      <td className="px-3 py-2">{item.productName || '—'}</td>
                      <td className="px-3 py-2">{item.locationCode || '—'}</td>
                      <td className="px-3 py-2">{item.boxNo || '—'}</td>
                      <td className="px-3 py-2 text-right">{item.applyQty}</td>
                      <td className="px-3 py-2 text-right">{item.actualQty ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {(customerAtts.length > 0 || (canWrite && detail.status === 'pending')) && (
          <div className="border-t border-border-light px-5 py-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-text-secondary">客户上传文件 / 新标签</p>
              {canWrite && detail.status === 'pending' && (
                <div className="flex flex-wrap items-center gap-2">
                  {detail.serviceType === 'replace_label' && (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-primary-400 bg-primary-50/40 px-2.5 py-1 text-xs font-medium text-primary-700 hover:bg-primary-50">
                      <Upload className="h-3.5 w-3.5" />
                      {uploadingScene === 'customer_label' ? '上传中...' : '补充上传新标签'}
                      <input
                        type="file"
                        multiple
                        accept=".pdf,image/jpeg,image/png,image/webp"
                        disabled={Boolean(uploadingScene)}
                        className="hidden"
                        onChange={(e) => void handleSupplementUpload('customer_label', e)}
                      />
                    </label>
                  )}
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-border bg-surface-muted/40 px-2.5 py-1 text-xs font-medium text-text-secondary hover:bg-surface-muted">
                    <Upload className="h-3.5 w-3.5" />
                    {uploadingScene === 'customer_attachment' ? '上传中...' : '补充上传附件'}
                    <input
                      type="file"
                      multiple
                      accept={WORK_ORDER_ALLOWED_FILE_ACCEPT}
                      disabled={Boolean(uploadingScene)}
                      className="hidden"
                      onChange={(e) => void handleSupplementUpload('customer_attachment', e)}
                    />
                  </label>
                </div>
              )}
            </div>
            {customerAtts.length === 0 ? (
              <p className="text-xs text-text-muted">暂未上传客户附件（待处理状态下可在此补充上传）。</p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {customerAtts.map((att) => (
                  <div key={att.id} className="flex items-center gap-3 rounded-lg border border-border-light p-2.5">
                    {mediaUrls[att.id] && (
                      <img src={mediaUrls[att.id]} alt={att.fileName} className="h-12 w-12 rounded object-cover" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-text-primary">{att.fileName}</p>
                      <p className="text-[11px] text-text-muted">{sceneLabel(att.scene)} · {fmtSize(att.fileSize)}</p>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => void handleDownload(att)}>
                      <Download className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Card>

      {/* 仓库回传结果 */}
      <Card>
        <CardHeader title="仓库回传结果" desc="仓库在 ERP 填写处理结果、照片、视频与实际数量后同步展示" />
        <div className="space-y-4 p-5">
          {detail.status === 'pending' && !detail.resultSummary && !resultPhotos.length && !resultVideos.length ? (
            <p className="text-sm text-text-muted">仓库尚未开始处理，暂无回传结果。</p>
          ) : (
            <>
              <div className="grid gap-4 text-sm sm:grid-cols-3">
                <div><span className="text-xs text-text-muted">实际完成数量</span><div className="mt-0.5 font-semibold">{detail.actualQty ?? '—'}</div></div>
                <div><span className="text-xs text-text-muted">核对结果</span><div className="mt-0.5">{detail.checkResult || '—'}</div></div>
                <div><span className="text-xs text-text-muted">处理人</span><div className="mt-0.5">{detail.assigneeName || '—'}</div></div>
              </div>
              {detail.diffRemark && (
                <div>
                  <span className="text-xs text-text-muted">差异说明</span>
                  <div className="mt-1 whitespace-pre-wrap rounded-lg bg-amber-50/70 p-3 text-xs text-amber-900">{detail.diffRemark}</div>
                </div>
              )}
              {detail.resultSummary && (
                <div>
                  <span className="text-xs text-text-muted">处理说明 / 结果</span>
                  <div className="mt-1 whitespace-pre-wrap rounded-lg bg-surface-muted/50 p-3 text-xs">{detail.resultSummary}</div>
                </div>
              )}

              {resultPhotos.length > 0 && (
                <div>
                  <p className="mb-2 text-xs font-semibold text-text-secondary">回传照片（{resultPhotos.length} 张）</p>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {resultPhotos.map((att) => (
                      <div key={att.id} className="overflow-hidden rounded-xl border border-border-light bg-white">
                        {mediaUrls[att.id] ? (
                          <a href={mediaUrls[att.id]} target="_blank" rel="noreferrer">
                            <img src={mediaUrls[att.id]} alt={att.fileName} className="h-44 w-full object-cover" />
                          </a>
                        ) : (
                          <div className="flex h-44 items-center justify-center bg-surface-muted text-xs text-text-muted">加载图片中...</div>
                        )}
                        <div className="flex items-center justify-between px-3 py-2 text-xs">
                          <span className="truncate">{att.fileName}</span>
                          <button type="button" onClick={() => void handleDownload(att)} className="text-primary-600 hover:underline">下载</button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {resultVideos.length > 0 && (
                <div>
                  <p className="mb-2 text-xs font-semibold text-text-secondary">回传视频（{resultVideos.length} 个）</p>
                  <div className="space-y-3">
                    {resultVideos.map((att) => (
                      <div key={att.id} className="rounded-xl border border-border-light p-3">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-text-primary">{att.fileName} ({fmtSize(att.fileSize)})</span>
                          <div className="flex items-center gap-2">
                            {!mediaUrls[att.id] && (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={loadingMediaId === att.id}
                                onClick={() => void loadPreview(detail.workOrderNo, att, effectiveCustomerCode || detail.customerCode)}
                              >
                                <Play className="h-3.5 w-3.5" />
                                {loadingMediaId === att.id ? '加载中...' : '在线播放'}
                              </Button>
                            )}
                            <Button variant="ghost" size="sm" onClick={() => void handleDownload(att)}>
                              <Download className="h-3.5 w-3.5" />
                              下载
                            </Button>
                          </div>
                        </div>
                        {mediaUrls[att.id] && (
                          <video src={mediaUrls[att.id]} controls className="mt-3 max-h-80 w-full rounded-lg bg-black" />
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {resultOthers.length > 0 && (
                <div>
                  <p className="mb-2 text-xs font-semibold text-text-secondary">其它回传附件</p>
                  <div className="space-y-2">
                    {resultOthers.map((att) => (
                      <div key={att.id} className="flex items-center justify-between rounded-lg border border-border-light px-3 py-2 text-xs">
                        <span>{att.fileName} ({fmtSize(att.fileSize)})</span>
                        <button type="button" onClick={() => void handleDownload(att)} className="text-primary-600 hover:underline">下载</button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </Card>

      {/* 费用明细 */}
      <Card>
        <CardHeader title="费用明细" desc="工单完成后按生效收费模板自动生成，并计入客户费用账单" />
        <div className="p-5">
          {detail.fees.length === 0 ? (
            <p className="text-sm text-text-muted">
              工单尚未完成计费。
              {detail.estimatedIsManualQuote
                ? '（人工报价，待仓库处理完成时确认最终金额）'
                : detail.estimatedAmount != null
                  ? ` 当前预估费用：${formatWorkOrderMoney(detail.estimatedCurrency, detail.estimatedAmount)}`
                  : ''}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border-light bg-surface-muted/60 text-text-secondary">
                  <tr>
                    <th className="px-3 py-2">工单号</th>
                    <th className="px-3 py-2">服务类型</th>
                    <th className="px-3 py-2">收费模板 / 版本</th>
                    <th className="px-3 py-2">计费方式</th>
                    <th className="px-3 py-2 text-right">单价</th>
                    <th className="px-3 py-2 text-right">数量</th>
                    <th className="px-3 py-2 text-right">金额</th>
                    <th className="px-3 py-2">账单费用号</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-light">
                  {detail.fees.map((fee) => (
                    <tr key={fee.id}>
                      <td className="px-3 py-2"><MonoCode>{fee.workOrderNo}</MonoCode></td>
                      <td className="px-3 py-2">{fee.serviceLabel}</td>
                      <td className="px-3 py-2">{fee.templateName || '—'} (v{fee.templateVersion ?? 1})</td>
                      <td className="px-3 py-2">{fee.billingModeLabel}</td>
                      <td className="px-3 py-2 text-right">{fee.unitPrice != null ? formatWorkOrderMoney(fee.currency, fee.unitPrice) : '人工报价'}</td>
                      <td className="px-3 py-2 text-right">{fee.billableQty}</td>
                      <td className="px-3 py-2 text-right font-semibold text-text-primary">{formatWorkOrderMoney(fee.currency, fee.amount)}</td>
                      <td className="px-3 py-2">{fee.chargeNo || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>

      {/* 操作日志 */}
      <Card>
        <CardHeader title="操作日志" />
        <div className="p-5">
          {detail.logs.length === 0 ? (
            <p className="text-sm text-text-muted">暂无日志</p>
          ) : (
            <ol className="space-y-3 border-l-2 border-primary-100 pl-4">
              {detail.logs.map((log) => (
                <li key={log.id} className="relative">
                  <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-primary-500" />
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-semibold text-text-primary">{log.actionLabel}</span>
                    <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] text-text-secondary">
                      {log.operatorSide === 'oms' ? 'OMS' : 'ERP'} · {log.operatorName}
                    </span>
                    <span className="text-text-muted">
                      {log.fromStatusLabel} → {log.toStatusLabel}
                    </span>
                    <span className="ml-auto text-text-muted">{fmtDateTime(log.createdAt)}</span>
                  </div>
                  {log.remark && <p className="mt-1 text-xs text-text-secondary">{log.remark}</p>}
                </li>
              ))}
            </ol>
          )}
        </div>
      </Card>
    </div>
  )
}
