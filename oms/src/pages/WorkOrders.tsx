import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Plus, RefreshCw, Search, XCircle, Eye, AlertCircle } from 'lucide-react'
import { Button, Card, MonoCode, PageHeader } from '../components/ui'
import SearchableSelect from '../components/ui/SearchableSelect'
import { AdminCustomerFilter } from '../components/admin/AdminCustomerFilter'
import { useRole } from '../auth/RoleContext'
import { useDataScope } from '../auth/useDataScope'
import { isSysAdmin } from '../data/dataScope'
import { pageConfirm } from '../utils/pageConfirm'
import { notifyIfUserError, notifySuccess } from '../utils/userNotify'
import {
  WORK_ORDER_SERVICE_TYPES,
  WORK_ORDER_STATUSES,
  WORK_ORDER_STATUS_BADGE_CLASSES,
  cancelWorkOrder,
  formatWorkOrderMoney,
  getWorkOrderOptions,
  listWorkOrders,
  type WorkOrderSummary,
  type WorkOrderWarehouseOption,
} from '../api/workOrders'

const serviceOptions = WORK_ORDER_SERVICE_TYPES.map((s) => ({ value: s.code, label: s.label }))

function fmtDateTime(val?: string | null) {
  if (!val) return '—'
  const d = new Date(val)
  if (Number.isNaN(d.getTime())) return val
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function WorkOrders() {
  const navigate = useNavigate()
  const { role, can, customerCode: sessionCustomerCode } = useRole()
  const dataScope = useDataScope()
  const admin = isSysAdmin(role)
  const canWrite = admin || can('work_order:write')

  const effectiveCustomerCode = admin
    ? (dataScope.customerFilter === 'all' ? undefined : dataScope.activeCustomerCode)
    : sessionCustomerCode

  const [warehouses, setWarehouses] = useState<WorkOrderWarehouseOption[]>([])
  const [workOrderNo, setWorkOrderNo] = useState('')
  const [serviceType, setServiceType] = useState('')
  const [status, setStatus] = useState('')
  const [warehouseCode, setWarehouseCode] = useState('')
  const [refOrSku, setRefOrSku] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  const [page, setPage] = useState(1)
  const pageSize = 20
  const [items, setItems] = useState<WorkOrderSummary[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [cancellingNo, setCancellingNo] = useState('')

  useEffect(() => {
    void getWorkOrderOptions(effectiveCustomerCode)
      .then((data) => setWarehouses(data.warehouses || []))
      .catch(() => {})
  }, [effectiveCustomerCode])

  type FilterValues = {
    workOrderNo: string
    serviceType: string
    status: string
    warehouseCode: string
    refOrSku: string
    dateFrom: string
    dateTo: string
  }

  const loadList = useCallback(async (targetPage = page, overrides?: Partial<FilterValues>) => {
    const active: FilterValues = {
      workOrderNo,
      serviceType,
      status,
      warehouseCode,
      refOrSku,
      dateFrom,
      dateTo,
      ...overrides,
    }
    setLoading(true)
    setError('')
    try {
      const res = await listWorkOrders({
        customerCode: effectiveCustomerCode,
        workOrderNo: active.workOrderNo.trim() || undefined,
        serviceType: active.serviceType || undefined,
        status: active.status || undefined,
        warehouseCode: active.warehouseCode || undefined,
        refOrSku: active.refOrSku.trim() || undefined,
        dateFrom: active.dateFrom || undefined,
        dateTo: active.dateTo || undefined,
        page: targetPage,
        pageSize,
      })
      setItems(res.items || [])
      setTotal(res.total || 0)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载工单列表失败')
    } finally {
      setLoading(false)
    }
  }, [dateFrom, dateTo, effectiveCustomerCode, page, refOrSku, serviceType, status, warehouseCode, workOrderNo])

  useEffect(() => {
    void loadList(page)
  }, [page, effectiveCustomerCode])

  const handleSearch = () => {
    setPage(1)
    void loadList(1)
  }

  const handleReset = () => {
    const empty: FilterValues = {
      workOrderNo: '',
      serviceType: '',
      status: '',
      warehouseCode: '',
      refOrSku: '',
      dateFrom: '',
      dateTo: '',
    }
    setWorkOrderNo('')
    setServiceType('')
    setStatus('')
    setWarehouseCode('')
    setRefOrSku('')
    setDateFrom('')
    setDateTo('')
    setPage(1)
    void loadList(1, empty)
  }

  const handleCancel = async (row: WorkOrderSummary) => {
    const ok = await pageConfirm({
      title: '取消工单',
      message: `确认取消工单 ${row.workOrderNo}（${row.serviceLabel}）？取消后不可恢复。`,
      confirmLabel: '确认取消',
      danger: true,
    })
    if (!ok) return
    setCancellingNo(row.workOrderNo)
    try {
      await cancelWorkOrder(row.workOrderNo, {
        customerCode: effectiveCustomerCode || row.customerCode,
      })
      notifySuccess(`工单 ${row.workOrderNo} 已取消`)
      await loadList(page)
    } catch (err) {
      notifyIfUserError(err)
    } finally {
      setCancellingNo('')
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div className="space-y-5">
      <PageHeader
        title="工单列表"
        desc="提交仓库增值服务工单，实时追踪处理进度、仓库回传结果与计费明细。"
        action={
          <>
            {admin && <AdminCustomerFilter scope={dataScope} />}
            <Button variant="secondary" size="sm" onClick={() => void loadList(page)} disabled={loading}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </Button>
            {canWrite && (
              <Button size="sm" onClick={() => navigate('/work-orders/new')}>
                <Plus className="h-4 w-4" />
                新建工单
              </Button>
            )}
          </>
        }
      />

      <Card padding>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-text-secondary">工单号</label>
            <input
              value={workOrderNo}
              onChange={(e) => setWorkOrderNo(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              placeholder="如 TKL202612290001"
              className="w-full rounded-lg border border-border bg-white px-3 py-2 text-sm focus:border-primary-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-text-secondary">工单服务类型</label>
            <SearchableSelect
              value={serviceType}
              onChange={setServiceType}
              options={serviceOptions}
              placeholder="请选择"
              searchPlaceholder="搜索服务类型..."
              clearable
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-text-secondary">状态</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="w-full rounded-lg border border-border bg-white px-3 py-2.5 text-sm focus:border-primary-500 focus:outline-none"
            >
              <option value="">全部状态</option>
              {WORK_ORDER_STATUSES.map((s) => (
                <option key={s.code} value={s.code}>{s.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-text-secondary">仓库</label>
            <select
              value={warehouseCode}
              onChange={(e) => setWarehouseCode(e.target.value)}
              className="w-full rounded-lg border border-border bg-white px-3 py-2.5 text-sm focus:border-primary-500 focus:outline-none"
            >
              <option value="">全部仓库</option>
              {warehouses.map((w) => (
                <option key={w.warehouseCode} value={w.warehouseCode}>
                  {w.warehouseCode} · {w.warehouseName}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-text-secondary">关联单号 / SKU</label>
            <input
              value={refOrSku}
              onChange={(e) => setRefOrSku(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              placeholder="入库单 / 出库单 / 订单号 / SKU / 箱号"
              className="w-full rounded-lg border border-border bg-white px-3 py-2 text-sm focus:border-primary-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-text-secondary">创建开始日期</label>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="w-full rounded-lg border border-border bg-white px-3 py-2 text-sm focus:border-primary-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-text-secondary">创建结束日期</label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="w-full rounded-lg border border-border bg-white px-3 py-2 text-sm focus:border-primary-500 focus:outline-none"
            />
          </div>
          <div className="flex items-end gap-2">
            <Button size="sm" onClick={handleSearch}>
              <Search className="h-3.5 w-3.5" />
              查询
            </Button>
            <Button variant="secondary" size="sm" onClick={handleReset}>重置</Button>
          </div>
        </div>
      </Card>

      {error && (
        <div role="alert" className="flex items-center justify-between rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void loadList(page)}>重试</Button>
        </div>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border-light bg-surface-muted/60 text-xs font-semibold text-text-secondary">
              <tr>
                <th className="px-4 py-3">工单号</th>
                <th className="px-4 py-3">服务类型</th>
                <th className="px-4 py-3">仓库</th>
                <th className="px-4 py-3">关联对象</th>
                <th className="px-4 py-3 text-right">数量</th>
                <th className="px-4 py-3 text-right">预估 / 实收费用</th>
                <th className="px-4 py-3">状态</th>
                <th className="px-4 py-3">创建时间</th>
                <th className="px-4 py-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-light">
              {loading ? (
                <tr>
                  <td colSpan={9} className="px-4 py-12 text-center text-sm text-text-muted">加载中...</td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-12 text-center">
                    <p className="text-sm text-text-muted">暂无工单记录</p>
                    {canWrite && (
                      <Link to="/work-orders/new" className="mt-2 inline-block text-xs font-medium text-primary-600 hover:underline">
                        立即提交第一个增值服务工单 →
                      </Link>
                    )}
                  </td>
                </tr>
              ) : (
                items.map((row) => (
                  <tr key={row.id} className="hover:bg-surface-muted/40">
                    <td className="px-4 py-3">
                      <Link to={`/work-orders/${encodeURIComponent(row.workOrderNo)}`} className="font-medium text-primary-600 hover:underline">
                        <MonoCode>{row.workOrderNo}</MonoCode>
                      </Link>
                      {admin && <div className="text-[11px] text-text-muted">{row.customerCode} · {row.customerName}</div>}
                    </td>
                    <td className="px-4 py-3 font-medium text-text-primary">{row.serviceLabel}</td>
                    <td className="px-4 py-3 text-xs text-text-secondary">
                      {row.warehouseCode}
                      <div className="text-[11px] text-text-muted">{row.warehouseName}</div>
                    </td>
                    <td className="max-w-[220px] truncate px-4 py-3 text-xs text-text-secondary" title={row.relatedObject}>
                      {row.relatedObject}
                    </td>
                    <td className="px-4 py-3 text-right text-xs">
                      <span className="font-medium text-text-primary">{row.applyQty}</span>
                      {row.actualQty != null && (
                        <div className="text-[11px] text-emerald-700">实际 {row.actualQty}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right text-xs">
                      {row.finalAmount != null ? (
                        <>
                          <div className="font-semibold text-text-primary">
                            {formatWorkOrderMoney(row.finalCurrency, row.finalAmount)}
                          </div>
                          <div className="text-[11px] text-emerald-700">已计费</div>
                        </>
                      ) : row.estimatedIsManualQuote ? (
                        <span className="text-amber-700">人工报价待确认</span>
                      ) : (
                        <>
                          <div className="font-medium text-text-primary">
                            {formatWorkOrderMoney(row.estimatedCurrency, row.estimatedAmount)}
                          </div>
                          <div className="text-[11px] text-text-muted">预估</div>
                        </>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${WORK_ORDER_STATUS_BADGE_CLASSES[row.status] || 'bg-slate-100 text-slate-600'}`}>
                        {row.statusLabel}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-text-secondary">{fmtDateTime(row.createdAt)}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-2">
                        <Link
                          to={`/work-orders/${encodeURIComponent(row.workOrderNo)}`}
                          className="inline-flex items-center gap-1 text-xs font-medium text-primary-600 hover:underline"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          查看
                        </Link>
                        {canWrite && row.status === 'pending' && (
                          <button
                            type="button"
                            disabled={cancellingNo === row.workOrderNo}
                            onClick={() => void handleCancel(row)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-red-600 hover:underline disabled:opacity-50"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            {cancellingNo === row.workOrderNo ? '取消中...' : '取消'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {total > 0 && (
          <div className="flex items-center justify-between border-t border-border-light px-4 py-3 text-xs text-text-secondary">
            <span>共 {total} 条工单，第 {page} / {totalPages} 页</span>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                上一页
              </Button>
              <Button variant="secondary" size="sm" disabled={page >= totalPages || loading} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
                下一页
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  )
}
