
import { userFacingError } from '../utils/userFacingError'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Ban, Check, KeyRound, LogIn, Pencil, Plus, Receipt } from 'lucide-react'
import {
  Button, Card, PageHeader, Badge, Table, TableFooter, MonoCode,
} from '../components/ui'
import { RowActionsMenu } from '../components/ui/RowActionsMenu'
import {
  PERMISSION_GROUPS, ACCOUNT_TYPE_LABELS, permissionsForAccountType,
  type Permission, type CustomerAccountType,
} from '../auth/permissions'
import { useRole } from '../auth/RoleContext'
import { useFeeTemplates, getPriceTemplatesForRegion } from '../data/feeTemplateStore'
import { formInput, formSelect, FormField } from '../components/ui/form'
import {
  resolveCustomerPriceTemplateBindings,
  regionLabel,
  enabledDispatchRules,
  DEFAULT_SHIPPING_REGION_CODES,
} from '../data/feeTemplates'
import type { CustomerAccount } from '../data/mockData'
import { apiPatch, apiPost, authSessionScope } from '../api/client'
import { bootstrapFromApi } from '../data/DataBootstrap'
import { pageConfirm } from '../utils/pageConfirm'
import { useListPagination } from '../utils/listPagination'

type CreateAccountDraft = {
  customerCode: string
  customerName: string
  companyName: string
  contactName: string
  contactPhone: string
  email: string
  omsType: CustomerAccountType
  warehouse: string
  permissionTemplate: CustomerAccountType
  temporaryPassword: string
  confirmPassword: string
}

type ResetPasswordDraft = {
  temporaryPassword: string
  confirmPassword: string
}

type ProfileDraft = {
  customerName: string
  companyName: string
  contactName: string
  contactPhone: string
  email: string
  omsType: CustomerAccountType
  warehouse: string
}

type Feedback = {
  kind: 'success' | 'error'
  message: string
}

const EMPTY_CREATE_DRAFT: CreateAccountDraft = {
  customerCode: '',
  customerName: '',
  companyName: '',
  contactName: '',
  contactPhone: '',
  email: '',
  omsType: 'ecommerce',
  warehouse: 'WMS-JHB-01',
  permissionTemplate: 'ecommerce',
  temporaryPassword: '',
  confirmPassword: '',
}

function normalizePortalLoginPhone(value: string) {
  return value.replace(/\D/g, '')
}

function isValidPortalLoginPhone(value: string) {
  const digits = normalizePortalLoginPhone(value)
  return digits.length >= 6 && digits.length <= 50
}

function isStrongTemporaryPassword(value: string) {
  return value.length >= 6 && value.length <= 128
}

const EMPTY_RESET_DRAFT: ResetPasswordDraft = {
  temporaryPassword: '',
  confirmPassword: '',
}

function templateName(priceTemplates: { id: string; name: string }[], id: string | null | undefined) {
  if (!id) return '默认'
  return priceTemplates.find(t => t.id === id)?.name ?? '默认'
}

