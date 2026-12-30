import NegativePurchasePanel from '../components/catalog/NegativePurchasePanel'
import { useEffect, useMemo, useRef, useState } from 'react'
import { userFacingError } from '../utils/userFacingError'
import { ClipboardList, ImageOff, RefreshCw, ShoppingCart, Trash2 } from 'lucide-react'
import { Badge, Button, Card, Drawer, MonoCode, PageHeader, SearchInput, Table, Tabs } from '../components/ui'
import ProductImage from '../components/ui/ProductImage'
import { formatCurrency } from '../data/mockData'
import {
  useProducts,
  useCatalogPurchases,
  purchaseCatalogProductViaErp,
  getPendingCatalogPurchases,
  endPendingCatalogPurchase,
  getCatalogAvailableQty,
  mergeErpCatalogIntoState,
  refreshInventoryFromErp,
} from '../data/inventoryStore'
import { getErpCatalog } from '../api/erp'
import { getErpBalance } from '../api/erp'
import { getCreditBalance, setCreditBalanceFromErp, useBilling } from '../data/billingStore'
import { useRole } from '../auth/RoleContext'
import { getCustomerCode, getCustomerIdForRole } from '../data/dataScope'
import { getCustomerSkuDisplay } from '../data/skuCode'
import type { CatalogPurchaseAttempt } from '../data/catalogPurchaseWorkflow'

interface CatalogCartLine {
  internalSku: string
  name: string
  spec: string
  price: number
  qty: number
  image: string
  maxAvailable: number
}

interface CheckoutLine extends CatalogCartLine {}

function CatalogProductImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [src])

  if (!src || failed) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-slate-100 text-slate-400">
        <ImageOff className="h-9 w-9" />
        <span className="text-xs">暂无商品图片</span>
      </div>
    )
  }

  return (
    <img
      src={src}
      alt={alt}
      onError={() => setFailed(true)}
      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
    />
  )
}

function lineTotal(line: { price: number; qty: number }) {
  return Math.round(line.price * line.qty * 100) / 100
}

