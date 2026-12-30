import { ExternalLink, MapPin } from 'lucide-react'
import { Navigate } from 'react-router-dom'
import { Badge, Button, Card, PageHeader, Table, TableFooter } from '../components/ui'
import { regionDispatchLabel } from '../data/feeTemplates'
import { useFeeTemplates } from '../data/feeTemplateStore'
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

export default function RegionTemplates() {
  const dataScope = useDataScope()
  const { regionDispatchRules } = useFeeTemplates()

  if (!dataScope.isAdmin) {
    return <Navigate to="/" replace />
  }

  return (
    <div className="page-shell">
      <PageHeader
        title="地区模板（已迁移至 ERP）"
        desc="地区配送规则已统一迁移至 ERP 财务模块维护，OMS 仅作只读展示"
        action={(
          <a href={resolveErpUrl('/region-templates')} target="_blank" rel="noreferrer">
            <Button size="sm">
              <ExternalLink className="h-3.5 w-3.5" /> 前往 ERP 维护
            </Button>
          </a>
        )}
      />

      <div className="mb-4 rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-amber-200">
        <p className="text-xs font-semibold text-amber-900">唯一维护入口已切换至 ERP</p>
        <p className="mt-1 text-xs text-amber-800">
          为避免地区规则冲突，本页面已转为只读。请前往 ERP「财务 → 地区模板」维护发货目的地区与默认配送方式；OMS 下单与试算将实时同步。
        </p>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {regionDispatchRules.map(rule => (
          <Card key={rule.id} padding className="text-center">
            <MapPin className="mx-auto h-5 w-5 text-primary-500" />
            <p className="mt-2 text-xs font-semibold text-text-primary">{rule.label}</p>
            <p className="text-[10px] text-text-muted">{rule.code}</p>
            <p className="mt-1 text-lg font-bold text-primary-700">{rule.shippingMethod}</p>
            <Badge
              status={rule.enabled ? 'available' : 'discarded'}
              label={rule.enabled ? '已启用' : '已停用'}
            />
          </Card>
        ))}
      </div>

      <Card className="overflow-hidden">
        <Table>
          <thead className="table-head">
            <tr>
              <th>代码</th>
              <th>地区名称</th>
              <th>配送方式</th>
              <th>说明</th>
              <th>状态</th>
              <th>预约发货展示</th>
            </tr>
          </thead>
          <tbody className="table-body">
            {regionDispatchRules.map(rule => (
              <tr key={rule.id} className="table-row">
                <td className="table-cell font-mono text-xs">{rule.code}</td>
                <td className="table-cell text-xs font-medium">{rule.label}</td>
                <td className="table-cell text-xs">{rule.shippingMethod}</td>
                <td className="table-cell text-xs text-text-muted">{rule.remark || '—'}</td>
                <td className="table-cell">
                  <Badge
                    status={rule.enabled ? 'available' : 'discarded'}
                    label={rule.enabled ? '启用' : '停用'}
                  />
                </td>
                <td className="table-cell text-xs text-text-secondary">
                  {rule.enabled ? regionDispatchLabel(rule) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
        <TableFooter total={regionDispatchRules.length} />
      </Card>
    </div>
  )
}
