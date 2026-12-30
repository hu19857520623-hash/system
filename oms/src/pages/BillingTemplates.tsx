import { useMemo, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { Navigate } from 'react-router-dom'
import { Badge, Button, Card, PageHeader } from '../components/ui'
import {
  DEFAULT_PRICE_TEMPLATE,
  DEFAULT_VOLUMETRIC_RATIO,
  defaultPickupRegionRule,
  defaultRegionShippingRates,
  enabledDispatchRules,
  regionLabel,
} from '../data/feeTemplates'
import { getPriceTemplatesForRegion, useFeeTemplates } from '../data/feeTemplateStore'
import { useDataScope } from '../auth/useDataScope'

function resolveErpUrl(path: string): string {
  const envUrl = String((import.meta as { env?: Record<string, string> }).env?.VITE_ERP_URL || '').trim().replace(/\/$/, '')
  if (envUrl) return `${envUrl}${path}`
  if (typeof window !== 'undefined') {
    const { protocol, hostname } = window.location
    if (hostname.includes('oms.')) return `${protocol}//${hostname.replace('oms.', 'erp.')}${path}`
    if (hostname === 'localhost' || hostname === '127.0.0.1') return `http://${hostname}:5174${path}`
  }
  return `https://www.erp.sztekeluo.com${path}`
}

export default function BillingTemplates() {
  const dataScope = useDataScope()
  const { priceTemplates, storageTemplate, regionDispatchRules } = useFeeTemplates()
  const dispatchRules = enabledDispatchRules(regionDispatchRules)
  const [activeRegion, setActiveRegion] = useState(dispatchRules[0]?.code ?? 'jhb')
  const regionTemplates = useMemo(
    () => getPriceTemplatesForRegion(activeRegion),
    [priceTemplates, activeRegion],
  )
  const [selectedId, setSelectedId] = useState(regionTemplates[0]?.id ?? '')

  if (!dataScope.isAdmin) {
    return <Navigate to="/" replace />
  }

  const current = regionTemplates.find(t => t.id === selectedId) ?? regionTemplates[0] ?? DEFAULT_PRICE_TEMPLATE
  const regionRates = current.shippingByRegion[activeRegion] ?? defaultRegionShippingRates()
  const pickupRule = current.pickupByRegion?.[activeRegion] ?? defaultPickupRegionRule()
  const sharedRatio = regionRates['卡派']?.volumetricRatio ?? DEFAULT_VOLUMETRIC_RATIO

  return (
    <div className="page-shell">
      <PageHeader
        title="价格模板（已迁移至 ERP）"
        desc="出库价格模板与仓租模板已统一迁移至 ERP 财务模块维护，OMS 仅作只读展示"
        action={(
          <a href={resolveErpUrl('/outbound-price-templates')} target="_blank" rel="noreferrer">
            <Button size="sm">
              <ExternalLink className="h-3.5 w-3.5" /> 前往 ERP 维护
            </Button>
          </a>
        )}
      />

      <div className="mb-4 rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-amber-200">
        <p className="text-xs font-semibold text-amber-900">唯一维护入口已切换至 ERP</p>
        <p className="mt-1 text-xs text-amber-800">
          为避免双边维护导致价格冲突，本页面已转为只读。请前往 ERP「财务 → 出库价格模板」进行新建、编辑或停用操作；OMS 预约发货与出库预扣会实时读取 ERP 生效价格。
        </p>
      </div>

      <div className="mb-4 flex flex-wrap gap-2">
        {dispatchRules.map(r => (
          <button
            key={r.code}
            type="button"
            onClick={() => {
              setActiveRegion(r.code)
              const list = getPriceTemplatesForRegion(r.code)
              setSelectedId(list[0]?.id ?? '')
            }}
            className={`rounded-lg px-4 py-2 text-xs font-semibold transition ${
              activeRegion === r.code
                ? 'bg-primary-600 text-white shadow-sm'
                : 'bg-white text-text-secondary ring-1 ring-border-light hover:bg-surface-muted'
            }`}
          >
            {r.label} ({getPriceTemplatesForRegion(r.code).length} 套)
          </button>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-5">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">
                {regionLabel(activeRegion, regionDispatchRules)} · {current.name}
              </h2>
              <p className="mt-0.5 text-[11px] text-text-muted">模板 ID: {current.id} · 更新 {current.updatedAt}</p>
            </div>
            <Badge status="active" label={current.status === 'active' ? '生效中' : '草稿'} />
          </div>

          {regionTemplates.length > 1 && (
            <div className="mb-4 flex flex-wrap gap-2">
              {regionTemplates.map(t => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSelectedId(t.id)}
                  className={`rounded-md px-3 py-1 text-xs ${
                    current.id === t.id
                      ? 'bg-primary-50 font-semibold text-primary-700 ring-1 ring-primary-200'
                      : 'bg-surface-muted text-text-secondary'
                  }`}
                >
                  {t.name}
                </button>
              ))}
            </div>
          )}

          <div className="space-y-3 text-xs text-text-secondary">
            <div className="rounded-lg bg-surface-muted/70 p-3">
              <p className="font-semibold text-text-primary">操作费</p>
              <p className="mt-1">
                基础 ¥{current.handling.perOrderBase} + 每件 ¥{current.handling.perUnit} + 每 SKU 行 ¥{current.handling.perSkuLine}
              </p>
            </div>
            <div className="rounded-lg bg-surface-muted/70 p-3">
              <p className="font-semibold text-text-primary">物流费（抛重比 {sharedRatio}）</p>
              <p className="mt-1">卡派：¥{regionRates['卡派']?.ratePerKg ?? 0}/kg，最低 ¥{regionRates['卡派']?.minCharge ?? 0}</p>
              <p className="mt-0.5">快递：¥{regionRates['快递']?.ratePerKg ?? 0}/kg，最低 ¥{regionRates['快递']?.minCharge ?? 0}</p>
            </div>
            <div className="rounded-lg bg-emerald-50/70 p-3">
              <p className="font-semibold text-text-primary">自提费</p>
              <p className="mt-1">
                每单 ¥{pickupRule.perOrder} + 每件 ¥{pickupRule.perUnit}，最低 ¥{pickupRule.minCharge}
              </p>
            </div>
          </div>
        </Card>

        <Card className="p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">仓租模板 · {storageTemplate.name}</h2>
              <p className="mt-0.5 text-[11px] text-text-muted">仓库 {storageTemplate.warehouseId} · 更新 {storageTemplate.updatedAt}</p>
            </div>
            <Badge status="active" label={storageTemplate.status === 'active' ? '生效中' : '草稿'} />
          </div>
          <div className="space-y-2 text-xs text-text-secondary">
            <p>计费维度：{storageTemplate.billingUnit === 'volume' ? '按体积 (m³/天)' : '按件数 (件/天)'}</p>
            <p>
              单价：
              {storageTemplate.billingUnit === 'volume'
                ? `¥${storageTemplate.pricePerCbmPerDay} / m³ / 天`
                : `¥${storageTemplate.pricePerPiecePerDay} / 件 / 天`}
            </p>
            <p>每日最低收费：¥{storageTemplate.minChargePerDay}</p>
            <p>免租期：{storageTemplate.freeStorageDays} 天</p>
          </div>
        </Card>
      </div>
    </div>
  )
}
