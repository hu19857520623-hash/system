import { useAsyncViewScope } from '../utils/useAsyncViewScope'
import { authSessionScope } from '../api/client'

import { userFacingError } from '../utils/userFacingError'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { RefreshCw, Download, ChevronDown } from 'lucide-react'
import {
  Button, Card, PageHeader, MonoCode, Tabs, Table, TableFooter, Select, StatCard,
} from '../components/ui'
import InboundDetailDrawer from '../components/inbound/InboundDetailDrawer'
import { InboundReceiptStatus, isReceivingOrShelvedStatus } from '../components/inbound/InboundReceiptStatus'
import InboundRecovery from '../components/inbound/InboundRecovery'
import InboundSaveRecovery from '../components/inbound/InboundSaveRecovery'
import { useInboundConfirmation } from '../components/inbound/useInboundConfirmation'
import { INBOUND_DOWNLOAD_ITEMS } from '../data/customerShipFlows'
import { downloadInboundLabelHtml, type InboundLabelKind } from '../data/inboundLabelPrint'
import { downloadInboundReceivingList } from '../data/inboundReceivingListPrint'
import { getCustomerSkuDisplay } from '../data/skuCode'
import {
  SearchField, FilterActions, DropdownBtn, inputCls, matchText,
} from '../components/ui/filters'
import {
  InboundOrder, DELIVERY_METHOD_LABELS, STOCK_SOURCE_LABELS, warehouseFilterOptions, warehouseLabel,
  CUSTOMER_INBOUND_TYPES, customerInboundTypeLabel, customerInboundStockLabel,
} from '../data/mockData'
import { useInboundOrders } from '../data/entityStore'
import { useProducts } from '../data/inventoryStore'
import { displaySku } from '../data/skuDisplay'
import { inboundOrderMatchesSku } from '../data/inboundSkuFilter'
import { useDataScope } from '../auth/useDataScope'
import { AdminCustomerFilter, AdminCustomerCell } from '../components/admin/AdminCustomerFilter'
import { useRole } from '../auth/RoleContext'
import { getCustomerIdForRole } from '../data/dataScope'
import { canEditInboundOrder, canVoidInboundOrder, canReorderInboundOrder, refreshInboundsFromErp, voidInboundOrder, withdrawInboundOrder, inboundMutationFailure, captureInboundWriteAccess } from '../data/inboundStore'
import { addInboundOrdersOrThrow, getInboundOrdersSnapshot } from '../data/entityStore'
import { buildImportedInboundDrafts } from '../data/inboundDraftImport'
import { importCsvFile } from '../data/csvImportExport'
import {
  INBOUND_ORDER_COLUMNS,
  downloadInboundOrderTemplate,
  exportInboundOrders,
  parseInboundOrders,
} from '../data/importTemplates'
import { defaultInboundFilters as defaultFilters, inboundListParams, readInboundListLocation, type InboundFilters } from '../data/inboundListLocation'
import { notifyIfUserError, notifySuccess, notifyError, notifyInfo } from '../utils/userNotify'

const statusTabs = [
  { id: 'all', label: '全部' },
  { id: 'draft', label: '草稿' },
  { id: 'on_the_way', label: '在途' },
  { id: 'shelved', label: '收货上架' },
  { id: 'exception', label: '异常' },
  { id: 'voided', label: '作废' },
]

function filterByTab(list: InboundOrder[], tab: string) {
  if (tab === 'all') return list
  if (tab === 'shelved') return list.filter(o => isReceivingOrShelvedStatus(o.status))
  return list.filter(o => o.status === tab)
}

