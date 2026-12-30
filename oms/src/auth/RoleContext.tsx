
import { userFacingError } from '../utils/userFacingError'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  type OmsRole,
  type Permission,
  ROLE_LABELS,
  can,
  canAccessRoute,
} from './permissions'
import type { CustomerAccount } from '../data/mockData'
import {
  getAccountsSnapshot,
  persistAccount,
  subscribeAccounts,
} from './accountStore'
import {
  apiGet,
  apiPost,
  getAdminReturnSession,
  getStoredAuthSession,
  isPersistentAuthSession,
  normalizeAuthSession,
  normalizeSessionUser,
  storeAdminReturnSession,
  storeAuthSession,
  type AuthSession,
  type SessionUser,
} from '../api/client'
import { createSessionAccessRead } from './sessionAccessRead'
import { pageNotice } from '../utils/pageConfirm'

interface RoleContextValue {
  role: OmsRole
  roleLabel: string
  permissions: Permission[]
  isLoggedIn: boolean
  user: SessionUser | null
  userId: string
  userEmail: string
  userName: string
  customerId: string | null
  customerCode: string
  customerType: import('./permissions').CustomerAccountType | null
  warehouse: string
  mustChangePassword: boolean
  authReady: boolean
  authToken: string
  accessError: string
  refreshAccess: () => Promise<void>
  login: (username: string, password: string, remember?: boolean) => Promise<SessionUser>
  exchangeImpersonateTicket: (ticket: string) => Promise<{ user: SessionUser; impersonatedByLabel?: string }>
  impersonateAs: (accountId: string) => Promise<SessionUser>
  restoreAdminSession: () => Promise<void>
  hasAdminReturnSession: boolean
  impersonatedBy: string | null
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>
  logout: () => Promise<void>
  can: (permission: Permission) => boolean
  canAccessRoute: (pathname: string) => boolean
  accounts: CustomerAccount[]
  updateAccount: (id: string, patch: Partial<CustomerAccount>) => void
  toggleAccountStatus: (id: string) => void
}

const RoleContext = createContext<RoleContextValue | null>(null)

