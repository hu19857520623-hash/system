import type express from 'express'
import type { PrismaClient } from '@prisma/client'
import bcrypt from 'bcryptjs'
import {
  assertApiWritePermission,
  assertCustomerCode,
  assertCustomerId,
  authenticateApi,
  isLoginAllowed,
  isPortalIdentityActive,
  isStrongPassword,
  issueAccessToken,
  OMS_ROLES,
  requestedUsername,
  requireInternalToken,
  requireSysAdmin,
  SYS_ADMIN_PERMISSIONS,
  type AuthClaims,
  type AuthenticatedRequest,
  type OmsRole,
  withImpersonationOverrides,
} from '../auth.js'
import { ensureConfiguredPortalAdmin, resolvePortalUserForLogin } from '../bootstrap-admin.js'
import { consumeErpImpersonateTicket, resetOmsPortalPassword } from '../erpClient.js'
import { LoginRateLimiter } from '../login-rate-limit.js'
import { assertApiReadAccess } from '../read-access.util.js'
import { parseJson, sendErpError } from './shared.js'

export function registerAuthRoutes(app: express.Express, prisma: PrismaClient) {
  const loginLimiter = new LoginRateLimiter()

  function publicSession(
    token: string,
    claims: AuthClaims,
    identity: PortalIdentity,
  ) {
    return {
      token,
      user: {
        userId: claims.userId,
        customerId: claims.customerId,
        customerCode: claims.customerCode,
        role: claims.role,
        permissions: claims.permissions,
        mustChangePassword: claims.mustChangePassword,
        username: identity.username,
        loginEmail: identity.username,
        email: identity.username,
        name: identity.customerAccount?.name || identity.username,
        type: identity.customerAccount?.type || null,
        warehouse: identity.customerAccount?.warehouse || '',
        impersonatedBy: claims.impersonatedBy ?? null,
      },
    }
  }

  async function loadPortalIdentity(userId: string) {
    return prisma.portalUser.findUnique({
      where: { id: userId },
      include: { customerAccount: true },
    })
  }

  type PortalIdentity = NonNullable<Awaited<ReturnType<typeof loadPortalIdentity>>>

  function currentPermissions(identity: PortalIdentity) {
    if (identity.role === 'sys_admin') return [...SYS_ADMIN_PERMISSIONS]
    return identity.customerAccount
      ? parseJson<string[]>(identity.customerAccount.permissions, [])
      : []
  }

  function claimsForIdentity(identity: PortalIdentity): AuthClaims {
    return {
      userId: identity.id,
      customerId: identity.customerId,
      customerCode: identity.customerAccount?.code ?? null,
      role: identity.role as OmsRole,
      permissions: currentPermissions(identity),
      // Password changes remain available from account settings, but they are
      // not a prerequisite for using OMS.
      mustChangePassword: false,
    }
  }

  function activeIdentity(identity: PortalIdentity | null) {
    return Boolean(identity && OMS_ROLES.includes(identity.role as OmsRole) && isPortalIdentityActive(
      identity.role,
      identity.status,
      identity.customerAccount?.status,
      identity.customerId,
    ))
  }

  async function refreshAuthenticatedIdentity(
    req: AuthenticatedRequest,
    res: express.Response,
  ) {
    const tokenClaims = req.auth
    const identity = await loadPortalIdentity(req.auth!.userId)
    if (
      !identity
      || !activeIdentity(identity)
      || identity.role !== req.auth!.role
      || identity.customerId !== req.auth!.customerId
    ) {
      res.status(401).json({ error: 'Session is no longer active' })
      return false
    }
    req.auth = withImpersonationOverrides(claimsForIdentity(identity), tokenClaims)
    return true
  }

  function authenticateActiveApi(
    req: AuthenticatedRequest,
    res: express.Response,
    next: express.NextFunction,
  ) {
    authenticateApi(req, res, () => {
      void refreshAuthenticatedIdentity(req, res)
        .then(active => {
          if (active) next()
        })
        .catch(error => {
          console.error('[auth status]', error)
          res.status(503).json({ error: 'Authentication service unavailable' })
        })
    })
  }

  app.post('/api/auth/login', async (req, res) => {
    try {
      const username = requestedUsername(req.body)
      const password = String(req.body?.password || '')
      if (!username || !password) {
        return res.status(400).json({ error: '请输入手机号和密码' })
      }
      const rateKey = `${req.ip || req.socket.remoteAddress || 'unknown'}:${username}`
      try {
        loginLimiter.assertAllowed(rateKey)
      } catch (error) {
        if ((error as { status?: number }).status === 429) {
          return res.status(429).json({ error: (error as Error).message })
        }
        throw error
      }
      const portalUser = await resolvePortalUserForLogin(prisma, username)
      if (!portalUser || !OMS_ROLES.includes(portalUser.role as OmsRole) || !isLoginAllowed(
        portalUser.status,
        portalUser.customerAccount?.status,
        await bcrypt.compare(password, portalUser.passwordHash),
        portalUser.role,
        portalUser.customerId,
      )) {
        loginLimiter.recordFailure(rateKey)
        return res.status(401).json({ error: '账号或密码不正确，或账号已停用' })
      }
      loginLimiter.recordSuccess(rateKey)
      const claims = claimsForIdentity(portalUser)
      const now = new Date().toISOString()
      await prisma.$transaction(async tx => {
        await tx.portalUser.update({
          where: { id: portalUser.id },
          data: { lastLoginAt: now },
        })
        if (portalUser.customerId) {
          await tx.customerAccount.update({
            where: { id: portalUser.customerId },
            data: { lastLoginAt: now.slice(0, 19).replace('T', ' ') },
          })
        }
      })
      res.json(publicSession(issueAccessToken(claims, Boolean(req.body?.remember)), claims, portalUser))
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: '登录服务暂不可用' })
    }
  })

  /** ERP 管理员通过短期一次性签名票据免密进入 OMS 客户视角 */
  app.post('/api/auth/impersonate-exchange', async (req, res) => {
    try {
      const ticket = String(req.body?.ticket || '').trim()
      if (!ticket) {
        return res.status(400).json({ error: '缺少免密登录票据' })
      }
      const verified = await consumeErpImpersonateTicket(ticket)
      const account = await prisma.customerAccount.findUnique({
        where: { code: verified.customerCode },
      })
      if (!account) {
        return res.status(404).json({ error: `未找到 OMS 客户账号 ${verified.customerCode}` })
      }
      const portalUser = await prisma.portalUser.findFirst({
        where: { customerId: account.id },
        include: { customerAccount: true },
      })
      if (!portalUser || portalUser.role === 'sys_admin' || !activeIdentity(portalUser)) {
        return res.status(400).json({ error: '该客户 OMS 门户账号未开通或已停用，无法进入客户视角' })
      }

      const erpTag = `erp:${verified.erpAdminUsername || verified.erpAdminUserId}`
      const claims: AuthClaims = {
        ...claimsForIdentity(portalUser),
        mustChangePassword: false,
        impersonatedBy: erpTag,
      }
      res.json({
        ...publicSession(issueAccessToken(claims, false), claims, portalUser),
        impersonatedByLabel: verified.erpAdminRealName || verified.erpAdminUsername,
      })
    } catch (error) {
      sendErpError(res, error)
    }
  })

  app.get('/api/auth/me', authenticateApi, async (req: AuthenticatedRequest, res) => {
    try {
      const portalUser = await loadPortalIdentity(req.auth!.userId)
      if (!portalUser || !activeIdentity(portalUser)) {
        return res.status(401).json({ error: '账号已停用' })
      }
      const claims = withImpersonationOverrides(claimsForIdentity(portalUser), req.auth)
      res.json({
        ...claims,
        username: portalUser.username,
        loginEmail: portalUser.username,
        email: portalUser.username,
        name: portalUser.customerAccount?.name || portalUser.username,
        type: portalUser.customerAccount?.type || null,
        warehouse: portalUser.customerAccount?.warehouse || '',
      })
    } catch (error) {
      console.error('[auth me]', error)
      res.status(503).json({ error: 'Authentication service unavailable' })
    }
  })

  app.post('/api/auth/change-password', authenticateApi, async (req: AuthenticatedRequest, res) => {
    try {
      const currentPassword = String(req.body?.currentPassword || '')
      const newPassword = String(req.body?.newPassword || '')
      if (!isStrongPassword(newPassword)) {
        return res.status(400).json({ error: '新密码须为 6-128 位' })
      }
      const portalUser = await loadPortalIdentity(req.auth!.userId)
      if (
        !portalUser
        || !activeIdentity(portalUser)
        || !(await bcrypt.compare(currentPassword, portalUser.passwordHash))
      ) {
        return res.status(401).json({ error: '当前密码不正确' })
      }
      const updated = await prisma.portalUser.update({
        where: { id: portalUser.id },
        data: {
          passwordHash: await bcrypt.hash(newPassword, 12),
          mustChangePassword: false,
          updatedAt: new Date().toISOString(),
        },
      })
      const claims: AuthClaims = {
        ...claimsForIdentity(portalUser),
        mustChangePassword: false,
      }
      res.json(publicSession(issueAccessToken(claims, Boolean(req.body?.remember)), claims, {
        ...portalUser,
        ...updated,
      }))
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: '密码修改失败' })
    }
  })

  app.post('/api/auth/logout', authenticateApi, (_req, res) => {
    res.json({ ok: true })
  })

  async function resetCustomerTemporaryPassword(
    customerId: string,
    requestedLogin: unknown,
    temporaryPassword: string,
  ) {
    if (!isStrongPassword(temporaryPassword)) {
      return { status: 400, error: '临时密码须为 6-128 位' } as const
    }
    const account = await prisma.customerAccount.findUnique({
      where: { id: customerId },
      include: { portalUser: { select: { username: true } } },
    })
    if (!account) return { status: 404, error: '客户不存在' } as const
    const username = requestedUsername({ username: requestedLogin }) || undefined
    const updated = await resetOmsPortalPassword(account.code, {
      username,
      temporaryPassword,
    })
    return { status: 200, data: updated } as const
  }

  app.post(
    '/api/accounts/:id/impersonate',
    authenticateActiveApi,
    requireSysAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const account = await prisma.customerAccount.findUnique({
          where: { id: String(req.params.id) },
        })
        if (!account) return res.status(404).json({ error: '客户不存在' })

        const portalUser = await prisma.portalUser.findFirst({
          where: { customerId: account.id },
          include: { customerAccount: true },
        })
        if (!portalUser) {
          return res.status(400).json({ error: '该客户尚未开通 OMS 登录账号' })
        }
        if (portalUser.role === 'sys_admin') {
          return res.status(400).json({ error: '不能模拟系统管理员账号' })
        }
        if (!activeIdentity(portalUser)) {
          return res.status(400).json({ error: '该账号已停用，无法登录' })
        }

        const claims = {
          ...claimsForIdentity(portalUser),
          mustChangePassword: false,
          impersonatedBy: req.auth!.userId,
        }
        res.json(publicSession(
          issueAccessToken(claims, true),
          claims,
          portalUser,
        ))
      } catch (error) {
        console.error('[accounts impersonate]', error)
        res.status(500).json({ error: '模拟登录失败' })
      }
    },
  )

  app.post(
    [
      '/api/accounts/:id/reset-temporary-password',
      '/api/accounts/:id/reset-password',
    ],
    authenticateActiveApi,
    requireSysAdmin,
    async (req, res) => {
      try {
        const result = await resetCustomerTemporaryPassword(
          String(req.params.id),
          req.body?.username ?? req.body?.loginEmail,
          String(req.body?.temporaryPassword || ''),
        )
        if ('error' in result) return res.status(result.status).json({ error: result.error })
        res.json(result.data)
      } catch (error) {
        sendErpError(res, error)
      }
    },
  )

  app.post(
    '/api/internal/bootstrap-admin/sync',
    requireInternalToken,
    async (_req, res) => {
      try {
        const result = await ensureConfiguredPortalAdmin(prisma)
        res.json({ ok: true, ...result })
      } catch (error) {
        console.error(error)
        res.status(500).json({ error: String(error) })
      }
    },
  )

  app.post(
    '/api/internal/accounts/:id/reset-temporary-password',
    requireInternalToken,
    async (req, res) => {
      try {
        const result = await resetCustomerTemporaryPassword(
          String(req.params.id),
          req.body?.username ?? req.body?.loginEmail,
          String(req.body?.temporaryPassword || ''),
        )
        if ('error' in result) return res.status(result.status).json({ error: result.error })
        res.json(result.data)
      } catch (error) {
        sendErpError(res, error)
      }
    },
  )

  function collectRequestedCustomerScopes(
    value: unknown,
    ids: string[] = [],
    codes: string[] = [],
  ) {
    if (!value || typeof value !== 'object') return { ids, codes }
    if (Array.isArray(value)) {
      for (const item of value) collectRequestedCustomerScopes(item, ids, codes)
      return { ids, codes }
    }
    const record = value as Record<string, unknown>
    if (record.customerId !== undefined) ids.push(String(record.customerId))
    if (record.customerCode !== undefined) codes.push(String(record.customerCode))
    for (const [key, nested] of Object.entries(record)) {
      if (key !== 'customerId' && key !== 'customerCode') {
        collectRequestedCustomerScopes(nested, ids, codes)
      }
    }
    return { ids, codes }
  }

  app.use('/api', (req: AuthenticatedRequest, res, next) => {
    if (
      req.path === '/health'
      || req.path === '/erp/webhooks/events'
      || /^\/erp\/product-image\/[A-Za-z0-9._-]+$/.test(req.path)
      || /^\/erp\/catalog-image\/(?:products|product-dev)\/[A-Za-z0-9._-]+$/.test(req.path)
    ) {
      next()
      return
    }
    authenticateApi(req, res, async () => {
      try {
        if (!(await refreshAuthenticatedIdentity(req, res))) return
        if (!assertApiWritePermission(req, res)) return
        if (!assertApiReadAccess(req.auth!, req.method, req.path)) return res.status(403).json({ error: '没有读取此项业务的权限，请返回有权访问的页面或联系管理员核对' })
        if (req.auth?.role !== 'sys_admin') {
          const lowerPath = req.path.toLowerCase()
          // 货盘共享池会混在客户本地 inventory-state 里，由 PUT 处理函数剥离，不走整包扫 customerId。
          const skipBodyCustomerSweep = req.method === 'PUT' && lowerPath === '/inventory-state'
          if (!skipBodyCustomerSweep) {
            const requested = collectRequestedCustomerScopes(req.body)
            for (const id of requested.ids) if (!assertCustomerId(req, res, id)) return
            for (const code of requested.codes) if (!assertCustomerCode(req, res, code)) return
          }
          const customerPathMatch =
            req.path.match(/\/customers\/([^/]+)/i)
            || req.path.match(/\/by-customer\/([^/]+)/i)
          if (
            customerPathMatch
            && !assertCustomerCode(req, res, decodeURIComponent(customerPathMatch[1]))
          ) return
          if (
            req.method !== 'GET'
            && (
              lowerPath.startsWith('/accounts')
              || lowerPath.startsWith('/fee-templates')
              || lowerPath.startsWith('/payment-methods')
            )
          ) {
            res.status(403).json({ error: 'System administrator access required' })
            return
          }
          const resourceMatch = req.path.match(/^\/erp\/(inbound|outbound|returns)\/([^/]+)/i)
          if (resourceMatch && resourceMatch[2].toLowerCase() !== 'by-customer') {
            const resourceKind = resourceMatch[1].toLowerCase()
            const resourceNo = decodeURIComponent(resourceMatch[2])
            const owner = resourceKind === 'inbound'
              ? await prisma.inboundOrder.findFirst({
                  where: { inboundNo: resourceNo },
                  select: { customerId: true },
                })
              : resourceKind === 'outbound'
                ? await prisma.outboundOrder.findFirst({
                    where: { outboundNo: resourceNo },
                    select: { customerId: true },
                  })
                : await prisma.returnOrder.findFirst({
                    where: { returnNo: resourceNo },
                    select: { customerId: true },
                  })
            if (!owner || owner.customerId !== req.auth!.customerId) {
              res.status(404).json({ error: '未找到该单据，请核对单号及当前客户' })
              return
            }
          }
        }
        next()
      } catch (error) {
        console.error('[api authorization]', error)
        if (!res.headersSent) {
          res.status(503).json({ error: '暂时无法核对访问权限，请稍后重试' })
        }
      }
    })
  })
}