function applyInboundFilters(list: InboundOrder[], f: InboundFilters, forCustomer: boolean) {
  return list.filter(o => {
    if (f.warehouse !== 'all' && o.warehouse !== f.warehouse) return false
    if (f.inboundType !== 'all') {
      const inboundType = forCustomer ? customerInboundTypeLabel(o.inboundType) : o.inboundType
      if (inboundType !== f.inboundType) return false
    }
    if (!matchText(o.inboundNo, f.inboundNo, f.inboundNoMode)) return false
    if (!matchText(o.referenceNo ?? '', f.referenceNo, f.referenceNoMode)) return false
    if (!inboundOrderMatchesSku(o, f.sku, f.skuMode, sku => displaySku(sku, o.customerId))) return false
    if (f.trackingNo && !(o.trackingNo ?? '').includes(f.trackingNo)) return false
    if (f.dateFrom && o.createdAt < f.dateFrom) return false
    if (f.dateTo && o.createdAt > f.dateTo) return false
    return true
  })
}

interface InboundRowMenuItem {
  label: string
  onClick: () => void
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
}

function InboundRowMenu({
  label,
  icon,
  items,
}: {
  label: string
  icon?: ReactNode
  items: InboundRowMenuItem[]
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const rect = btnRef.current?.getBoundingClientRect()
      if (!rect) return
      const menuWidth = 132
      const menuHeight = items.length * 34 + 12
      const openUp = window.innerHeight - rect.bottom < menuHeight + 8 && rect.top > menuHeight + 8
      setPos({
        top: openUp ? rect.top - menuHeight - 4 : rect.bottom + 4,
        left: Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8)),
      })
    }
    updatePosition()
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onScroll = () => setOpen(false)
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [open, items.length])

  if (items.length === 0) return null
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-lg bg-white px-2 py-1 text-[11px] font-medium text-text-primary shadow-xs ring-1 ring-border transition-all hover:bg-surface-muted active:scale-[0.98]"
      >
        {icon}{label}<ChevronDown className="h-3 w-3" />
      </button>
      {open && pos && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{ position: 'fixed', top: pos.top, left: pos.left, width: 132 }}
          className="z-50 rounded-lg border border-border-light bg-white py-1 shadow-lg"
        >
          {items.map(item => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => { setOpen(false); item.onClick() }}
              className={`flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs disabled:opacity-40 ${
                item.danger
                  ? 'text-red-600 hover:bg-red-50'
                  : 'text-text-secondary hover:bg-surface-muted hover:text-text-primary'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  )
}

export default function InboundRecords() {
  const navigate = useNavigate()
  const dataScope = useDataScope()
  const { role, can } = useRole()
  const canWrite = can('inbound:write')
  const inboundOrders = useInboundOrders()
  const products = useProducts()
  const scopedInbound = useMemo(() => dataScope.scopeInbound(inboundOrders), [dataScope, inboundOrders])
  const [searchParams, setSearchParams] = useSearchParams()
  const locationQuery = searchParams.toString()
  const { tab, filters: applied } = useMemo(() => readInboundListLocation(new URLSearchParams(locationQuery)), [locationQuery])
  const [advancedOpen, setAdvancedOpen] = useState(!!(applied.trackingNo || applied.dateFrom || applied.dateTo || applied.inboundType !== 'all'))
  const [draft, setDraft] = useState<InboundFilters>(applied)
  const setTab = (next: string) => setSearchParams(inboundListParams(next, applied))
  const setApplied = (next: InboundFilters) => setSearchParams(inboundListParams(tab, next))
  const detailQuery = inboundListParams(tab, applied).toString()
  const detailUrl = (id: string) => `/inbound/records/${encodeURIComponent(id)}${detailQuery ? '?' + detailQuery : ''}`
  const [detail, setDetail] = useState<InboundOrder | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  useEffect(() => {
    setDraft(applied); setSelected(new Set()); setPage(1)
    if (applied.trackingNo || applied.dateFrom || applied.dateTo || applied.inboundType !== 'all') setAdvancedOpen(true)
  }, [applied])
  useEffect(() => {
    setPage(1)
  }, [tab])
  const [voiding, setVoiding] = useState(false)
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [importFeedback, setImportFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const sessionScope = authSessionScope()
  const listScope = JSON.stringify([sessionScope, dataScope.bindingCustomerId])
  const confirmation = useInboundConfirmation(JSON.stringify([listScope, canWrite]))
  const view = useAsyncViewScope(listScope)
  const captureView = () => { const valid = view.capture(); return () => valid() && authSessionScope() === sessionScope }
  useEffect(() => {
    setDetail(null); setSelected(new Set()); setPage(1); setSyncing(false); setVoiding(false)
    setWithdrawingId(null); setImporting(false); setImportFeedback(null)
  }, [listScope])

  const handleDownloadReceivingList = (order: InboundOrder) => {
    try {
      downloadInboundReceivingList(order, products)
      notifySuccess('已下载入库清单')
    } catch (error) {
      notifyIfUserError(error, '下载入库清单失败')
    }
  }

  const handleDownloadLabel = async (order: InboundOrder, kind: InboundLabelKind) => {
    const currentView = captureView()
    try {
      const customerCode = dataScope.getCustomerCode(order.customerId)
      const targetOrder = kind === 'SKU 标签'
        ? {
            ...order,
            skuHint: getCustomerSkuDisplay({ internalSku: order.skuHint ?? '' }, customerCode),
            lineItems: order.lineItems?.map(line => {
              const product = products.find(p => p.internalSku === line.sku && p.customerId === order.customerId)
              return { ...line, sku: getCustomerSkuDisplay(product ?? { internalSku: line.sku }, customerCode) }
            }),
          }
        : order
      await downloadInboundLabelHtml(targetOrder, kind)
      if (!currentView()) return
      notifySuccess(kind === '箱唛' ? '已下载 100×100mm 箱唛 PDF' : '已下载 50×30mm SKU 标签 PDF')
    } catch (error) {
      if (currentView()) notifyIfUserError(error, `下载${kind}失败`)
    }
  }

  const handleWithdraw = async (order: InboundOrder) => {
    const currentView = captureView()
    if (!canWrite) { notifyError('当前账号只有入库查看权限，不能修改单据'); return }
    if (!(await confirmation.confirm(`确认撤回入库单 ${order.inboundNo}？仓库将停止收货，之后可在草稿中修改并重新提交。`, '确认撤回'))) return
    if (!currentView()) return
    setWithdrawingId(order.id)
    try {
      const result = await withdrawInboundOrder(order)
      if (!currentView()) return
      if (!result.ok) notifyError(result.error)
      else {
        setDetail(current => current?.id === order.id ? result.order : current)
        if (result.warning) notifyInfo(result.warning)
        else notifySuccess('已撤回为草稿，可修改后重新提交')
      }
    } catch (error) {
      if (currentView()) notifyIfUserError(error, '撤回失败')
    } finally {
      if (currentView()) setWithdrawingId(null)
    }
  }

  const syncFromErp = async () => {
    const currentView = captureView()
    const customerId = getCustomerIdForRole(role)
    if (!customerId) {
      notifyError('请切换到客户角色后再同步')
      return
    }
    setSyncing(true)
    try {
      const n = await refreshInboundsFromErp(customerId, currentView)
      if (!currentView()) return
      notifySuccess(`已从 ERP 同步 ${n} 条入库单状态`)
    } catch (err) {
      if (currentView()) notifyError(userFacingError(err instanceof Error ? err.message : String(err)))
    } finally {
      if (currentView()) setSyncing(false)
    }
  }

  const filtered = useMemo(() => {
    let list = scopedInbound
    list = filterByTab(list, tab)
    list = applyInboundFilters(list, applied, !dataScope.isAdmin)
    return list
  }, [tab, applied, scopedInbound, dataScope.isAdmin, products])

  const tabCounts = useMemo(() => Object.fromEntries(
    statusTabs.map(t => [t.id, filterByTab(scopedInbound, t.id).length]),
  ), [scopedInbound])

  const setDraftField = <K extends keyof InboundFilters>(key: K, value: InboundFilters[K]) => {
    setDraft(prev => ({ ...prev, [key]: value }))
  }

  const handleBulkImport = async () => {
    const currentView = captureView()
    if (!canWrite) { notifyError('当前账号只有入库查看权限，不能导入预约单'); return }
    if (importing) return
    const customerId = dataScope.bindingCustomerId
    const customerCode = dataScope.getCustomerCode(customerId ?? undefined)
    if (!customerId || !customerCode || customerCode === '—') {
      setImportFeedback({ kind: 'err', text: '请先选择导入客户，再导入入库预约单' })
      return
    }
    setImporting(true)
    setImportFeedback(null)
    let savingImported = false
    try {
      const assertAccess = captureInboundWriteAccess()
      const assertWrite = () => { assertAccess(); if (!currentView()) throw new Error('原导入页面已离开，请返回当前客户重新读取文件') }
      const { data, errors } = await importCsvFile(INBOUND_ORDER_COLUMNS, parseInboundOrders)
      assertWrite()
      if (errors.length > 0) {
        setImportFeedback({ kind: 'err', text: `导入失败：\n${errors.slice(0, 8).join('\n')}${errors.length > 8 ? `\n…共 ${errors.length} 条` : ''}` })
        return
      }
      if (data.length === 0) {
        setImportFeedback({ kind: 'err', text: '未解析到有效预约单，请使用最新模板' })
        return
      }

      const orders = buildImportedInboundDrafts(data, {
        customerId, customerCode, existingNos: getInboundOrdersSnapshot().map(order => order.inboundNo),
      })
      savingImported = true
      // The store must still roll back a failed same-account save after this view leaves.
      // Only account/permission changes invalidate its data rollback.
      await addInboundOrdersOrThrow(orders, assertAccess)
      if (!currentView()) return
      setImportFeedback({ kind: 'ok', text: `已保存 ${orders.length} 张入库预约单（草稿），可在草稿列表继续编辑并提交` })
      setTab('draft')
    } catch (err) {
      if (!currentView()) return
      if (err === 'cancelled' || (err instanceof Error && err.message === 'cancelled')) return
      const result = inboundMutationFailure(err)
      setImportFeedback({ kind: 'err', text: savingImported && result.uncertain
        ? '导入结果暂无法确认，请先点击“立即刷新”核对记录，请勿重复导入。' + userFacingError(err)
        : `导入未完成：${result.error}` })
    } finally {
      if (currentView()) setImporting(false)
    }
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const paged = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, safePage, pageSize])

  const allVisibleSelected = paged.length > 0 && paged.every(o => selected.has(o.id))
  const selectedOrders = filtered.filter(o => selected.has(o.id))

  const toggleAll = () => {
    setSelected(prev => {
      const next = new Set(prev)
      if (paged.every(o => next.has(o.id))) {
        for (const o of paged) next.delete(o.id)
      } else {
        for (const o of paged) next.add(o.id)
      }
      return next
    })
  }

  const toggleOne = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const handleExportSelected = () => {
    if (selectedOrders.length === 0) {
      notifyInfo('请先勾选要导出的入库单')
      return
    }
    exportInboundOrders(selectedOrders)
  }

  const confirmVoid = (orders: InboundOrder[]) => {
    const labels = orders.map(o => o.inboundNo).slice(0, 8).join('、')
    const more = orders.length > 8 ? ` 等 ${orders.length} 张` : ''
    return confirmation.confirm(`确认作废入库单 ${labels}${more}？作废后仓库不再收货，可在详情中确认后重新下单。`, '确认作废')
  }

  const handleVoidOrders = async (orders: InboundOrder[]) => {
    const currentView = captureView()
    if (!canWrite) { notifyError('当前账号只有入库查看权限，不能修改单据'); return }
    const targets = orders.filter(o => canVoidInboundOrder(o.status))
    if (targets.length === 0) {
      notifyInfo('选中的入库单均不可作废（仅草稿或在途可作废）')
      return
    }
    if (!(await confirmVoid(targets)) || !currentView()) return
    setVoiding(true)
    const completed: InboundOrder[] = []
    const warnings: string[] = []
    try {
      for (const order of targets) {
        if (!currentView()) return
        const result = await voidInboundOrder(order)
        if (!currentView()) return
        if (!result.ok) {
          notifyError(`${completed.length ? `已作废 ${completed.length} 张；` : ''}${order.inboundNo}：${result.error}`)
          return
        }
        completed.push(result.order)
        if (result.warning) warnings.push(result.warning)
      }
      if (warnings.length) notifyInfo(warnings.join('\n'))
      else notifySuccess(targets.length === 1 ? `入库单 ${targets[0].inboundNo} 已作废` : `已作废 ${targets.length} 张入库单`)
    } catch (error) {
      if (currentView()) notifyIfUserError(error, `作废未全部完成，已完成 ${completed.length} 张`)
    } finally {
      if (!currentView()) return
      setSelected(prev => {
        const next = new Set(prev)
        for (const order of completed) next.delete(order.id)
        return next
      })
      setDetail(current => current && completed.some(order => order.id === current.id) ? null : current)
      setVoiding(false)
    }
  }

  return (
    <div className="mx-auto w-full max-w-none">
      {confirmation.dialog}
      <PageHeader
        title="入库记录"
        desc={dataScope.isAdmin ? '全平台入库单，可按客户筛选' : '查看预约入库草稿，跟踪已提交单据的在途、收货与上架进度'}
        action={
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" disabled={syncing} onClick={() => void syncFromErp()}>
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? '刷新中…' : '立即刷新'}
            </Button>
            <DropdownBtn label={importing ? '导入中…' : '导入/导出'} disabled={importing} items={[
              ...(canWrite ? [{ label: '批量导入预约单', onClick: () => void handleBulkImport() }] : []),
              { label: '导出列表', onClick: () => exportInboundOrders(filtered) },
              { label: '导出选中', onClick: handleExportSelected },
              { label: '下载导入模板', onClick: downloadInboundOrderTemplate },
            ]} />
          </div>
        }
      />

      {importFeedback && <p role={importFeedback.kind === 'err' ? 'alert' : 'status'}
        className={`mb-4 whitespace-pre-wrap rounded-lg px-4 py-3 text-sm ${importFeedback.kind === 'err' ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-800'}`}>
        {importFeedback.text}
      </p>}

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatCard label="草稿" value={tabCounts.draft} sub="未提交的预约单" />
        <StatCard label="在途" value={tabCounts.on_the_way} sub="货物发往海外仓" />
        <StatCard label="收货上架" value={tabCounts.shelved} sub="海外仓收货与上架进度" />
        <StatCard label="异常" value={tabCounts.exception} alert={tabCounts.exception > 0} />
        <StatCard label="作废" value={tabCounts.voided} sub="已取消，可重新下单" />
      </div>

      <div className="mb-4 overflow-x-auto">
        <Tabs
          tabs={statusTabs.map(t => ({
            id: t.id,
            label: t.label,
            count: tabCounts[t.id as keyof typeof tabCounts],
          }))}
          active={tab}
          onChange={setTab}
        />
      </div>

      <InboundRecovery orders={scopedInbound} />
      <InboundSaveRecovery customerId={dataScope.bindingCustomerId || undefined} />
      <Card className="mb-4 p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {dataScope.isAdmin && <AdminCustomerFilter scope={dataScope} />}
          <SearchField label="预约单号" value={draft.inboundNo} onChange={v => setDraftField('inboundNo', v)} mode={draft.inboundNoMode} onModeChange={v => setDraftField('inboundNoMode', v)} />
          <SearchField label="参考号" value={draft.referenceNo} onChange={v => setDraftField('referenceNo', v)} mode={draft.referenceNoMode} onModeChange={v => setDraftField('referenceNoMode', v)} />
          <SearchField label="SKU" value={draft.sku} onChange={v => setDraftField('sku', v)} mode={draft.skuMode} onModeChange={v => setDraftField('skuMode', v)} />
          <Select label="目的仓库" value={draft.warehouse} onChange={v => setDraftField('warehouse', v)} options={warehouseFilterOptions()} />
        </div>
        <div className="mt-3 flex items-center justify-between border-t border-border-light pt-3">
          <button type="button" onClick={() => setAdvancedOpen(v => !v)} className="text-xs font-medium text-primary-600 hover:underline">
            {advancedOpen ? '收起高级搜索' : '高级搜索'}
          </button>
          <FilterActions
            onQuery={() => setApplied({ ...draft })}
            onReset={() => { setDraft(defaultFilters); setApplied(defaultFilters) }}
          />
        </div>
        {advancedOpen && (
          <div className="mt-3 grid gap-3 border-t border-border-light pt-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-text-muted">物流单号</label>
              <input value={draft.trackingNo} onChange={e => setDraftField('trackingNo', e.target.value)} className={inputCls} />
            </div>
            <Select label="入库类型" value={draft.inboundType} onChange={v => setDraftField('inboundType', v)} options={[
              { value: 'all', label: '全部' },
              ...CUSTOMER_INBOUND_TYPES.map(type => ({ value: type, label: type })),
            ]} />
            <div>
              <label className="mb-1 block text-[11px] font-medium text-text-muted">创建日期从</label>
              <input type="date" value={draft.dateFrom} onChange={e => setDraftField('dateFrom', e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-text-muted">创建日期至</label>
              <input type="date" value={draft.dateTo} onChange={e => setDraftField('dateTo', e.target.value)} className={inputCls} />
            </div>
          </div>
        )}
      </Card>

      <Card className="overflow-hidden">
        {selectedOrders.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-light bg-surface-muted/60 px-4 py-2.5">
            <p className="text-xs text-text-secondary">已选 {selectedOrders.length} 张入库单</p>
            <div className="flex gap-2">
              <Button variant="secondary" size="sm" onClick={handleExportSelected}>导出选中</Button>
              {canWrite && <Button
                variant="danger-outline"
                size="sm"
                disabled={!canWrite || voiding || selectedOrders.every(o => !canVoidInboundOrder(o.status))}
                onClick={() => void handleVoidOrders(selectedOrders)}
              >
                {voiding ? '作废中…' : '作废选中'}
              </Button>}
            </div>
          </div>
        )}
        <Table className="[&_th]:px-2.5 [&_th]:py-2.5 [&_td]:px-2.5 [&_td]:py-2.5">
          <thead className="table-head">
            <tr>
              <th className="w-9">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleAll}
                  className="rounded border-border"
                  aria-label="全选入库单"
                />
              </th>
              <th>预约单号</th>
              {dataScope.isAdmin && <th>客户代码</th>}
              <th>目的仓</th>
              <th>入库类型</th>
              <th>交货方式</th>
              <th>库存来源</th>
              <th>预计到货</th>
              <th>跟踪号</th>
              <th>箱数</th>
              <th>总数量</th>
              <th>实收/应收</th>
              <th>状态</th>
              <th>创建日期</th>
              <th className="sticky right-0 z-20 border-l border-border-light bg-surface-muted whitespace-nowrap shadow-[-4px_0_8px_-4px_rgba(15,23,42,0.08)]">操作</th>
            </tr>
          </thead>
          <tbody className="table-body">
            {paged.map(o => (
              <tr key={o.id} className="table-row group">
                <td className="table-cell">
                  <input
                    type="checkbox"
                    checked={selected.has(o.id)}
                    onChange={() => toggleOne(o.id)}
                    className="rounded border-border"
                    aria-label={`选择 ${o.inboundNo}`}
                  />
                </td>
                <td className="table-cell whitespace-nowrap">
                  <Link to={detailUrl(o.id)} className="hover:underline" aria-label={`查看 ${o.inboundNo} 详情`}>
                    <MonoCode>{o.inboundNo}</MonoCode>
                  </Link>
                </td>
                <AdminCustomerCell customerId={o.customerId} scope={dataScope} />
                <td className="table-cell whitespace-nowrap text-xs">{warehouseLabel(o.warehouse)}</td>
                <td className="table-cell whitespace-nowrap text-xs">{dataScope.isAdmin ? o.inboundType : customerInboundTypeLabel(o.inboundType)}</td>
                <td className="table-cell whitespace-nowrap text-xs">{DELIVERY_METHOD_LABELS[o.deliveryMethod]}</td>
                <td className="table-cell whitespace-nowrap">
                  <span className={`text-[11px] font-semibold ${!dataScope.isAdmin || o.stockSource === 'owned' ? 'text-emerald-700' : 'text-violet-700'}`}>
                    {dataScope.isAdmin ? STOCK_SOURCE_LABELS[o.stockSource] : customerInboundStockLabel(o.stockSource)}
                  </span>
                </td>
                <td className="table-cell whitespace-nowrap text-[11px] text-text-secondary">{o.eta ?? '—'}</td>
                <td className="table-cell max-w-[140px] truncate text-xs text-text-secondary" title={o.trackingNo ?? undefined}>{o.trackingNo ?? '—'}</td>
                <td className="table-cell whitespace-nowrap text-xs">{o.boxCount}</td>
                <td className="table-cell whitespace-nowrap text-xs font-semibold">{o.totalQty}</td>
                <td className="table-cell whitespace-nowrap text-xs"><span className="font-semibold">{o.receivedQty}</span><span className="text-text-muted"> / {o.totalQty}</span></td>
                <td className="table-cell whitespace-nowrap"><InboundReceiptStatus order={o} /></td>
                <td className="table-cell whitespace-nowrap text-[11px] text-text-muted">{o.createdAt}</td>
                <td className="table-cell sticky right-0 z-10 border-l border-border-light bg-white align-middle shadow-[-4px_0_8px_-4px_rgba(15,23,42,0.08)] group-hover:bg-primary-50">
                  <div className="flex flex-nowrap items-center gap-1">
                    {o.status !== 'voided' && (
                      <InboundRowMenu
                        label="下载标签"
                        icon={<Download className="h-3 w-3" />}
                        items={[
                          ...(!['draft', 'voided'].includes(o.status)
                            ? [{ label: '入库清单', icon: <Download className="h-3 w-3 shrink-0" />, onClick: () => handleDownloadReceivingList(o) }]
                            : []),
                          ...INBOUND_DOWNLOAD_ITEMS.map(kind => ({
                            label: kind,
                            icon: <Download className="h-3 w-3 shrink-0" />,
                            onClick: () => void handleDownloadLabel(o, kind as InboundLabelKind),
                          })),
                        ]}
                      />
                    )}
                    {canWrite && (
                      <InboundRowMenu
                        label="更多操作"
                        items={[
                          ...(canEditInboundOrder(o.status)
                            ? [{ label: o.status === 'draft' ? '编辑' : '修改', onClick: () => navigate(`/inbound?edit=${encodeURIComponent(o.id)}`) }]
                            : []),
                          ...(o.status === 'on_the_way'
                            ? [{ label: withdrawingId === o.id ? '撤回中…' : '撤回为草稿', disabled: withdrawingId === o.id, onClick: () => void handleWithdraw(o) }]
                            : []),
                          ...(canVoidInboundOrder(o.status)
                            ? [{ label: voiding ? '作废中…' : '作废', danger: true, disabled: voiding, onClick: () => void handleVoidOrders([o]) }]
                            : []),
                        ]}
                      />
                    )}
                    {canWrite && canReorderInboundOrder(o.status) && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="whitespace-nowrap px-2 py-1 text-[11px]"
                        onClick={() => setDetail(o)}
                      >
                        重新下单
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
        <TableFooter
          total={filtered.length}
          page={safePage}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={s => { setPageSize(s); setPage(1) }}
        />
      </Card>

      <InboundDetailDrawer
        order={detail}
        onClose={() => setDetail(null)}
        onOrderChanged={next => setDetail(next ?? null)}
      />
    </div>
  )
}