export default function Catalog() {
  const { role, accounts, can } = useRole()
  const showCatalogMeta = role === 'catalog' || role === 'hybrid' || role === 'sys_admin'
  const showAllCustomers = role === 'sys_admin' && !getCustomerIdForRole(role)
  const customerId = getCustomerIdForRole(role)
  const customerCode = getCustomerCode(customerId ?? undefined)
  const billing = useBilling()
  const allProducts = useProducts()
  const allPurchases = useCatalogPurchases()
  const catalogProducts = allProducts.filter(p =>
    p.inCatalog && p.catalogVisibleOnOms === true && p.productStatus !== 'discarded',
  )
  const [search, setSearch] = useState('')
  const [tab, setTab] = useState('all')
  const [qtyMap, setQtyMap] = useState<Record<string, string>>({})
  const [cart, setCart] = useState<Record<string, CatalogCartLine>>({})
  const [cartOpen, setCartOpen] = useState(false)
  const [ordersOpen, setOrdersOpen] = useState(false)
  const [orderSearch, setOrderSearch] = useState('')
  const [checkoutOpen, setCheckoutOpen] = useState(false)
  const [checkoutLines, setCheckoutLines] = useState<CheckoutLine[]>([])
  const [checkoutSource, setCheckoutSource] = useState<'cart' | 'buy_now'>('buy_now')
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)
  const [busySku, setBusySku] = useState<string | null>(null)
  const [checkoutBusy, setCheckoutBusy] = useState(false)
  const checkoutBusyRef = useRef(false)
  const [checkoutError, setCheckoutError] = useState('')
  const [pendingPurchases, setPendingPurchases] = useState<CatalogPurchaseAttempt[]>([])
  const [purchaseStorageError, setPurchaseStorageError] = useState('')
  const loadPendingPurchases = () => {
    if (!customerId) { setPendingPurchases([]);return }
    try { setPendingPurchases(getPendingCatalogPurchases(customerId));setPurchaseStorageError('') }
    catch (error) { setPurchaseStorageError(userFacingError(error)) }
  }
  useEffect(() => { loadPendingPurchases() }, [customerId])
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const [syncedAt, setSyncedAt] = useState<string | null>(null)

  const cartCount = useMemo(
    () => Object.values(cart).reduce((sum, item) => sum + item.qty, 0),
    [cart],
  )

  const checkoutTotal = useMemo(
    () => checkoutLines.reduce((sum, line) => sum + lineTotal(line), 0),
    [checkoutLines],
  )

  const purchaseRows = useMemo(() => {
    let rows = customerId
      ? allPurchases.filter(p => p.customerId === customerId)
      : allPurchases
    const q = orderSearch.trim().toLowerCase()
    if (q) {
      rows = rows.filter(p =>
        p.purchaseNo.toLowerCase().includes(q)
        || p.sku.toLowerCase().includes(q)
        || p.productName.toLowerCase().includes(q),
      )
    }
    return rows
  }, [allPurchases, customerId, orderSearch])

  const purchaseCount = useMemo(
    () => (customerId
      ? allPurchases.filter(p => p.customerId === customerId).length
      : allPurchases.length),
    [allPurchases, customerId],
  )

  const getCustomerLabel = (id: string) =>
    accounts.find(a => a.id === id)?.code || getCustomerCode(id) || id

  const refreshFromErp = async () => {
    setLoadingCatalog(true)
    try {
      const catalog = await getErpCatalog()
      await mergeErpCatalogIntoState(catalog.items || [])
      setSyncedAt(catalog.syncedAt)
      if (can('catalog:write') && customerCode && customerCode !== '—') {
        const bal = await getErpBalance(customerCode)
        await setCreditBalanceFromErp(bal.balance, customerCode)
      }
      setMsg({
        type: 'ok',
        text: `已从 ERP 同步货盘 ${catalog.total} 个 SKU` +
          (customerCode && customerCode !== '—' ? ` · 客户 ${customerCode}` : ''),
      })
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
      noticeTimer.current = setTimeout(() => setMsg(null), 6000)
    } catch (err) {
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
      noticeTimer.current = null
      setMsg({ type: 'err', text: userFacingError(err) })
    } finally {
      setLoadingCatalog(false)
    }
  }

  useEffect(() => {
    void refreshFromErp()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerCode])

  const filtered = catalogProducts.filter(p => {
    const matchSearch = !search || p.name.includes(search) || p.internalSku.includes(search)
    const matchTab = tab === 'all' || p.category === tab
    return matchSearch && matchTab
  })
  const categories = useMemo(
    () => ['all', ...new Set(catalogProducts.map(p => p.category))],
    [catalogProducts],
  )

  const getQty = (internalSku: string) => {
    const raw = Number(qtyMap[internalSku] || 10)
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1
  }

  const buildLine = (internalSku: string, qty: number): CatalogCartLine | null => {
    const product = catalogProducts.find(p => p.internalSku === internalSku)
    if (!product) return null
    const maxAvailable = getCatalogAvailableQty(internalSku)
    if (maxAvailable <= 0) return null
    return {
      internalSku,
      name: product.name,
      spec: product.spec || '',
      price: product.price,
      qty: Math.min(Math.max(1, qty), maxAvailable),
      image: product.image,
      maxAvailable,
    }
  }

  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showMsg = (type: 'ok' | 'err', text: string) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = null
    setMsg({ type, text })
    if (type === 'ok') noticeTimer.current = setTimeout(() => setMsg(null), 6000)
  }
  useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current) }, [])

  const syncCatalogAfterPurchase = async () => {
    try {
      const catalog = await getErpCatalog()
      await mergeErpCatalogIntoState(catalog.items || [])
      setSyncedAt(catalog.syncedAt)
    } catch (error) {
      showMsg('err', `货盘目录刷新未完成，请点击“同步 ERP”后核对。${userFacingError(error)}`)
    }
  }

  const addToCart = (internalSku: string) => {
    const qty = getQty(internalSku)
    const line = buildLine(internalSku, qty)
    if (!line) {
      showMsg('err', '商品不可售或库存不足')
      return
    }
    setCart(prev => {
      const existing = prev[internalSku]
      const mergedQty = Math.min(
        (existing?.qty ?? 0) + qty,
        line.maxAvailable,
      )
      return {
        ...prev,
        [internalSku]: { ...line, qty: mergedQty },
      }
    })
    showMsg('ok', `已加入购物车 · ${line.name} × ${qty}`)
  }

  const openBuyNow = (internalSku: string) => {
    if (pendingPurchases.length || purchaseStorageError) { showMsg('err', '请先核对原采购，再发起新的购买');return }
    setCheckoutError('')
    const qty = getQty(internalSku)
    const line = buildLine(internalSku, qty)
    if (!line) {
      showMsg('err', '商品不可售或库存不足')
      return
    }
    setCheckoutLines([line])
    setCheckoutSource('buy_now')
    setCheckoutOpen(true)
  }

  const openCartCheckout = () => {
    if (pendingPurchases.length || purchaseStorageError) { showMsg('err', '请先核对原采购，再发起新的购买');return }
    setCheckoutError('')
    const lines = Object.values(cart)
    if (!lines.length) {
      showMsg('err', '购物车为空')
      return
    }
    setCheckoutLines(lines.map(l => ({ ...l })))
    setCheckoutSource('cart')
    setCheckoutOpen(true)
  }

  const updateCheckoutQty = (internalSku: string, qty: number) => {
    setCheckoutLines(prev => prev.map(line => {
      if (line.internalSku !== internalSku) return line
      const next = Math.min(Math.max(1, Math.floor(qty)), line.maxAvailable)
      return { ...line, qty: next }
    }))
  }

  const removeFromCart = (internalSku: string) => {
    setCart(prev => {
      const next = { ...prev }
      delete next[internalSku]
      return next
    })
  }

  const updateCartQty = (internalSku: string, qty: number) => {
    setCart(prev => {
      const item = prev[internalSku]
      if (!item) return prev
      const nextQty = Math.min(Math.max(1, Math.floor(qty)), item.maxAvailable)
      return { ...prev, [internalSku]: { ...item, qty: nextQty } }
    })
  }

  const refreshCheckoutQuotes = async () => {
    if (checkoutBusyRef.current || pendingPurchases.length) return
    checkoutBusyRef.current = true;setCheckoutBusy(true);setCheckoutError('')
    try {
      const catalog = await getErpCatalog();await mergeErpCatalogIntoState(catalog.items || [])
      setCheckoutLines(prev => prev.map(line => {
        const product = catalog.items.find(item => item.sku === line.internalSku)
        return product ? { ...line, price: product.price, maxAvailable: product.orderableOnOms && product.shareStatus !== 'stopped' ? product.remainingStockQty : 0 } : { ...line, maxAvailable: 0 }
      }))
      if (customerCode && customerCode !== '—') { const balance = await getErpBalance(customerCode);await setCreditBalanceFromErp(balance.balance, customerCode) }
    } catch (error) { setCheckoutError(`报价或余额读取失败，请重试后继续。${userFacingError(error)}`) }
    finally { checkoutBusyRef.current = false;setCheckoutBusy(false) }
  }

  const endChangedPurchase = (attempt: CatalogPurchaseAttempt) => {
    if (!customerId || checkoutBusyRef.current || !attempt.contentChanged) return
    try {
      endPendingCatalogPurchase(customerId, attempt.orderNo)
      setCheckoutError('已结束这次未能入账的采购。请先核对采购记录和余额；若没有扣款，可以重新确认清单。')
    } catch (error) { setCheckoutError(userFacingError(error)); return }
    loadPendingPurchases()
  }

  const resumePurchase = async (attempt: CatalogPurchaseAttempt) => {
    if (!customerId || checkoutBusyRef.current || attempt.contentChanged) return
    checkoutBusyRef.current = true;setCheckoutBusy(true);setCheckoutError('')
    try {
      const result = await purchaseCatalogProductViaErp(attempt.sku, attempt.quantity, customerId, attempt.unitPrice)
      if (!result.ok) { setCheckoutError(result.error);showMsg('err', result.error);return }
      if (checkoutSource === 'cart') removeFromCart(attempt.sku)
      setCheckoutLines(prev => prev.filter(line => line.internalSku !== attempt.sku))
      await syncCatalogAfterPurchase()
      await refreshInventoryFromErp(customerId, customerCode)
      showMsg('ok', '原采购已完成并核对，未重复扣款或增加持有')
    } catch (error) { setCheckoutError(`采购结果已返回，但列表刷新未完成，请同步ERP后核对。${userFacingError(error)}`) }
    finally { loadPendingPurchases();checkoutBusyRef.current = false;setCheckoutBusy(false) }
  }

  const confirmCheckout = async () => {
    if (!checkoutLines.length || checkoutBusyRef.current) return
    if (!customerId) { setCheckoutError('系统管理员不绑定客户身份，请使用已开通的客户账号申购');return }
    if (pendingPurchases.length || purchaseStorageError) { setCheckoutError('还有原采购待核对，请先使用原采购单继续核对，勿再次购买');return }
    checkoutBusyRef.current = true;setCheckoutBusy(true);setCheckoutError('')
    const purchased: string[] = [], purchasedSkus = new Set<string>(), errors: string[] = []
    try {
      for (const line of checkoutLines) {
        setBusySku(line.internalSku)
        const result = await purchaseCatalogProductViaErp(line.internalSku, line.qty, customerId, line.price)
        setBusySku(null)
        if (result.ok) { purchased.push(`${line.name} × ${line.qty}`);purchasedSkus.add(line.internalSku);if (checkoutSource === 'cart') removeFromCart(line.internalSku) }
        else { errors.push(`${line.name}：${result.error}`);if (result.uncertain) break }
      }
      setCheckoutLines(prev => prev.filter(line => !purchasedSkus.has(line.internalSku)))
      await syncCatalogAfterPurchase()
      try { await refreshInventoryFromErp(customerId, customerCode) } catch { errors.push('库存列表刷新未完成，请使用“同步ERP”重新核对；已购买商品不会再次提交') }
      if (errors.length) { setCheckoutError(errors.join('；'));showMsg('err', `${purchased.length ? `已成功${purchased.length}项；` : ''}${errors.join('；')}`) }
      else { setCheckoutOpen(false);if (checkoutSource === 'cart') setCartOpen(false);showMsg('ok', `申购成功 ${purchased.length} 项 · 余额 ¥${getCreditBalance().toFixed(2)} · ${purchased.join('；')}`) }
    } catch (error) { setCheckoutError(`采购结果尚待核对，请先继续核对原采购。${userFacingError(error)}`) }
    finally { loadPendingPurchases();setBusySku(null);checkoutBusyRef.current = false;setCheckoutBusy(false) }
  }

  return (
    <div className="page-shell">
      <PageHeader
        title="货盘选品"
        desc={`对接 ERP 货盘目录与申购 · 客户 ${customerCode}` +
          (syncedAt ? ` · 同步 ${new Date(syncedAt).toLocaleString()}` : '')}
        action={
          <div className="flex items-center gap-2">
            {(can('catalog:write') || can('billing:read')) && <span className="hidden text-xs text-text-muted sm:inline">
              ERP 余额 {formatCurrency(billing.creditBalance)}
            </span>}
            <Button size="sm" variant="secondary" className="relative" onClick={() => setOrdersOpen(true)}>
              <ClipboardList className="h-3.5 w-3.5" />
              订单管理
              {purchaseCount > 0 && (
                <span className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-slate-600 px-1 text-[10px] font-bold text-white">
                  {purchaseCount > 99 ? '99+' : purchaseCount}
                </span>
              )}
            </Button>
            <Button size="sm" variant="secondary" className="relative" onClick={() => setCartOpen(true)}>
              <ShoppingCart className="h-3.5 w-3.5" />
              购物车
              {cartCount > 0 && (
                <span className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary-600 px-1 text-[10px] font-bold text-white">
                  {cartCount > 99 ? '99+' : cartCount}
                </span>
              )}
            </Button>
            <Button size="sm" variant="secondary" disabled={loadingCatalog} onClick={() => void refreshFromErp()}>
              <RefreshCw className={`h-3.5 w-3.5 ${loadingCatalog ? 'animate-spin' : ''}`} />
              同步 ERP
            </Button>
          </div>
        }
      />

      {purchaseStorageError && <div className="mb-4 rounded-lg bg-red-50 p-4 text-sm text-red-800">{purchaseStorageError}</div>}
      {pendingPurchases.map(attempt => (
        <div key={attempt.orderNo} className="mb-3 rounded-lg bg-amber-50 p-4 text-sm text-amber-900">
          <p>{attempt.contentChanged ? `采购单 ${attempt.orderNo} 的内容不同：${attempt.name}。请先核对采购记录和余额，不要继续原采购。` : `采购单 ${attempt.orderNo} 待核对：${attempt.name} × ${attempt.quantity}，原报价 ${formatCurrency(attempt.unitPrice)}。请使用原请求核对，勿再次购买。`}</p>
          {attempt.contentChanged
            ? <Button size="sm" variant="secondary" disabled={checkoutBusy} onClick={() => endChangedPurchase(attempt)}>已核对记录，结束本次</Button>
            : <Button size="sm" variant="secondary" disabled={checkoutBusy} onClick={() => void resumePurchase(attempt)}>继续核对原采购</Button>}
        </div>
      ))}
      {msg && (
        <div className={`mb-4 rounded-lg px-4 py-3 text-sm ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-100' : 'bg-red-50 text-red-800 ring-1 ring-red-100'}`}>
          {msg.text}
        </div>
      )}

      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Tabs tabs={categories.map(c => ({ id: c, label: c === 'all' ? '全部' : c, count: c === 'all' ? catalogProducts.length : catalogProducts.filter(p => p.category === c).length }))} active={tab} onChange={setTab} />
        <div className="flex gap-2">
          <SearchInput placeholder="搜索商品名称或 SKU..." value={search} onChange={setSearch} className="w-64" />
        </div>
      </div>

      {filtered.length === 0 ? (
        <Card className="p-8 text-center text-sm text-text-muted">
          {msg?.type === 'err' ? (
            <div className="space-y-3">
              <p className="text-red-800">货盘同步失败，当前不能确认可售商品。{msg.text}</p>
              <Button size="sm" variant="secondary" disabled={loadingCatalog} onClick={() => void refreshFromErp()}>重新同步</Button>
            </div>
          ) : loadingCatalog ? '正在从 ERP 拉取货盘…' : '暂无已同步的货盘商品。请先在 ERP 货盘库存点「同步 OMS」。仅「可见」或「可下单」的 SKU 会显示在这里。'}
        </Card>
      ) : (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {filtered.map(p => {
            const available = getCatalogAvailableQty(p.internalSku)
            const canBuy = available > 0 && Boolean(p.catalogOrderableOnOms)
            const displaySku = getCustomerSkuDisplay(p, customerCode)
            return (
              <Card key={p.id} className="group overflow-hidden transition-all duration-200 hover:-translate-y-0.5 hover:shadow-card">
                <div className="relative aspect-[5/4] overflow-hidden bg-surface-subtle">
                  <CatalogProductImage src={p.image} alt={p.name} />
                  <div className="absolute left-2 top-2 scale-90 origin-top-left"><Badge status="active" label={p.category} /></div>
                  {p.catalogShareStatus === 'stopped' ? (
                    <div className="absolute right-2 top-2 rounded-md bg-red-600 px-1.5 py-0.5 text-[9px] font-semibold text-white shadow-sm">
                      已停止共享
                    </div>
                  ) : !p.catalogOrderableOnOms ? (
                    <div className="absolute right-2 top-2 rounded-md bg-slate-600 px-1.5 py-0.5 text-[9px] font-semibold text-white shadow-sm">
                      暂不可下单
                    </div>
                  ) : available < 500 && available > 0 ? (
                    <div className="absolute right-2 top-2 rounded-md bg-amber-500 px-1.5 py-0.5 text-[9px] font-semibold text-white shadow-sm">
                      库存紧张
                    </div>
                  ) : null}
                </div>
                <div className="p-2.5">
                  <h3 className="truncate text-xs font-semibold text-text-primary" title={p.name}>{p.name}</h3>
                  <p className="mt-0.5 truncate text-[10px] text-text-muted">{p.spec || '—'}</p>
                  <div className="mt-1.5 text-[10px]"><MonoCode>{displaySku}</MonoCode></div>
                  <div className="mt-2">
                    <p className="text-base font-bold leading-tight text-primary-600">{formatCurrency(p.price)}</p>
                    <p className="text-[10px] text-text-muted">可售 {available.toLocaleString()} 件</p>
                    {showCatalogMeta && (
                      <div className="mt-1.5 space-y-0.5 text-[10px] text-text-muted">
                        <p>
                          库存池 {(p.catalogStockPool ?? available).toLocaleString()} ·
                          已售 {(p.catalogSoldQty ?? 0).toLocaleString()}
                        </p>
                        <p>
                          ERP {p.catalogVisibleOnOms ? '已发布' : '未发布'} ·
                          {p.catalogShareStatus === 'stopped' ? ' 已停止共享' : p.catalogOrderableOnOms ? ' 可下单' : ' 待库存'}
                        </p>
                        {p.catalogSyncedAt && (
                          <p>SKU 同步 {new Date(p.catalogSyncedAt).toLocaleString()}</p>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="mt-2 space-y-1.5">
                    <input
                      type="number"
                      min={1}
                      max={available}
                      value={qtyMap[p.internalSku] ?? '10'}
                      onChange={e => setQtyMap(prev => ({ ...prev, [p.internalSku]: e.target.value }))}
                      className="w-full rounded-md border border-border px-2 py-1 text-[11px]"
                      placeholder="数量"
                    />
                    <div className="grid grid-cols-2 gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        className="!px-2 !py-1 !text-[10px]"
                        title="加入购物车"
                        disabled={!canBuy}
                        onClick={() => addToCart(p.internalSku)}
                      >
                        加购
                      </Button>
                      <Button
                        size="sm"
                        className="!px-2 !py-1 !text-[10px]"
                        title="立即购买"
                        disabled={busySku === p.internalSku || !canBuy}
                        onClick={() => openBuyNow(p.internalSku)}
                      >
                        购买
                      </Button>
                    </div>
                  </div>
                </div>
              </Card>
            )
          })}
        </div>
      )}

      <Drawer
        open={ordersOpen}
        onClose={() => setOrdersOpen(false)}
        title="订单管理"
        subtitle={
          <span className="text-xs text-text-muted">
            {showAllCustomers ? '全部客户购买记录' : `客户 ${customerCode} 的货盘购买记录`} · 共 {purchaseRows.length} 条
          </span>
        }
        footer={
          <div className="flex justify-end">
            <Button variant="secondary" size="sm" onClick={() => setOrdersOpen(false)}>关闭</Button>
          </div>
        }
      >
        <div className="space-y-4 p-4">
          {ordersOpen && customerId && <NegativePurchasePanel key={customerCode} customerCode={customerCode} purchases={allPurchases.filter(p => p.customerId === customerId)} writable={can('catalog:write')} />}
          <SearchInput
            placeholder="搜索订单号、SKU 或商品名..."
            value={orderSearch}
            onChange={setOrderSearch}
            className="w-full"
          />
          {purchaseRows.length === 0 ? (
            <p className="py-12 text-center text-sm text-text-muted">
              暂无购买记录。完成货盘申购后，每次购买都会自动记录在此。
            </p>
          ) : (
            <Table>
              <thead>
                <tr className="border-b border-border-light text-xs text-text-muted">
                  <th className="pb-2 pr-3 font-medium">购买时间</th>
                  <th className="pb-2 pr-3 font-medium">订单号</th>
                  {showAllCustomers && <th className="pb-2 pr-3 font-medium">客户</th>}
                  <th className="pb-2 pr-3 font-medium">商品</th>
                  <th className="pb-2 pr-3 font-medium">SKU</th>
                  <th className="pb-2 pr-3 font-medium text-right">数量</th>
                  <th className="pb-2 font-medium text-right">金额</th>
                </tr>
              </thead>
              <tbody>
                {purchaseRows.map(row => {
                  return (
                    <tr key={`${row.purchaseNo}-${row.id}`} className="border-b border-border-light/80">
                      <td className="py-3 pr-3 align-top text-xs text-text-muted whitespace-nowrap">{row.createdAt}</td>
                      <td className="py-3 pr-3 align-top"><MonoCode>{row.purchaseNo}</MonoCode></td>
                      {showAllCustomers && (
                        <td className="py-3 pr-3 align-top text-xs">{getCustomerLabel(row.customerId)}</td>
                      )}
                      <td className="py-3 pr-3 align-top">
                        <p className="font-medium text-text-primary">{row.productName}</p>
                      </td>
                      <td className="py-3 pr-3 align-top">
                        <MonoCode>{getCustomerSkuDisplay({ internalSku: row.sku, customerSku: undefined }, customerCode)}</MonoCode>
                      </td>
                      <td className="py-3 pr-3 align-top text-right">{row.qty.toLocaleString()}</td>
                      <td className="py-3 align-top text-right font-medium">{row.totalAmount == null ? '待核对' : formatCurrency(row.totalAmount)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </Table>
          )}
        </div>
      </Drawer>

      <Drawer
        open={cartOpen}
        onClose={() => setCartOpen(false)}
        title="购物车"
        subtitle={<span className="text-xs text-text-muted">共 {cartCount} 件 · 来自 ERP 货盘</span>}
        footer={
          <div className="flex items-center justify-between gap-3">
            <div className="text-sm">
              <span className="text-text-muted">合计 </span>
              <span className="font-bold text-primary-600">
                {formatCurrency(Object.values(cart).reduce((s, l) => s + lineTotal(l), 0))}
              </span>
            </div>
            <div className="flex gap-2">
              <Button variant="secondary" size="sm" onClick={() => setCartOpen(false)}>继续选品</Button>
              <Button size="sm" disabled={!cartCount} onClick={openCartCheckout}>去结算</Button>
            </div>
          </div>
        }
      >
        <div className="p-4">
          {!Object.keys(cart).length ? (
            <p className="py-12 text-center text-sm text-text-muted">购物车为空，选品后点击「加入购物车」</p>
          ) : (
            <ul className="space-y-3">
              {Object.values(cart).map(item => (
                <li key={item.internalSku} className="flex gap-3 rounded-xl border border-border-light p-3">
                  <ProductImage src={item.image} className="h-16 w-16 shrink-0 rounded-lg" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-text-primary">{item.name}</p>
                    <p className="mt-0.5 text-xs text-text-muted">{item.spec || '—'}</p>
                    <MonoCode>{getCustomerSkuDisplay({ internalSku: item.internalSku, customerSku: undefined }, customerCode)}</MonoCode>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <input
                        type="number"
                        min={1}
                        max={item.maxAvailable}
                        value={item.qty}
                        onChange={e => updateCartQty(item.internalSku, Number(e.target.value))}
                        className="w-16 rounded border border-border px-2 py-1 text-xs"
                      />
                      <span className="text-xs text-text-muted">× {formatCurrency(item.price)}</span>
                      <span className="text-xs font-semibold text-primary-600">{formatCurrency(lineTotal(item))}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="shrink-0 rounded-lg p-2 text-text-muted hover:bg-red-50 hover:text-red-600"
                    onClick={() => removeFromCart(item.internalSku)}
                    aria-label="移除"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Drawer>

      {checkoutOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-sm" onClick={() => !checkoutBusy && setCheckoutOpen(false)}>
          <div
            className="w-full max-w-lg rounded-2xl border border-border-light bg-white shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="border-b border-border-light px-6 py-4">
              <h2 className="text-lg font-semibold text-text-primary">
                {checkoutSource === 'buy_now' ? '立即购买 · 确认清单' : '购物车结算 · 确认清单'}
              </h2>
              <p className="mt-1 text-xs text-text-muted">
                请核对 SKU 与数量，确认后将从 ERP 余额扣款并完成申购
              </p>
            </div>
            <div className="max-h-[50vh] overflow-y-auto px-6 py-4">
              {(checkoutError || purchaseStorageError) && <div className="mb-3 rounded bg-red-50 p-3 text-sm text-red-800">{checkoutError || purchaseStorageError}</div>}
              {pendingPurchases.map(attempt => <div key={attempt.orderNo} className="mb-3 rounded bg-amber-50 p-3 text-sm">{attempt.contentChanged ? `原采购 ${attempt.orderNo} 内容不同，请先核对采购记录，不要继续原采购。` : `原采购 ${attempt.orderNo} 待核对。`}{attempt.contentChanged ? <Button size="sm" variant="secondary" disabled={checkoutBusy} onClick={() => endChangedPurchase(attempt)}>已核对记录，结束本次</Button> : <Button size="sm" variant="secondary" disabled={checkoutBusy} onClick={() => void resumePurchase(attempt)}>继续核对原采购</Button>}</div>)}
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border-light text-xs text-text-muted">
                    <th className="pb-2 font-medium">商品</th>
                    <th className="pb-2 font-medium w-20 text-right">数量</th>
                    <th className="pb-2 font-medium w-20 text-right">小计</th>
                  </tr>
                </thead>
                <tbody>
                  {checkoutLines.map(line => (
                    <tr key={line.internalSku} className="border-b border-border-light/80">
                      <td className="py-3 pr-2">
                        <p className="font-medium text-text-primary">{line.name}</p>
                        <p className="mt-0.5 text-xs text-text-muted">
                          {getCustomerSkuDisplay({ internalSku: line.internalSku, customerSku: undefined }, customerCode)}
                        </p>
                        <p className="text-xs text-text-muted">{formatCurrency(line.price)} / 件</p>
                      </td>
                      <td className="py-3 text-right align-top">
                        <input
                          type="number"
                          min={1}
                          max={line.maxAvailable}
                          value={line.qty}
                          disabled={checkoutBusy || pendingPurchases.length > 0}
                          onChange={e => updateCheckoutQty(line.internalSku, Number(e.target.value))}
                          className="w-16 rounded border border-border px-2 py-1 text-xs text-right"
                        />
                      </td>
                      <td className="py-3 text-right align-top font-medium">{formatCurrency(lineTotal(line))}
                        {line.qty > line.maxAvailable && <p className="text-xs text-red-600">可售不足，请调整或移除</p>}
                        <Button size="sm" variant="ghost" disabled={checkoutBusy || pendingPurchases.length > 0} onClick={() => setCheckoutLines(prev => prev.filter(item => item.internalSku !== line.internalSku))}>移除</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="border-t border-border-light bg-surface-muted/40 px-6 py-4">
              <div className="mb-4 flex items-center justify-between text-sm">
                <span className="text-text-muted">合计（{checkoutLines.length} 项）</span>
                <span className="text-lg font-bold text-primary-600">{formatCurrency(checkoutTotal)}</span>
              </div>
              <div className="mb-4 text-xs text-text-muted">
                当前 ERP 余额 {formatCurrency(billing.creditBalance)}
                {checkoutTotal > billing.creditBalance && (
                  <span className="ml-2 text-red-600">余额不足</span>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" size="sm" disabled={checkoutBusy} onClick={() => setCheckoutOpen(false)}>
                  返回并保留未完成清单
                </Button>
                <Button variant="secondary" size="sm" disabled={checkoutBusy || pendingPurchases.length > 0} onClick={() => void refreshCheckoutQuotes()}>刷新报价与余额</Button>
                <Button
                  size="sm"
                  disabled={checkoutBusy || pendingPurchases.length > 0 || !!purchaseStorageError || checkoutTotal > billing.creditBalance || !checkoutLines.length || checkoutLines.some(line => line.qty > line.maxAvailable || !Number.isSafeInteger(line.qty) || line.qty <= 0)}
                  onClick={() => void confirmCheckout()}
                >
                  {checkoutBusy ? '提交 ERP…' : '确认购买'}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
