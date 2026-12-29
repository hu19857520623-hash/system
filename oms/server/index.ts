import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { PrismaClient } from '@prisma/client'
import { getJwtSecret } from './auth.js'
import { ensureConfiguredPortalAdmin } from './bootstrap-admin.js'
import { applicationCache } from './cache.js'
import { resolveOmsCorsOrigins } from './cors.js'
import { localizedErrorResponse } from './error-response.util.js'
import { registerAccountsInventoryRoutes } from './routes/accounts-inventory.routes.js'
import { registerAuthRoutes } from './routes/auth.routes.js'
import { registerBootstrapRoutes } from './routes/bootstrap.routes.js'
import { registerErpCatalogCustomerRoutes } from './routes/erp-catalog-customer.routes.js'
import { registerErpFulfillmentRoutes } from './routes/erp-fulfillment.routes.js'
import { registerOrdersBillingRoutes } from './routes/orders-billing.routes.js'
import { registerWorkOrdersRoutes } from './routes/work-orders.routes.js'
import { sanitizeErrorPayload } from './routes/shared.js'
import { registerWebhookRoutes } from './routes/webhooks.routes.js'

const prisma = new PrismaClient()
const app = express()
app.set('case sensitive routing', true)
const PORT = Number(process.env.API_PORT || 3001)
getJwtSecret()

const corsOrigins = resolveOmsCorsOrigins(process.env.OMS_CORS_ORIGINS, process.env.NODE_ENV)
app.use(cors({ origin: corsOrigins, credentials: true }))
app.use(express.json({
  limit: '15mb',
  verify: (req, _res, buffer) => {
    ;(req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer)
  },
}))

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('X-DNS-Prefetch-Control', 'off')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  const json = res.json.bind(res)
  res.json = ((body: unknown) => json(
    res.statusCode >= 400 ? localizedErrorResponse(sanitizeErrorPayload(body), res.statusCode) : body,
  )) as typeof res.json
  next()
})

// Route registration order matches original auth/middleware semantics verbatim:
// 1. Public login/internal routes + global `/api` auth & scope guard
registerAuthRoutes(app, prisma)
// 2. Health, bootstrap, system messages
registerBootstrapRoutes(app, prisma)
// 3. ERP catalog, customer balance/billing/recharge, announcements, image proxies
registerErpCatalogCustomerRoutes(app, prisma)
// 4. ERP webhook ingress
registerWebhookRoutes(app, prisma)
// 5. ERP inbound, return, outbound, logistics proxies
registerErpFulfillmentRoutes(app, prisma)
// 6. Account provisioning & inventory/product state
registerAccountsInventoryRoutes(app, prisma)
// 7. Outbound/inbound/return/order snapshots, billing, fee templates, SKU mappings, payment methods
registerOrdersBillingRoutes(app, prisma)
// 8. Value-added service work orders (OMS -> ERP bridge)
registerWorkOrdersRoutes(app, prisma)

app.use('/api', (_req, res) => { res.status(404).json({ error: '未找到所需接口，请刷新后重试' }) })
app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(error)
  console.error(error)
  const candidate = Number((error as { status?: number })?.status)
  const status = candidate >= 400 && candidate < 600 ? candidate : 500
  res.status(status).json(localizedErrorResponse({ error: status === 400 ? '请求内容格式有误，请检查输入后重试' : undefined }, status))
})

async function start() {
  if (
    process.env.NODE_ENV === 'production'
    && Buffer.byteLength(String(process.env.OMS_INTERNAL_TOKEN || '').trim(), 'utf8') < 32
  ) {
    throw new Error('OMS_INTERNAL_TOKEN must be configured with at least 32 bytes in production')
  }
  await ensureConfiguredPortalAdmin(prisma)
  const listenHost = String(process.env.LISTEN_HOST || '127.0.0.1').trim() || '127.0.0.1'
  const server = app.listen(PORT, listenHost, () => {
    console.log(`OMS API listening on http://${listenHost}:${PORT}`)
  })
  const shutdown = () => {
    applicationCache.close()
    const forceExit = setTimeout(() => process.exit(1), 10_000)
    forceExit.unref()
    server.close(() => {
      void prisma.$disconnect().finally(() => {
        clearTimeout(forceExit)
        process.exit(0)
      })
    })
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

void start().catch(async error => {
  applicationCache.close()
  console.error('OMS API failed to start', error)
  await prisma.$disconnect()
  process.exit(1)
})
