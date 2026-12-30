
import { userFacingError } from '../utils/userFacingError'
import { displaySku } from '../data/skuDisplay'
import { useEffect, useRef, useState, useMemo } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Download, RefreshCw, ListOrdered } from 'lucide-react'
import {
  Button, PageHeader, Select, Badge, MonoCode, Card, StatCard, Table, TableFooter, FilterChip, Drawer,
} from '../components/ui'
import ProductImage from '../components/ui/ProductImage'
import {
  SearchField, FilterActions, inputCls, matchText, type SearchMode,
} from '../components/ui/filters'
import {
  getInventoryStatus, statusLabels, STOCK_SOURCE_LABELS,
  warehouseFilterOptions, warehouseLabel,
} from '../data/mockData'
import { refreshInventoryFromErp, useInventoryItems } from '../data/inventoryStore'
import { useReturnOrders } from '../data/entityStore'
import { returnQtyForSku } from '../data/returnQty'
import { useOutboundOrders } from '../data/outboundStore'
import { loadSkuOutboundLogs, type SkuOutboundLogRow } from '../data/inventoryOutboundLogs'
import { useDataScope } from '../auth/useDataScope'
import { getCustomerCode } from '../data/dataScope'
import { notifyError, notifySuccess } from '../utils/userNotify'
import { AdminCustomerFilter } from '../components/admin/AdminCustomerFilter'
import { exportInventoryCsv } from '../data/listExport'
import { findProductByCode } from '../data/platformBindingUtils'
import { calcSkuVolumeM3 } from '../data/feeTemplates'
import { useRole } from '../auth/RoleContext'
import { canReadData } from '../data/readAccess'
import { authSessionScope, getStoredAuthSession } from '../api/client'

interface InvFilters {
  sku: string
  skuMode: SearchMode
  customCode: string
  customCodeMode: SearchMode
  productName: string
  productNameMode: SearchMode
  ean: string
  warehouse: string
  qtyType: string
  qtyMin: string
  qtyMax: string
}

const defaultFilters: InvFilters = {
  sku: '', skuMode: 'exact',
  customCode: '', customCodeMode: 'fuzzy',
  productName: '', productNameMode: 'fuzzy',
  ean: '', warehouse: 'all', qtyType: 'available',
  qtyMin: '', qtyMax: '',
}

const inventoryFilterKeys = Object.keys(defaultFilters) as (keyof InvFilters)[]
const inventoryTabs = ['all', 'catalogHoldings', 'low', 'out', 'locked']

function incomingQty(item: { inTransit: number; pendingShelving: number }) {
  return item.inTransit + item.pendingShelving
}

function lockedOutboundQty(item: { locked?: number; pendingOutbound?: number }) {
  return (item.locked ?? 0) + (item.pendingOutbound ?? 0)
}

function getMeasuredVolume(sku: string) {
  const prod = findProductByCode(sku)
  if (!prod) return null
  const volumeM3 = calcSkuVolumeM3(
    { lengthCm: prod.lengthCm, widthCm: prod.widthCm, heightCm: prod.heightCm, weightKg: prod.weightKg },
    1,
  )
  return {
    volumeM3,
    dims: `${prod.lengthCm}×${prod.widthCm}×${prod.heightCm} cm`,
  }
}

function getQtyByType(item: ReturnType<typeof useInventoryItems>[0], type: string) {
  switch (type) {
    case 'available': return item.available
    case 'locked':
    case 'pendingOutbound': return lockedOutboundQty(item)
    case 'pendingShelving':
    case 'inTransit': return incomingQty(item)
    case 'defective': return item.defective
    case 'shipped': return item.shipped
    default: return item.available
  }
}

function applyInvFilters(list: ReturnType<typeof useInventoryItems>, f: InvFilters) {
  return list.filter(i => {
    if (f.warehouse !== 'all' && i.warehouse !== f.warehouse) return false
    if (!matchText(i.sku, f.sku, f.skuMode)) return false
    if (!matchText(i.customCode ?? '', f.customCode, f.customCodeMode)) return false
    if (!matchText(i.name, f.productName, f.productNameMode)) return false
    if (f.ean && !(i.ean ?? '').includes(f.ean)) return false
    const qty = getQtyByType(i, f.qtyType)
    if (f.qtyMin && qty < parseFloat(f.qtyMin)) return false
    if (f.qtyMax && qty > parseFloat(f.qtyMax)) return false
    return true
  })
}