export default function Accounts() {
  const navigate = useNavigate()
  const { accounts, updateAccount, can, impersonateAs, role } = useRole()
  const { priceTemplates, regionDispatchRules } = useFeeTemplates()
  const dispatchRules = enabledDispatchRules(regionDispatchRules)
  const [editing, setEditing] = useState<CustomerAccount | null>(null)
  const [draftPerms, setDraftPerms] = useState<Permission[]>([])
  const [priceBinding, setPriceBinding] = useState<CustomerAccount | null>(null)
  const [draftPriceByRegion, setDraftPriceByRegion] = useState<Record<string, string | null>>({})
  const [creating, setCreating] = useState(false)
  const [createDraft, setCreateDraft] = useState<CreateAccountDraft>(EMPTY_CREATE_DRAFT)
  const [createError, setCreateError] = useState('')
  const [createSaving, setCreateSaving] = useState(false)
  const [profiling, setProfiling] = useState<CustomerAccount | null>(null)
  const [profileDraft, setProfileDraft] = useState<ProfileDraft | null>(null)
  const [profileError, setProfileError] = useState('')
  const [profileSaving, setProfileSaving] = useState(false)
  const [statusSavingId, setStatusSavingId] = useState<string | null>(null)
  const [resetting, setResetting] = useState<CustomerAccount | null>(null)
  const [resetDraft, setResetDraft] = useState<ResetPasswordDraft>(EMPTY_RESET_DRAFT)
  const [resetError, setResetError] = useState('')
  const [resetSaving, setResetSaving] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [impersonatingId, setImpersonatingId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')

  const openEdit = (acc: CustomerAccount) => {
    setEditing(acc)
    setDraftPerms([...acc.permissions])
  }

  const togglePerm = (p: Permission) => {
    setDraftPerms(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p])
  }

  const applyTypeTemplate = (type: CustomerAccountType) => {
    if (!editing) return
    setDraftPerms(permissionsForAccountType(type))
  }

  const savePerms = () => {
    if (!editing) return
    updateAccount(editing.id, { permissions: draftPerms })
    setEditing(null)
  }

  const openPriceBinding = (acc: CustomerAccount) => {
    setPriceBinding(acc)
    setDraftPriceByRegion(resolveCustomerPriceTemplateBindings(
      acc.priceTemplateByRegion,
      acc.priceTemplateId,
    ))
  }

  const savePriceBinding = () => {
    if (!priceBinding) return
    updateAccount(priceBinding.id, {
      priceTemplateByRegion: { ...draftPriceByRegion },
      priceTemplateId: null,
    })
    setPriceBinding(null)
  }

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

  const refreshAccountList = async () => {
    await bootstrapFromApi(authSessionScope(), true)
  }

  const createAccount = async () => {
    setCreateError('')
    setFeedback(null)
    const required: [keyof CreateAccountDraft, string][] = [
      ['customerName', '客户名称'],
      ['warehouse', '仓库'],
      ['email', '联系邮箱'],
      ['contactPhone', '联系电话（登录手机号）'],
      ['temporaryPassword', '临时密码'],
    ]
    const missing = required.find(([key]) => !createDraft[key].trim())
    if (missing) return setCreateError(`请填写${missing[1]}`)
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (
      createDraft.customerCode.trim()
      && (
        !/^[A-Za-z0-9_-]+$/.test(createDraft.customerCode.trim())
        || createDraft.customerCode.trim().length > 30
      )
    ) {
      return setCreateError('客户代码最多 30 位，且只能包含字母、数字、下划线和短横线')
    }
    if (createDraft.customerName.trim().length > 200) return setCreateError('客户名称最多 200 个字符')
    if (createDraft.companyName.trim().length > 200) return setCreateError('公司名称最多 200 个字符')
    if (createDraft.contactName.trim().length > 50) return setCreateError('联系人最多 50 个字符')
    if (createDraft.contactPhone.trim().length > 30) return setCreateError('联系电话最多 30 个字符')
    if (createDraft.warehouse.trim().length > 100) return setCreateError('仓库编码最多 100 个字符')
    if (!emailPattern.test(createDraft.email.trim())) return setCreateError('联系邮箱格式无效')
    if (createDraft.email.trim().length > 120) return setCreateError('联系邮箱最多 120 个字符')
    if (!isValidPortalLoginPhone(createDraft.contactPhone)) {
      return setCreateError('联系电话须为至少 6 位数字，将作为 OMS 登录手机号')
    }
    if (!isStrongTemporaryPassword(createDraft.temporaryPassword)) {
      return setCreateError('临时密码须为 6-128 位')
    }
    if (createDraft.temporaryPassword !== createDraft.confirmPassword) {
      return setCreateError('两次输入的临时密码不一致')
    }
    setCreateSaving(true)
    try {
      const email = createDraft.email.trim().toLowerCase()
      const response = await apiPost<unknown>('/accounts', {
        ...(createDraft.customerCode.trim()
          ? { customerCode: createDraft.customerCode.trim() }
          : {}),
        customerName: createDraft.customerName.trim(),
        companyName: createDraft.companyName.trim() || undefined,
        contactName: createDraft.contactName.trim() || undefined,
        contactPhone: createDraft.contactPhone.trim(),
        email,
        contactEmail: email,
        omsType: createDraft.omsType,
        warehouse: createDraft.warehouse.trim(),
        permissions: permissionsForAccountType(createDraft.permissionTemplate),
        temporaryPassword: createDraft.temporaryPassword,
      })
      const responseRecord = response && typeof response === 'object'
        ? response as Record<string, unknown>
        : null
      const customer = responseRecord?.customer
      const customerRecord = customer && typeof customer === 'object'
        ? customer as Record<string, unknown>
        : null
      const createdCode = String(customerRecord?.code || customerRecord?.customerCode || '').trim()
      setCreateDraft(EMPTY_CREATE_DRAFT)
      setCreating(false)
      try {
        await refreshAccountList()
        setFeedback({
          kind: 'success',
          message: `客户账号${createdCode ? ` ${createdCode}` : ''}已创建，可使用登记手机号和临时密码登录。`,
        })
      } catch (refreshError) {
        setFeedback({
          kind: 'error',
          message: userFacingError(`客户账号已创建，但列表刷新失败：${refreshError instanceof Error ? refreshError.message : String(refreshError)}`),
        })
      }
    } catch (error) {
      setCreateError(userFacingError(error instanceof Error ? error.message : '创建账号失败'))
    } finally {
      setCreateSaving(false)
    }
  }

  const openProfile = (account: CustomerAccount) => {
    setProfiling(account)
    setProfileDraft({
      customerName: account.name,
      companyName: account.companyName || '',
      contactName: account.contact || '',
      contactPhone: account.contactPhone || '',
      email: account.email || '',
      omsType: account.type,
      warehouse: account.warehouse || 'WMS-JHB-01',
    })
    setProfileError('')
    setFeedback(null)
  }

  const saveProfile = async () => {
    if (!profiling || !profileDraft) return
    setProfileError('')
    if (!profileDraft.customerName.trim()) return setProfileError('请填写客户名称')
    if (profileDraft.customerName.trim().length > 200) return setProfileError('客户名称最多 200 个字符')
    if (profileDraft.companyName.trim().length > 200) return setProfileError('公司名称最多 200 个字符')
    if (profileDraft.contactName.trim().length > 50) return setProfileError('联系人最多 50 个字符')
    if (profileDraft.contactPhone.trim().length > 30) return setProfileError('联系电话最多 30 个字符')
    if (profileDraft.contactPhone.trim() && !isValidPortalLoginPhone(profileDraft.contactPhone)) {
      return setProfileError('联系电话须为至少 6 位数字，将作为 OMS 登录手机号')
    }
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (profileDraft.email.trim() && !emailPattern.test(profileDraft.email.trim())) return setProfileError('联系邮箱格式无效')
    if (profileDraft.email.trim().length > 120) return setProfileError('联系邮箱最多 120 个字符')
    if (!profileDraft.warehouse.trim() || profileDraft.warehouse.trim().length > 100) {
      return setProfileError('仓库编码无效')
    }
    setProfileSaving(true)
    try {
      const email = profileDraft.email.trim().toLowerCase()
      await apiPatch(`/accounts/${profiling.id}`, {
        customerName: profileDraft.customerName.trim(),
        companyName: profileDraft.companyName.trim(),
        contactName: profileDraft.contactName.trim(),
        contactPhone: profileDraft.contactPhone.trim(),
        contactEmail: email,
        email,
        omsType: profileDraft.omsType,
        warehouse: profileDraft.warehouse.trim(),
      })
      const code = profiling.code
      setProfiling(null)
      setProfileDraft(null)
      try {
        await refreshAccountList()
        setFeedback({ kind: 'success', message: `${code} 的客户资料已保存。` })
      } catch (refreshError) {
        setFeedback({
          kind: 'error',
          message: userFacingError(`客户资料已保存，但列表刷新失败：${refreshError instanceof Error ? refreshError.message : String(refreshError)}`),
        })
      }
    } catch (error) {
      setProfileError(userFacingError(error instanceof Error ? error.message : '保存客户资料失败'))
    } finally {
      setProfileSaving(false)
    }
  }

  const changeAccountStatus = async (account: CustomerAccount) => {
    const next = account.status === 'active' ? 'disabled' : 'active'
    const action = next === 'disabled' ? '禁用' : '启用'
    const detail = next === 'disabled' ? '禁用后该客户将无法登录。' : ''
    if (!(await pageConfirm({
      title: `${action}客户账号`,
      message: `确认${action}客户账号 ${account.code}？${detail}`,
      confirmLabel: `确认${action}`,
      cancelLabel: '取消',
      danger: next === 'disabled',
    }))) return
    setStatusSavingId(account.id)
    setFeedback(null)
    try {
      await apiPatch(`/accounts/${account.id}`, { status: next })
      await refreshAccountList()
      setFeedback({
        kind: 'success',
        message: next === 'disabled'
          ? `${account.code} 已禁用，该客户无法再登录。`
          : `${account.code} 已重新启用。`,
      })
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: userFacingError(error instanceof Error ? error.message : `${action}失败`),
      })
    } finally {
      setStatusSavingId(null)
    }
  }

  const openPasswordReset = (account: CustomerAccount) => {
    setResetting(account)
    setResetDraft(EMPTY_RESET_DRAFT)
    setResetError('')
    setFeedback(null)
  }

  const loginAsAccount = async (account: CustomerAccount) => {
    const username = account.portalUser?.username || account.portalUser?.loginEmail || account.code
    if (account.status !== 'active') {
      setFeedback({ kind: 'error', message: '该客户账号已禁用，无法登录。' })
      return
    }
    if (!account.portalUser || account.portalUser.status !== 'active') {
      setFeedback({ kind: 'error', message: '该客户尚未开通 OMS 登录账号。' })
      return
    }
    if (!(await pageConfirm({ title: '切换登录身份', message: `以 ${account.code}（${username}）身份登录 OMS？`, confirmLabel: '确认登录', cancelLabel: '取消' }))) return

    setImpersonatingId(account.id)
    setFeedback(null)
    try {
      await impersonateAs(account.id)
      navigate('/', { replace: true })
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: userFacingError(error, undefined, '模拟登录失败'),
      })
    } finally {
      setImpersonatingId(null)
    }
  }

  const resetTemporaryPassword = async () => {
    if (!resetting) return
    setResetError('')
    if (!isStrongTemporaryPassword(resetDraft.temporaryPassword)) {
      return setResetError('临时密码须为 6-128 位')
    }
    if (resetDraft.temporaryPassword !== resetDraft.confirmPassword) {
      return setResetError('两次输入的临时密码不一致')
    }

    setResetSaving(true)
    try {
      await apiPost<unknown>(
        `/accounts/${resetting.id}/reset-password`,
        { temporaryPassword: resetDraft.temporaryPassword },
      )
      const accountCode = resetting.code
      setResetDraft(EMPTY_RESET_DRAFT)
      setResetting(null)
      try {
        await refreshAccountList()
        setFeedback({
          kind: 'success',
          message: `${accountCode} 的密码已重置，客户可直接使用新密码登录。`,
        })
      } catch (refreshError) {
        setFeedback({
          kind: 'error',
          message: userFacingError(`临时密码已重置，但列表刷新失败：${refreshError instanceof Error ? refreshError.message : String(refreshError)}`),
        })
      }
    } catch (error) {
      setResetError(userFacingError(error instanceof Error ? error.message : '重置失败'))
    } finally {
      setResetSaving(false)
    }
  }

  return (
    <div className="page-shell">
      <PageHeader
        title="账号管理"
        desc="系统管理员统一维护客户账号（电商 / 货盘 / 混合），分配模块权限，可禁用违规或欠费账号"
        action={(
          <Button onClick={() => { setCreating(true); setCreateError(''); setFeedback(null) }}>
            <Plus className="h-4 w-4" /> 新建客户账号
          </Button>
        )}
      />

      {feedback && (
        <div
          className={`mb-4 rounded-lg px-4 py-3 text-sm ring-1 ${
            feedback.kind === 'success'
              ? 'bg-emerald-50 text-emerald-700 ring-emerald-100'
              : 'bg-red-50 text-red-700 ring-red-100'
          }`}
          role="status"
        >
          {feedback.message}
        </div>
      )}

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
                        {can('account:assign') && (
                          <Button variant="ghost" size="sm" className="mt-1 h-7 px-2" onClick={() => openPriceBinding(acc)}>
                            <Receipt className="h-3 w-3" /> 绑定
                          </Button>
                        )}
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
                  <RowActionsMenu
                    items={[
                      ...(role === 'sys_admin' && can('account:manage') ? [{
                        label: impersonatingId === acc.id ? '登录中…' : '登录 OMS',
                        icon: <LogIn className="h-3 w-3" />,
                        disabled: impersonatingId === acc.id || acc.status !== 'active' || !acc.portalUser,
                        onClick: () => void loginAsAccount(acc),
                      }] : []),
                      ...(can('account:manage') ? [{
                        label: '编辑资料',
                        icon: <Pencil className="h-3 w-3" />,
                        onClick: () => openProfile(acc),
                      }] : []),
                      ...(can('account:assign') ? [{
                        label: '权限',
                        icon: <Pencil className="h-3 w-3" />,
                        onClick: () => openEdit(acc),
                      }] : []),
                      ...(can('account:disable') ? [{
                        label: acc.status === 'active' ? '禁用' : '启用',
                        icon: acc.status === 'active' ? <Ban className="h-3 w-3" /> : <Check className="h-3 w-3" />,
                        danger: acc.status === 'active',
                        disabled: statusSavingId === acc.id,
                        onClick: () => void changeAccountStatus(acc),
                      }] : []),
                      ...(can('account:manage') ? [{
                        label: '重置密码',
                        icon: <KeyRound className="h-3 w-3" />,
                        onClick: () => openPasswordReset(acc),
                      }] : []),
                    ]}
                  />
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

      {creating && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-sm" onClick={() => setCreating(false)}>
          <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white shadow-2xl ring-1 ring-border-light" onClick={event => event.stopPropagation()}>
            <div className="border-b border-border-light px-6 py-4">
              <h3 className="font-semibold text-text-primary">新建客户账号</h3>
              <p className="mt-1 text-xs text-text-muted">客户主数据由 ERP 统一创建，同时开通 OMS 登录账号。</p>
            </div>
            <div className="grid grid-cols-1 gap-4 px-6 py-5 sm:grid-cols-2">
              <FormField label="客户代码" hint="可选；留空时由 ERP 自动生成">
                <input
                  className={formInput()}
                  value={createDraft.customerCode}
                  placeholder="如 TKL0001"
                  onChange={event => setCreateDraft(draft => ({ ...draft, customerCode: event.target.value }))}
                />
              </FormField>
              <FormField label="客户名称" required>
                <input className={formInput()} value={createDraft.customerName} onChange={event => setCreateDraft(draft => ({ ...draft, customerName: event.target.value }))} />
              </FormField>
              <FormField label="公司名称">
                <input className={formInput()} value={createDraft.companyName} onChange={event => setCreateDraft(draft => ({ ...draft, companyName: event.target.value }))} />
              </FormField>
              <FormField label="联系人">
                <input className={formInput()} value={createDraft.contactName} onChange={event => setCreateDraft(draft => ({ ...draft, contactName: event.target.value }))} />
              </FormField>
              <FormField label="联系邮箱" required>
                <input
                  type="email"
                  autoComplete="off"
                  className={formInput()}
                  value={createDraft.email}
                  onChange={event => setCreateDraft(draft => ({ ...draft, email: event.target.value }))}
                />
              </FormField>
              <FormField label="联系电话" hint="至少 6 位数字，作为 OMS 登录手机号" required>
                <input
                  type="tel"
                  autoComplete="off"
                  className={formInput()}
                  value={createDraft.contactPhone}
                  placeholder="如 13800138000"
                  onChange={event => setCreateDraft(draft => ({ ...draft, contactPhone: event.target.value }))}
                />
              </FormField>
              <FormField label="客户类型" required>
                <select
                  className={formSelect()}
                  value={createDraft.omsType}
                  onChange={event => {
                    const omsType = event.target.value as CustomerAccountType
                    setCreateDraft(draft => ({ ...draft, omsType, permissionTemplate: omsType }))
                  }}
                >
                  <option value="ecommerce">电商客户</option>
                  <option value="catalog">货盘客户</option>
                  <option value="hybrid">混合客户</option>
                </select>
              </FormField>
              <FormField label="仓库" required>
                <input
                  list="oms-warehouse-options"
                  className={formInput()}
                  value={createDraft.warehouse}
                  placeholder="选择或输入仓库代码"
                  onChange={event => setCreateDraft(draft => ({ ...draft, warehouse: event.target.value }))}
                />
                <datalist id="oms-warehouse-options">
                  <option value="WMS-JHB-01">JHB</option>
                  <option value="WMS-CPT-01">CPT</option>
                  <option value="WMS-DBN-01">DBN</option>
                </datalist>
              </FormField>
              <FormField label="权限模板" required>
                <select className={formSelect()} value={createDraft.permissionTemplate} onChange={event => setCreateDraft(draft => ({ ...draft, permissionTemplate: event.target.value as CustomerAccountType }))}>
                  <option value="ecommerce">电商客户模板</option>
                  <option value="catalog">货盘客户模板</option>
                  <option value="hybrid">混合客户模板</option>
                </select>
              </FormField>
              <FormField label="临时密码" hint="6-128 位" required>
                <input type="password" autoComplete="new-password" className={formInput()} value={createDraft.temporaryPassword} onChange={event => setCreateDraft(draft => ({ ...draft, temporaryPassword: event.target.value }))} />
              </FormField>
              <FormField label="确认临时密码" required>
                <input type="password" autoComplete="new-password" className={formInput()} value={createDraft.confirmPassword} onChange={event => setCreateDraft(draft => ({ ...draft, confirmPassword: event.target.value }))} />
              </FormField>
              {createError && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 sm:col-span-2">{createError}</div>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-light px-6 py-4">
              <Button variant="secondary" onClick={() => setCreating(false)}>取消</Button>
              <Button disabled={createSaving} onClick={() => void createAccount()}>
                {createSaving ? '创建中…' : '创建 ERP 与 OMS 账户'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {profiling && profileDraft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-sm"
          onClick={() => { if (!profileSaving) setProfiling(null) }}
        >
          <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white shadow-2xl ring-1 ring-border-light" onClick={event => event.stopPropagation()}>
            <div className="border-b border-border-light px-6 py-4">
              <h3 className="font-semibold text-text-primary">编辑客户资料 · {profiling.code}</h3>
              <p className="mt-1 text-xs text-text-muted">联系电话变更时，号码可用则更新登录名，重号则使用客户代码登录。</p>
            </div>
            <div className="grid grid-cols-1 gap-4 px-6 py-5 sm:grid-cols-2">
              <FormField label="客户名称" required>
                <input className={formInput()} value={profileDraft.customerName} disabled={profileSaving} onChange={event => setProfileDraft(draft => draft && ({ ...draft, customerName: event.target.value }))} />
              </FormField>
              <FormField label="公司名称">
                <input className={formInput()} value={profileDraft.companyName} disabled={profileSaving} onChange={event => setProfileDraft(draft => draft && ({ ...draft, companyName: event.target.value }))} />
              </FormField>
              <FormField label="联系人">
                <input className={formInput()} value={profileDraft.contactName} disabled={profileSaving} onChange={event => setProfileDraft(draft => draft && ({ ...draft, contactName: event.target.value }))} />
              </FormField>
              <FormField label="联系邮箱">
                <input type="email" autoComplete="off" className={formInput()} value={profileDraft.email} disabled={profileSaving} onChange={event => setProfileDraft(draft => draft && ({ ...draft, email: event.target.value }))} />
              </FormField>
              <FormField label="联系电话" hint="填写时至少 6 位数字">
                <input type="tel" autoComplete="off" className={formInput()} value={profileDraft.contactPhone} disabled={profileSaving} onChange={event => setProfileDraft(draft => draft && ({ ...draft, contactPhone: event.target.value }))} />
              </FormField>
              <FormField label="客户类型" required>
                <select className={formSelect()} value={profileDraft.omsType} disabled={profileSaving} onChange={event => setProfileDraft(draft => draft && ({ ...draft, omsType: event.target.value as CustomerAccountType }))}>
                  <option value="ecommerce">电商客户</option>
                  <option value="catalog">货盘客户</option>
                  <option value="hybrid">混合客户</option>
                </select>
              </FormField>
              <FormField label="仓库" required>
                <input list="oms-warehouse-edit-options" className={formInput()} value={profileDraft.warehouse} disabled={profileSaving} onChange={event => setProfileDraft(draft => draft && ({ ...draft, warehouse: event.target.value }))} />
                <datalist id="oms-warehouse-edit-options">
                  <option value="WMS-JHB-01">JHB</option>
                  <option value="WMS-CPT-01">CPT</option>
                  <option value="WMS-DBN-01">DBN</option>
                </datalist>
              </FormField>
              {profileError && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 sm:col-span-2">{profileError}</div>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-light px-6 py-4">
              <Button variant="secondary" disabled={profileSaving} onClick={() => setProfiling(null)}>取消</Button>
              <Button disabled={profileSaving} onClick={() => void saveProfile()}>
                {profileSaving ? '保存中…' : '保存资料'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {resetting && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-sm"
          onClick={() => { if (!resetSaving) setResetting(null) }}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-white shadow-2xl ring-1 ring-border-light"
            onClick={event => event.stopPropagation()}
          >
            <div className="border-b border-border-light px-6 py-4">
              <h3 className="font-semibold text-text-primary">重置临时密码 · {resetting.code}</h3>
              <p className="mt-1 text-xs text-text-muted">
                保存后现有密码立即失效，客户可直接使用新密码登录。
              </p>
            </div>
            <div className="space-y-4 px-6 py-5">
              <div className="rounded-lg bg-surface-muted px-3 py-2.5 text-xs text-text-secondary">
                登录账号：{resetting.portalUser?.username || resetting.portalUser?.loginEmail || resetting.code}
              </div>
              <FormField label="临时密码" hint="6-128 位" required>
                <input
                  type="password"
                  autoComplete="new-password"
                  className={formInput()}
                  value={resetDraft.temporaryPassword}
                  disabled={resetSaving}
                  onChange={event => setResetDraft(draft => ({ ...draft, temporaryPassword: event.target.value }))}
                />
              </FormField>
              <FormField label="确认临时密码" required>
                <input
                  type="password"
                  autoComplete="new-password"
                  className={formInput()}
                  value={resetDraft.confirmPassword}
                  disabled={resetSaving}
                  onChange={event => setResetDraft(draft => ({ ...draft, confirmPassword: event.target.value }))}
                />
              </FormField>
              {resetError && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{resetError}</div>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-light px-6 py-4">
              <Button variant="secondary" disabled={resetSaving} onClick={() => setResetting(null)}>
                取消
              </Button>
              <Button disabled={resetSaving} onClick={() => void resetTemporaryPassword()}>
                {resetSaving ? '保存中…' : '设置临时密码'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {priceBinding && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-sm" onClick={() => setPriceBinding(null)}>
          <div className="w-full max-w-md rounded-2xl bg-white shadow-2xl ring-1 ring-border-light" onClick={e => e.stopPropagation()}>
            <div className="border-b border-border-light px-6 py-4">
              <h3 className="font-semibold text-text-primary">价格模板绑定 · {priceBinding.code}</h3>
              <p className="mt-1 text-xs text-text-muted">
                为 JHB / CPT / DBN 三个收货地区分别选择价格模板
              </p>
            </div>
            <div className="space-y-4 px-6 py-4">
              {dispatchRules.map(rule => {
                const regionTemplates = getPriceTemplatesForRegion(rule.code)
                return (
                  <FormField
                    key={rule.code}
                    label={regionLabel(rule.code, regionDispatchRules)}
                    hint={`默认配送：${rule.shippingMethod}`}
                  >
                    <select
                      className={formSelect()}
                      value={draftPriceByRegion[rule.code] ?? ''}
                      onChange={e => setDraftPriceByRegion(prev => ({
                        ...prev,
                        [rule.code]: e.target.value || null,
                      }))}
                    >
                      <option value="">该地区默认模板</option>
                      {regionTemplates.map(t => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </FormField>
                )
              })}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-light px-6 py-4">
              <Button variant="secondary" onClick={() => setPriceBinding(null)}>取消</Button>
              <Button onClick={savePriceBinding}>保存绑定</Button>
            </div>
          </div>
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-sm" onClick={() => setEditing(null)}>
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white shadow-2xl ring-1 ring-border-light" onClick={e => e.stopPropagation()}>
            <div className="border-b border-border-light px-6 py-4">
              <h3 className="font-semibold text-text-primary">分配权限 · {editing.code}</h3>
              <p className="mt-1 text-xs text-text-muted">
                类型：{ACCOUNT_TYPE_LABELS[editing.type]} · {editing.email}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" onClick={() => applyTypeTemplate('ecommerce')} className="text-xs text-primary-600 hover:underline">套用电商模板</button>
                <span className="text-text-muted">|</span>
                <button type="button" onClick={() => applyTypeTemplate('catalog')} className="text-xs text-primary-600 hover:underline">套用货盘模板</button>
                <span className="text-text-muted">|</span>
                <button type="button" onClick={() => applyTypeTemplate('hybrid')} className="text-xs text-primary-600 hover:underline">套用混合模板</button>
              </div>
            </div>
            <div className="space-y-4 px-6 py-4">
              {PERMISSION_GROUPS.map(g => (
                <div key={g.label}>
                  <p className="mb-2 text-xs font-semibold text-text-secondary">{g.label}</p>
                  <div className="flex flex-wrap gap-2">
                    {g.permissions.map(p => (
                      <label
                        key={p}
                        className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                          draftPerms.includes(p) ? 'border-primary-400 bg-primary-50 text-primary-800' : 'border-border bg-white text-text-secondary'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={draftPerms.includes(p)}
                          onChange={() => togglePerm(p)}
                          className="rounded border-border text-primary-600"
                        />
                        {p.split(':')[1]}
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-light px-6 py-4">
              <Button variant="secondary" onClick={() => setEditing(null)}>取消</Button>
              <Button onClick={savePerms}>保存权限</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
