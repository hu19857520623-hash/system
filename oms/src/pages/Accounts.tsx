import { useMemo, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import {
  Button, Card, PageHeader, Badge, Table, TableFooter, MonoCode,
} from '../components/ui'
import { ACCOUNT_TYPE_LABELS } from '../auth/permissions'
import { useRole } from '../auth/RoleContext'
import { useFeeTemplates } from '../data/feeTemplateStore'
import { formInput, formSelect, FormField } from '../components/ui/form'
import {
  resolveCustomerPriceTemplateBindings,
  DEFAULT_SHIPPING_REGION_CODES,
} from '../data/feeTemplates'
import { useListPagination } from '../utils/listPagination'

function normalizePortalLoginPhone(value: string) {
  return value.replace(/\D/g, '')
}

function templateName(priceTemplates: { id: string; name: string }[], id: string | null | undefined) {
  if (!id) return '默认'
  return priceTemplates.find(t => t.id === id)?.name ?? '默认'
}

function resolveErpCustomersUrl(): string {
  const envUrl = String((import.meta as { env?: Record<string, string> }).env?.VITE_ERP_URL || '').trim().replace(/\/$/, '')
  if (envUrl) return `${envUrl}/customers`
  if (typeof window !== 'undefined') {
    const { protocol, hostname } = window.location
    if (hostname.includes('oms.')) return `${protocol}//${hostname.replace('oms.', 'erp.')}/customers`
    if (hostname === 'localhost' || hostname === '127.0.0.1') return `http://${hostname}:5174/customers`
  }
  return 'https://www.erp.sztekeluo.com/customers'
}

export default function Accounts() {
  const { accounts } = useRole()
  const { priceTemplates } = useFeeTemplates()
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')

  const activeCount = accounts.filter(a => a.status === 'active').length
  const disabledCount = accounts.filter(a => a.status === 'disabled').length
  const keyword = search.trim().toLowerCase()
  const phoneQuery = /^[\d+()\s-]+$/.test(keyword) ? normalizePortalLoginPhone(keyword) : ''
  const hasFilters = Boolean(keyword) || typeFilter !== 'all' || statusFilter !== 'all'

  const filteredAccounts = useMemo(() => accounts.filter(account => {
    if (typeFilter !== 'all' && account.type !== typeFilter) return false
    if (statusFilter !== 'all' && account.status !== statusFilter) return false
    if (!keyword) return true

    const fields = [
      account.code, account.name, account.companyName, account.contact,
      account.email, account.contactPhone, account.portalUser?.username, account.portalUser?.loginEmail,
    ]
    if (fields.some(field => field?.toLowerCase().includes(keyword))) return true
    return Boolean(phoneQuery) && normalizePortalLoginPhone(account.contactPhone ?? '').includes(phoneQuery)
  }), [accounts, typeFilter, statusFilter, keyword, phoneQuery])

  const {
    page, pageSize, paged: pagedAccounts, setPage, setPageSize,
  } = useListPagination(filteredAccounts, [search, typeFilter, statusFilter])

  const resetFilters = () => {
    setSearch('')
    setTypeFilter('all')
    setStatusFilter('all')
  }

  return (
    <div className="page-shell">
      <PageHeader
        title="账号管理（已合并至 ERP）"
        desc="客户主数据、OMS 开户、权限、价格模板绑定与进入客户视角已统一收口至 ERP 客户列表，本页仅作只读展示"
        action={(
          <a href={resolveErpCustomersUrl()} target="_blank" rel="noreferrer">
            <Button size="sm">
              <ExternalLink className="h-3.5 w-3.5" /> 前往 ERP 客户列表
            </Button>
          </a>
        )}
      />

      <div className="mb-4 rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-amber-200">
        <p className="text-xs font-semibold text-amber-900">客户账户维护已合并至 ERP</p>
        <p className="mt-1 text-xs text-amber-800">
          请在 ERP「财务 → 客户列表」执行客户开户、编辑、停用/启用、密码重置、价格模板绑定，或点击行操作「进入 OMS」免密切换到客户视角。
        </p>
      </div>

      <div className="mb-4 grid grid-cols-3 gap-3">
        <Card padding className="text-center">
          <p className="text-2xl font-bold text-text-primary">{accounts.length}</p>
          <p className="text-xs text-text-muted">客户账号总数</p>
        </Card>
        <Card padding className="text-center">
          <p className="text-2xl font-bold text-emerald-600">{activeCount}</p>
          <p className="text-xs text-text-muted">启用中</p>
        </Card>
        <Card padding className="text-center">
          <p className="text-2xl font-bold text-red-500">{disabledCount}</p>
          <p className="text-xs text-text-muted">已禁用</p>
        </Card>
      </div>

      <Card className="overflow-hidden">
        <div className="grid items-end gap-3 border-b border-border-light px-4 py-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_10rem_9rem_auto]">
          <FormField label="搜索账号" className="sm:col-span-2 lg:col-span-1">
            <input
              type="search"
              className={formInput()}
              placeholder="客户代码、名称、联系人、手机号或邮箱"
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
          </FormField>
          <FormField label="账号类型">
            <select className={formSelect()} value={typeFilter} onChange={event => setTypeFilter(event.target.value)}>
              <option value="all">全部类型</option>
              {Object.entries(ACCOUNT_TYPE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </FormField>
          <FormField label="账号状态">
            <select className={formSelect()} value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
              <option value="all">全部状态</option>
              <option value="active">启用</option>
              <option value="disabled">已禁用</option>
            </select>
          </FormField>
          <Button variant="secondary" size="sm" className="justify-self-start" disabled={!search && !hasFilters} onClick={resetFilters}>
            重置筛选
          </Button>
        </div>
        <Table>
          <thead className="table-head">
            <tr>
              <th>客户代码</th>
              <th>类型</th>
              <th>联系人</th>
              <th>邮箱</th>
              <th>权限数</th>
              <th>价格模板（按地区）</th>
              <th>状态</th>
              <th>最近登录</th>
              <th className="table-ops">操作</th>
            </tr>
          </thead>
          <tbody className="table-body">
            {filteredAccounts.length === 0 && (
              <tr>
                <td colSpan={9} className="px-4 py-8 text-center text-sm text-text-muted">
                  {hasFilters ? '没有符合搜索或筛选条件的账号' : '暂无客户账号'}
                </td>
              </tr>
            )}
            {pagedAccounts.map(acc => (
              <tr key={acc.id} className={`table-row ${acc.status === 'disabled' ? 'opacity-60' : ''}`}>
                <td className="table-cell">
                  <MonoCode>{acc.code}</MonoCode>
                  <p className="mt-0.5 text-[11px] text-text-muted">{acc.name}</p>
                </td>
                <td className="table-cell">
                  <Badge
                    status={acc.type === 'ecommerce' ? 'connected' : acc.type === 'hybrid' ? 'shipped' : 'reviewing'}
                    label={ACCOUNT_TYPE_LABELS[acc.type]}
                  />
                </td>
                <td className="table-cell text-xs">{acc.contact}</td>
                <td className="table-cell text-xs text-text-secondary">{acc.email}</td>
                <td className="table-cell text-xs">{acc.permissions.length} 项</td>
                <td className="table-cell">
                  {(() => {
                    const bindings = resolveCustomerPriceTemplateBindings(
                      acc.priceTemplateByRegion,
                      acc.priceTemplateId,
                    )
                    return (
                      <div className="space-y-1">
                        {DEFAULT_SHIPPING_REGION_CODES.map(code => (
                          <p key={code} className="text-[11px] text-text-secondary">
                            <span className="font-medium text-text-primary">{code.toUpperCase()}</span>
                            {' · '}
                            {templateName(priceTemplates, bindings[code])}
                          </p>
                        ))}
                      </div>
                    )
                  })()}
                </td>
                <td className="table-cell">
                  <Badge
                    status={acc.status === 'active' ? 'available' : 'discarded'}
                    label={acc.status === 'active' ? '启用' : '已禁用'}
                  />
                </td>
                <td className="table-cell text-xs text-text-muted whitespace-nowrap">
                  {acc.portalUser?.lastLoginAt
                    ? new Date(acc.portalUser.lastLoginAt).toLocaleString()
                    : acc.lastLoginAt}
                </td>
                <td className="table-cell">
                  <a
                    href={resolveErpCustomersUrl()}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-medium text-primary-600 hover:underline"
                  >
                    在 ERP 维护
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
        <TableFooter
          total={filteredAccounts.length}
          page={page}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
        />
      </Card>
    </div>
  )
}