export default function InventoryPage() {
  const identity = useRole()
  const canReadOutbounds = canReadData(identity, 'outboundOrders')
  const scope = identity.user ? authSessionScope({ token: identity.authToken, user: identity.user }) : ''
  const dataScope = useDataScope()
  const drawerScope = useRef('')
  drawerScope.current = JSON.stringify([scope, dataScope.bindingCustomerId])
  const allInventory = useInventoryItems()
  const returnOrders = useReturnOrders()
  const allOutbound = useOutboundOrders()
  const scopedInventory = useMemo(() => dataScope.scope(allInventory), [dataScope, allInventory])
  const scopedOutbound = useMemo(() => dataScope.scopeOutbound(allOutbound), [dataScope, allOutbound])
  const [searchParams, setSearchParams] = useSearchParams()
  const source = searchParams.get('source')
  const poolTab = source === 'owned' || source === 'catalog' ? source : 'all'
  const requestedTab = searchParams.get('tab') ?? 'all'
  const tab = inventoryTabs.includes(requestedTab) ? requestedTab : 'all'
  const filterQuery = JSON.stringify(inventoryFilterKeys.map(key => searchParams.get(key)))
  const applied = useMemo(() => {
    const filters = { ...defaultFilters }
    const values: (string | null)[] = JSON.parse(filterQuery)
    inventoryFilterKeys.forEach((key, index) => {
      const value = values[index]
      if (value === null) return
      if (key === 'skuMode' || key === 'customCodeMode' || key === 'productNameMode') {
        if (value === 'exact' || value === 'fuzzy') filters[key] = value
      } else if (key === 'qtyType' && value === 'pendingOutbound') {
        filters[key] = 'locked'
      } else filters[key] = value
    })
    return filters
  }, [filterQuery])
  const [filtersOpen, setFiltersOpen] = useState(true)
  const [draft, setDraft] = useState<InvFilters>(applied)
  useEffect(() => { setDraft(applied) }, [applied])
  const changeTab = (key: 'source' | 'tab', value: string) => {
    const next = new URLSearchParams(searchParams)
    if (value === 'all') next.delete(key)
    else next.set(key, value)
    setSearchParams(next, { replace: true })
  }
  const applyFilters = (filters: InvFilters) => {
    const next = new URLSearchParams(searchParams)
    for (const key of inventoryFilterKeys) {
      if (filters[key] === defaultFilters[key]) next.delete(key)
      else next.set(key, filters[key])
    }
    setSearchParams(next, { replace: true })
  }
  const [refresh, setRefresh] = useState<{ scope: string; pending: boolean; error?: string }>()
  const refreshScope = drawerScope.current
  const syncing = refresh?.scope === refreshScope && refresh.pending
  const refreshError = refresh?.scope === refreshScope ? refresh.error : undefined
  const [outboundDrawerOpen, setOutboundDrawerOpen] = useState(false)
  const [outboundDrawerSku, setOutboundDrawerSku] = useState('')
  const [outboundDrawerLoading, setOutboundDrawerLoading] = useState(false)
  const [outboundDrawerRows, setOutboundDrawerRows] = useState<SkuOutboundLogRow[]>([])
  const [outboundDrawerHint, setOutboundDrawerHint] = useState('')
  const [outboundDrawerFailed, setOutboundDrawerFailed] = useState(false)
  const outboundRead = useRef(0)
  const closeOutboundDrawer = () => {
    outboundRead.current++
    setOutboundDrawerOpen(false)
  }
  useEffect(() => {
    closeOutboundDrawer()
    setOutboundDrawerRows([])
    setOutboundDrawerHint('')
    return () => { outboundRead.current++ }
  }, [scope, dataScope.bindingCustomerId])

  const resolveCustomerCode = () => {
    if (dataScope.isAdmin) {
      if (dataScope.customerFilter === 'all') return null
      return dataScope.getCustomerCode(dataScope.customerFilter)
    }
    return dataScope.activeCustomerId ? dataScope.getCustomerCode(dataScope.activeCustomerId) : null
  }

  const openSkuOutboundLogs = async (sku: string) => {
    const current = getStoredAuthSession()
    if (!current || !canReadData(current.user, 'outboundOrders')) { notifyError('当前账号没有读取出库记录的权限，请联系管理员核对'); return }
    const owner = authSessionScope(current)
    const readScope = drawerScope.current
    const request = ++outboundRead.current
    const isCurrent = () => request === outboundRead.current && owner === authSessionScope() && readScope === drawerScope.current
    setOutboundDrawerSku(sku)
    setOutboundDrawerOpen(true)
    setOutboundDrawerLoading(true)
    setOutboundDrawerRows([])
    setOutboundDrawerHint('')
    setOutboundDrawerFailed(false)
    try {
      const result = await loadSkuOutboundLogs(resolveCustomerCode(), sku, scopedOutbound)
      if (!isCurrent()) return
      setOutboundDrawerRows(result.items)
      if (result.needCustomer) {
        setOutboundDrawerHint('管理员请先选择客户，以查询 ERP 同步的出库单；当前仅显示 OMS 本地记录。')
      } else if (result.erpUnavailable) {
        setOutboundDrawerHint(result.items.length
          ? 'ERP 出库单查询失败，当前仅显示 OMS 本地记录。'
          : 'ERP 出库单查询失败，请重新查询。')
        setOutboundDrawerFailed(true)
      } else if (result.hasMore) {
        setOutboundDrawerHint('ERP 明细仅显示最近 100 张匹配出库单。更多记录请前往出库记录，按 SKU 查询。')
      } else if (!result.items.length) {
        setOutboundDrawerHint('该 SKU 暂无出库记录。')
      }
    } catch (err) {
      if (!isCurrent()) return
      setOutboundDrawerHint(userFacingError(err instanceof Error ? err.message : '加载出库记录失败'))
      setOutboundDrawerFailed(true)
    } finally {
      if (isCurrent()) setOutboundDrawerLoading(false)
    }
  }

  const syncFromErp = async () => {
    if (syncing) return
    const customerId = dataScope.bindingCustomerId
    const customerCode = getCustomerCode(customerId ?? undefined)
    if (!customerId || !customerCode || customerCode === '—') {
      notifyError('请先选择需要同步库存的客户')
      return
    }
    const request = { scope: refreshScope, pending: true }
    const isCurrent = () => scope === authSessionScope() && request.scope === drawerScope.current
    setRefresh(request)
    try {
      const n = await refreshInventoryFromErp(customerId, customerCode)
      if (isCurrent()) notifySuccess(`已从 ERP 同步 ${n} 条客户库存`)
      setRefresh(current => current === request ? undefined : current)
    } catch (err) {
      const error = userFacingError(err)
      setRefresh(current => current === request ? { scope: request.scope, pending: false, error } : current)
    }
  }

  const filtered = useMemo(() => {
    let list = applyInvFilters(scopedInventory, applied)
    if (poolTab !== 'all') list = list.filter(i => i.stockSource === poolTab)
    if (tab === 'catalogHoldings') list = list.filter(i => i.stockSource === 'catalog' && i.locked > 0)
    if (tab === 'low') list = list.filter(i => getInventoryStatus(i) === 'low')
    if (tab === 'out') list = list.filter(i => getInventoryStatus(i) === 'out')
    if (tab === 'locked') list = list.filter(i => lockedOutboundQty(i) > 0)
    return list
  }, [tab, applied, poolTab, scopedInventory])

  const ownedItems = scopedInventory.filter(i => i.stockSource === 'owned')
  const catalogItems = scopedInventory.filter(i => i.stockSource === 'catalog')
  const catalogHoldings = catalogItems.filter(i => i.locked > 0)
  const totalAvailable = scopedInventory.reduce((s, i) => s + i.available, 0)
  const ownedAvailable = ownedItems.reduce((s, i) => s + i.available, 0)
  const catalogHoldingQty = catalogItems.reduce((s, i) => s + i.locked, 0)
  const totalLocked = scopedInventory.reduce((s, i) => s + lockedOutboundQty(i), 0)
  const showCatalogHoldColumn = poolTab === 'catalog' || poolTab === 'all'

  const tabs = [
    { id: 'all', label: '全部', count: scopedInventory.length },
    { id: 'catalogHoldings', label: '货盘持有', count: catalogHoldings.length },
    { id: 'low', label: '低库存', count: scopedInventory.filter(i => getInventoryStatus(i) === 'low').length },
    { id: 'out', label: '缺货', count: scopedInventory.filter(i => getInventoryStatus(i) === 'out').length },
    { id: 'locked', label: '锁定 / 待出库', count: scopedInventory.filter(i => lockedOutboundQty(i) > 0).length },
  ]

  const setDraftField = <K extends keyof InvFilters>(key: K, value: InvFilters[K]) => {
    setDraft(prev => ({ ...prev, [key]: value }))
  }

  return (
    <div className="page-shell">
      <PageHeader
        title="库存查询"
        desc={dataScope.isAdmin ? '全平台库存总览，可按客户筛选' : undefined}
        action={
          <>
            <Button variant="secondary" size="sm" disabled={syncing || !!refreshError} onClick={() => exportInventoryCsv(filtered.map(item => ({ ...item, returnQty: returnQtyForSku(returnOrders, item) })))}>
              <Download className="h-3.5 w-3.5" /> 导出
            </Button>
            <Button variant="secondary" size="sm" disabled={syncing} onClick={() => void syncFromErp()}>
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? '刷新中…' : '立即刷新'}
            </Button>
          </>
        }
      />
      {refreshError && <p role="alert" className="mb-3 rounded bg-amber-50 p-3 text-sm text-amber-900">{refreshError} 请点击「立即刷新」重试，导出暂不可用。</p>}

      <div className="mb-3 flex flex-wrap gap-2">
        {([
          { id: 'all' as const, label: '全部库存', count: scopedInventory.length },
          { id: 'owned' as const, label: '自有库存', count: ownedItems.length },
          { id: 'catalog' as const, label: '货盘库存', count: catalogItems.length },
        ]).map(p => (
          <FilterChip key={p.id} active={poolTab === p.id} onClick={() => changeTab('source', p.id)}>
            {p.label} ({p.count})
          </FilterChip>
        ))}
      </div>
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatCard label="SKU 总数" value={scopedInventory.length} />
        <StatCard label="可用库存" value={totalAvailable.toLocaleString()} />
        <StatCard label="自有可用" value={ownedAvailable.toLocaleString()} sub={STOCK_SOURCE_LABELS.owned} />
        <StatCard label="货盘持有" value={catalogHoldingQty.toLocaleString()} sub="申购后可发" alert={catalogHoldingQty > 0} />
        <StatCard label="锁定 / 待出库" value={totalLocked.toLocaleString()} sub="出库占用" />
      </div>

      <Card className="mb-4 p-4">
        <div className="mb-3 flex items-center justify-between">
          <p className="text-sm font-semibold text-text-primary">筛选条件</p>
          <button type="button" onClick={() => setFiltersOpen(v => !v)} className="text-xs text-primary-600 hover:underline">
            {filtersOpen ? '收起' : '展开'}
          </button>
        </div>
        {filtersOpen && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {dataScope.isAdmin && <AdminCustomerFilter scope={dataScope} />}
              <SearchField label="SKU" value={draft.sku} onChange={v => setDraftField('sku', v)} mode={draft.skuMode} onModeChange={v => setDraftField('skuMode', v)} />
              <SearchField label="自定义编号" value={draft.customCode} onChange={v => setDraftField('customCode', v)} mode={draft.customCodeMode} onModeChange={v => setDraftField('customCodeMode', v)} />
              <SearchField label="产品名称" value={draft.productName} onChange={v => setDraftField('productName', v)} mode={draft.productNameMode} onModeChange={v => setDraftField('productNameMode', v)} />
              <div>
                <label className="mb-1 block text-[11px] font-medium text-text-muted">EAN / 条码</label>
                <input value={draft.ean} onChange={e => setDraftField('ean', e.target.value)} className={inputCls} />
              </div>
              <Select label="仓库" value={draft.warehouse} onChange={v => setDraftField('warehouse', v)} options={warehouseFilterOptions()} />
              <Select label="数量类型" value={draft.qtyType} onChange={v => setDraftField('qtyType', v)} options={[
                { value: 'available', label: '可用' },
                { value: 'locked', label: '锁定 / 待出库' },
                { value: 'defective', label: '不良品' },
                { value: 'inTransit', label: '在途' },
                { value: 'shipped', label: '已出库' },
              ]} />
              <div>
                <label className="mb-1 block text-[11px] font-medium text-text-muted">数量范围</label>
                <div className="flex items-center gap-1">
                  <input value={draft.qtyMin} onChange={e => setDraftField('qtyMin', e.target.value)} placeholder="最小" className={inputCls} />
                  <span className="text-text-muted">—</span>
                  <input value={draft.qtyMax} onChange={e => setDraftField('qtyMax', e.target.value)} placeholder="最大" className={inputCls} />
                </div>
              </div>
              <FilterActions
                onQuery={() => applyFilters(draft)}
                onReset={() => { setDraft(defaultFilters); applyFilters(defaultFilters) }}
              />
          </div>
        )}
      </Card>

      <div className="mb-4 flex flex-wrap gap-2">
        {tabs.map(t => (
          <FilterChip key={t.id} active={tab === t.id} onClick={() => changeTab('tab', t.id)} alert={t.id === 'out' && t.count > 0}>
            {t.label} ({t.count})
          </FilterChip>
        ))}
      </div>

      <Card className="overflow-hidden">
        <Table>
          <thead className="table-head">
            <tr>
              <th className="min-w-[220px] whitespace-nowrap">商品</th>
              <th className="whitespace-nowrap">实测体积</th>
              <th className="whitespace-nowrap">SKU</th>
              <th className="whitespace-nowrap">自定义编号</th>
              <th className="whitespace-nowrap">仓库</th>
              <th className="whitespace-nowrap">库存来源</th>
              {showCatalogHoldColumn && <th className="whitespace-nowrap text-right">货盘持有</th>}
              <th className="whitespace-nowrap text-right">可用</th>
              <th className="whitespace-nowrap text-right">锁定 / 待出库</th>
              <th className="whitespace-nowrap text-right">在途</th>
              <th className="whitespace-nowrap text-right">退件数</th>
              <th className="whitespace-nowrap text-right">不良品</th>
              <th className="whitespace-nowrap text-right">已出库</th>
              <th className="whitespace-nowrap">状态</th>
              <th className="table-ops whitespace-nowrap text-right">操作</th>
            </tr>
          </thead>
          <tbody className="table-body">
            {filtered.map(item => {
              const st = getInventoryStatus(item)
              const measured = getMeasuredVolume(item.sku)
              const returns = returnQtyForSku(returnOrders, item)
              const lockedQty = lockedOutboundQty(item)
              return (
                <tr key={item.id} className="table-row">
                  <td className="table-cell">
                    <div className="flex items-center gap-2.5">
                      <ProductImage src={item.image} className="h-10 w-10 shrink-0 rounded-lg" />
                      <div>
                        <p className="text-xs font-medium text-text-primary">{item.name}</p>
                        <p className="text-[10px] text-text-muted">{item.spec}</p>
                        {item.ean && <p className="text-[10px] text-text-muted">EAN: {item.ean}</p>}
                      </div>
                    </div>
                  </td>
                  <td className="table-cell text-xs">
                    {measured ? (
                      <>
                        <p className="font-medium text-text-primary">{measured.volumeM3.toFixed(4)} m³</p>
                        <p className="text-[10px] text-text-muted">{measured.dims}</p>
                      </>
                    ) : '—'}
                  </td>
                  <td className="table-cell"><MonoCode>{displaySku(item.sku, item.customerId)}</MonoCode></td>
                  <td className="table-cell text-xs">{item.customCode ? <MonoCode>{item.customCode}</MonoCode> : '—'}</td>
                  <td className="table-cell text-xs">{warehouseLabel(item.warehouse)}</td>
                  <td className="table-cell">
                    <span className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                      item.stockSource === 'owned' ? 'bg-emerald-50 text-emerald-700' : 'bg-violet-50 text-violet-700'
                    }`}>{STOCK_SOURCE_LABELS[item.stockSource]}</span>
                  </td>
                  {showCatalogHoldColumn && (
                    <td className="table-cell text-right font-semibold text-violet-700">
                      {item.stockSource === 'catalog'
                        ? (item.locked > 0 ? item.locked.toLocaleString() : '—')
                        : '—'}
                    </td>
                  )}
                  <td className={`table-cell text-right font-semibold ${st !== 'normal' ? (st === 'out' ? 'text-red-600' : 'text-amber-600') : ''}`}>
                    {item.stockSource === 'catalog' && item.locked > 0 && item.available === 0
                      ? <span className="text-text-muted">—</span>
                      : item.available.toLocaleString()}
                  </td>
                  <td className="table-cell text-right text-xs">{lockedQty > 0 ? <span className="font-medium text-amber-600">{lockedQty}</span> : '0'}</td>
                  <td className="table-cell text-right text-xs text-text-secondary">{incomingQty(item) > 0 ? incomingQty(item) : '—'}</td>
                  <td className="table-cell text-right text-xs">{returns > 0 ? returns : '—'}</td>
                  <td className="table-cell text-right text-xs">{item.defective > 0 ? <span className="text-red-600">{item.defective}</span> : '—'}</td>
                  <td className="table-cell text-right text-xs text-text-secondary">{item.shipped > 0 ? item.shipped : '—'}</td>
                  <td className="table-cell"><Badge status={st} label={statusLabels[st]} /></td>
                  <td className="table-cell text-right">
                    {canReadOutbounds ? <Button variant="ghost" size="sm" className="!px-2 !py-1" onClick={() => void openSkuOutboundLogs(item.sku)}>
                      <ListOrdered className="h-3.5 w-3.5" />
                      出库记录
                    </Button> : <span className="text-xs text-text-muted">仅库存查看</span>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </Table>
        <TableFooter total={filtered.length} />
      </Card>

      {canReadOutbounds && <Drawer
        open={outboundDrawerOpen}
        onClose={closeOutboundDrawer}
        title={`出库记录 · ${displaySku(outboundDrawerSku)}`}
        subtitle="查看包含该 SKU 的出库单及出库数量"
      >
        {outboundDrawerLoading ? (
          <p className="py-8 text-center text-sm text-text-muted">加载中…</p>
        ) : outboundDrawerRows.length === 0 ? (
          <p className="py-8 text-center text-sm text-text-muted">{outboundDrawerHint || '暂无出库记录'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border-light text-left text-text-muted">
                  <th className="py-2 pr-3 font-medium">出库单号</th>
                  <th className="py-2 pr-3 font-medium">数量</th>
                  <th className="py-2 pr-3 font-medium">状态</th>
                  <th className="py-2 pr-3 font-medium">参考号</th>
                  <th className="py-2 pr-3 font-medium">目的地</th>
                  <th className="py-2 pr-3 font-medium">创建日期</th>
                  <th className="py-2 font-medium">运单号</th>
                </tr>
              </thead>
              <tbody>
                {outboundDrawerRows.map(row => (
                  <tr key={row.outboundNo} className="border-b border-border-light/70">
                    <td className="py-2.5 pr-3">
                      <Link
                        to={`/outbound/records?orderNo=${encodeURIComponent(row.outboundNo)}&orderNoMode=exact`}
                        className="font-medium text-primary-600 hover:underline"
                        onClick={closeOutboundDrawer}
                      >
                        <MonoCode>{row.outboundNo}</MonoCode>
                      </Link>
                    </td>
                    <td className="py-2.5 pr-3 font-semibold text-text-primary">{row.qty}</td>
                    <td className="py-2.5 pr-3"><Badge status={row.status} label={row.statusLabel} /></td>
                    <td className="py-2.5 pr-3 text-text-secondary">{row.refNo || '—'}</td>
                    <td className="py-2.5 pr-3 text-text-secondary">{row.destination || '—'}</td>
                    <td className="py-2.5 pr-3 text-text-secondary">{row.createdAt || '—'}</td>
                    <td className="py-2.5 text-text-secondary">{row.trackingNo || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {outboundDrawerHint && outboundDrawerRows.length > 0 && (
          <p className="mt-4 text-xs text-amber-700">{outboundDrawerHint}</p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          {!outboundDrawerLoading && outboundDrawerFailed && (
            <Button variant="secondary" size="sm" onClick={() => void openSkuOutboundLogs(outboundDrawerSku)}>重新查询</Button>
          )}
          <Link to={`/outbound/records?sku=${encodeURIComponent(outboundDrawerSku)}&skuMode=exact`} onClick={closeOutboundDrawer}>
            <Button variant="secondary" size="sm">前往出库记录</Button>
          </Link>
        </div>
      </Drawer>}
    </div>
  )
}