export function RoleProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<AuthSession | null>(getStoredAuthSession)
  const [authReady, setAuthReady] = useState(!session)
  const [accessError, setAccessError] = useState('')
  const accessReader = useRef<{ refresh: () => Promise<void> } | null>(null)
  const refreshAccess = useCallback(() => accessReader.current?.refresh() ?? Promise.resolve(), [])
  const [hasAdminReturnSession, setHasAdminReturnSession] = useState(() => Boolean(getAdminReturnSession()))
  const accounts = useSyncExternalStore(subscribeAccounts, getAccountsSnapshot, getAccountsSnapshot)
  const role: OmsRole = session?.user.role ?? 'ecommerce'
  const permissions = session?.user.permissions ?? []

  const clearSession = useCallback(() => {
    storeAuthSession(null)
    setSession(null)
    setAuthReady(true)
  }, [])

  const logout = useCallback(() => {
    const request = getStoredAuthSession()
      ? apiPost<void>('/auth/logout', {}).catch(() => undefined)
      : Promise.resolve()
    clearSession()
    return request
  }, [clearSession])

  useEffect(() => {
    const handleUnauthorized = () => clearSession()
    window.addEventListener('oms:unauthorized', handleUnauthorized)
    return () => window.removeEventListener('oms:unauthorized', handleUnauthorized)
  }, [clearSession])

  useEffect(() => {
    const token = session?.token
    if (!token) { setAccessError(''); return }
    const reader = createSessionAccessRead({
      isCurrent: () => getStoredAuthSession()?.token === token,
      read: async () => {
        const response = await apiGet<unknown>('/auth/me')
        const record = response && typeof response === 'object'
          ? response as Record<string, unknown>
          : null
        return normalizeSessionUser(record?.user ?? response)
      },
      apply: user => {
        const next = { token, user }
        storeAuthSession(next, isPersistentAuthSession())
        setSession(next)
        setAccessError('')
      },
      error: error => {
        const status = (error as { status?: number } | null)?.status
        if (status === 401) clearSession()
        else setAccessError(`登录权限暂未核对。${userFacingError(error)} 可重新核对登录权限后继续。`)
      },
      settled: () => setAuthReady(true),
    })
    accessReader.current = reader
    const refresh = (allowHidden = false) => {
      const stored = getStoredAuthSession()
      if (stored?.token !== token) {
        if (!stored) clearSession()
        else { setAuthReady(false); setSession(stored) }
        return
      }
      if (allowHidden || document.visibilityState !== 'hidden') void reader.refresh()
    }
    const onWake = () => refresh()
    refresh(true)
    window.addEventListener('focus', onWake)
    window.addEventListener('oms:access-stale', onWake)
    window.addEventListener('storage', onWake)
    document.addEventListener('visibilitychange', onWake)
    const timer = window.setInterval(onWake, 30000)
    return () => {
      reader.dispose()
      if (accessReader.current === reader) accessReader.current = null
      window.clearInterval(timer)
      window.removeEventListener('focus', onWake)
      window.removeEventListener('oms:access-stale', onWake)
      window.removeEventListener('storage', onWake)
      document.removeEventListener('visibilitychange', onWake)
    }
  }, [session?.token, clearSession])

  const login = useCallback(async (username: string, password: string, remember = true) => {
    const response = await apiPost<unknown>('/auth/login', { username, password, remember })
    const next = normalizeAuthSession(response)
    storeAdminReturnSession(null)
    setHasAdminReturnSession(false)
    storeAuthSession(next, remember)
    setSession(next)
    setAuthReady(true)
    return next.user
  }, [])

  const exchangeImpersonateTicket = useCallback(async (ticket: string) => {
    const response = await apiPost<Record<string, unknown>>('/auth/impersonate-exchange', { ticket })
    const next = normalizeAuthSession(response)
    storeAdminReturnSession(null)
    setHasAdminReturnSession(false)
    storeAuthSession(next, false)
    setSession(next)
    setAuthReady(true)
    return {
      user: next.user,
      impersonatedByLabel: typeof response?.impersonatedByLabel === 'string'
        ? response.impersonatedByLabel
        : undefined,
    }
  }, [])

  const impersonateAs = useCallback(async (accountId: string) => {
    if (!session || session.user.role !== 'sys_admin') {
      throw new Error('仅系统管理员可模拟登录客户账号')
    }
    storeAdminReturnSession(session)
    setHasAdminReturnSession(true)
    const response = await apiPost<unknown>(`/accounts/${accountId}/impersonate`, {})
    const next = normalizeAuthSession(response)
    storeAuthSession(next, true)
    setSession(next)
    setAuthReady(true)
    return next.user
  }, [session])

  const restoreAdminSession = useCallback(async () => {
    const adminSession = getAdminReturnSession()
    if (!adminSession) throw new Error('无可恢复的管理员会话')
    storeAdminReturnSession(null)
    setHasAdminReturnSession(false)
    storeAuthSession(adminSession, true)
    setSession(adminSession)
    setAuthReady(true)
  }, [])

  const changePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    if (!session) throw new Error('登录状态已失效，请重新登录')
    const remember = isPersistentAuthSession()
    const response = await apiPost<unknown>('/auth/change-password', {
      currentPassword,
      newPassword,
      remember,
    })

    let next: AuthSession
    try {
      next = normalizeAuthSession(response, session.token)
    } catch {
      // Some deployments return only { success: true }; refresh the user so
      // mustChangePassword is still cleared from authoritative server state.
      const me = await apiGet<unknown>('/auth/me')
      const record = me && typeof me === 'object' ? me as Record<string, unknown> : null
      next = {
        token: session.token,
        user: normalizeSessionUser(record?.user ?? me),
      }
    }
    storeAuthSession(next, remember)
    setSession(next)
  }, [session])

  const updateAccount = useCallback((id: string, patch: Partial<CustomerAccount>) => {
    void persistAccount(id, patch).catch(error => {
      pageNotice(userFacingError(`账号保存失败，数据已恢复：${error instanceof Error ? error.message : String(error)}`))
    })
  }, [])

  const toggleAccountStatus = useCallback((id: string) => {
    const current = getAccountsSnapshot().find(account => account.id === id)
    if (!current) return
    void persistAccount(id, {
      status: current.status === 'active' ? 'disabled' : 'active',
    }).catch(error => {
      pageNotice(userFacingError(`账号状态更新失败，数据已恢复：${error instanceof Error ? error.message : String(error)}`))
    })
  }, [])

  const value = useMemo<RoleContextValue>(() => ({
    role,
    roleLabel: ROLE_LABELS[role],
    permissions,
    isLoggedIn: Boolean(session),
    user: session?.user ?? null,
    userId: session?.user.id ?? '',
    userEmail: session?.user.username ?? session?.user.email ?? '',
    userName: session?.user.name ?? '',
    customerId: session?.user.customerId ?? null,
    customerCode: session?.user.customerCode ?? '',
    customerType: session?.user.type ?? null,
    warehouse: session?.user.warehouse ?? '',
    mustChangePassword: Boolean(session?.user.mustChangePassword),
    authReady,
    authToken: session?.token ?? '',
    accessError,
    refreshAccess,
    login,
    exchangeImpersonateTicket,
    impersonateAs,
    restoreAdminSession,
    hasAdminReturnSession,
    impersonatedBy: session?.user.impersonatedBy ?? null,
    changePassword,
    logout,
    can: (permission: Permission) => can(role, permission, permissions),
    canAccessRoute: (pathname: string) => canAccessRoute(role, pathname, permissions),
    accounts,
    updateAccount,
    toggleAccountStatus,
  }), [
    role,
    permissions,
    session,
    authReady,
    accessError,
    refreshAccess,
    login,
    exchangeImpersonateTicket,
    impersonateAs,
    restoreAdminSession,
    hasAdminReturnSession,
    changePassword,
    logout,
    accounts,
    updateAccount,
    toggleAccountStatus,
  ])

  return <RoleContext.Provider value={value}>{children}</RoleContext.Provider>
}

export function useRole() {
  const context = useContext(RoleContext)
  if (!context) throw new Error('useRole must be used within RoleProvider')
  return context
}
