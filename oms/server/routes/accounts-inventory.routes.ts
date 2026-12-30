import type express from 'express'
import { Prisma, type PrismaClient } from '@prisma/client'
import { missingRequiredAccountMessage } from '../account-validation.util.js'
import {
  customerScope,
  isStrongPassword,
  normalizeEmail,
  requireSysAdmin,
  SYS_ADMIN_PERMISSIONS,
  type AuthenticatedRequest,
} from '../auth.js'
import { provisionOmsCustomer, updateOmsCustomer, useErpPricingSource } from '../erpClient.js'
import { assertGlobalSkuAvailable, GlobalSkuConflict } from '../global-sku.util.js'
import { deleteInventoryProduct, InventoryWriteError } from '../inventory-write.util.js'
import { isValidPortalLoginPhone, normalizePortalLoginPhone } from '../portal-login.util.js'
import { applyProductAction, readProductAction } from '../product-action.util.js'
import { cancelProductImport, importProductBatch, readProductImport } from '../product-import.util.js'
import { cancelProductSave, readProductSave, saveProductWithReceipt } from '../product-save.util.js'
import { parseJson, sendErpError } from './shared.js'

export function registerAccountsInventoryRoutes(app: express.Express, prisma: PrismaClient) {
  app.post('/api/accounts', requireSysAdmin, async (req, res) => {
    if (useErpPricingSource()) {
      return res.status(410).json({ error: '客户账户管理已合并至 ERP 客户列表，请前往 ERP 维护' })
    }
    try {
      const body = req.body as {
        customerCode?: string
        customerName?: string
        companyName?: string
        contactEmail?: string
        contactName?: string
        contactPhone?: string
        omsType?: 'ecommerce' | 'catalog' | 'hybrid'
        warehouse?: string
        permissions?: string[]
        permissionTemplate?: 'ecommerce' | 'catalog' | 'hybrid'
        username?: string
        loginEmail?: string
        temporaryPassword?: string
      }
      const requiredError = missingRequiredAccountMessage(body)
      if (requiredError) return res.status(400).json({ error: requiredError })
      const contactPhone = String(body.contactPhone || '').trim()
      if (!isValidPortalLoginPhone(normalizePortalLoginPhone(contactPhone))) {
        return res.status(400).json({ error: '联系电话须为至少 6 位数字，作为 OMS 登录手机号' })
      }
      const customerCode = String(body.customerCode || '').trim()
      if (customerCode && (customerCode.length > 30 || !/^[A-Za-z0-9_-]+$/.test(customerCode))) {
        return res.status(400).json({ error: '客户代码最多 30 位，且只能包含字母、数字、下划线和短横线' })
      }
      if (String(body.customerName).trim().length > 200) {
        return res.status(400).json({ error: '客户名称最多 200 个字符' })
      }
      if (String(body.companyName || '').trim().length > 200) {
        return res.status(400).json({ error: '公司名称最多 200 个字符' })
      }
      if (String(body.contactName || '').trim().length > 50) {
        return res.status(400).json({ error: '联系人最多 50 个字符' })
      }
      if (contactPhone.length > 30) {
        return res.status(400).json({ error: '联系电话最多 30 个字符' })
      }
      if (String(body.warehouse).trim().length > 100) {
        return res.status(400).json({ error: '仓库编码最多 100 个字符' })
      }
      if (!['ecommerce', 'catalog', 'hybrid'].includes(String(body.omsType))) {
        return res.status(400).json({ error: '客户类型无效' })
      }
      const contactEmail = normalizeEmail(body.contactEmail)
      if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
        return res.status(400).json({ error: '联系邮箱格式无效' })
      }
      if (contactEmail.length > 120) {
        return res.status(400).json({ error: '联系邮箱最多 120 个字符' })
      }
      if (!isStrongPassword(String(body.temporaryPassword))) {
        return res.status(400).json({ error: '临时密码须为 6-128 位' })
      }
      const hasPermissions = body.permissions !== undefined
      const permissionTemplate = String(body.permissionTemplate || '').trim()
      if (hasPermissions && !Array.isArray(body.permissions)) {
        return res.status(400).json({ error: '权限列表格式无效，请重新选择权限模板' })
      }
      if (permissionTemplate && !['ecommerce', 'catalog', 'hybrid'].includes(permissionTemplate)) {
        return res.status(400).json({ error: '权限模板无效' })
      }
      if (hasPermissions && permissionTemplate) {
        return res.status(400).json({ error: '权限模板与显式权限只能选择一种' })
      }
      if (!hasPermissions && !permissionTemplate) {
        return res.status(400).json({ error: '请选择权限模板或显式权限' })
      }
      const allowedCustomerPermissions = new Set<string>(
        SYS_ADMIN_PERMISSIONS.filter(permission => !permission.startsWith('account:')),
      )
      const permissions = Array.isArray(body.permissions)
        ? [...new Set(body.permissions.map(String))]
        : undefined
      if (permissions?.some(permission => !allowedCustomerPermissions.has(permission))) {
        return res.status(400).json({ error: '权限列表包含无效或管理员专属权限' })
      }

      const provisioned = await provisionOmsCustomer({
        ...(customerCode ? { customerCode } : {}),
        customerName: String(body.customerName).trim(),
        companyName: String(body.companyName || '').trim() || undefined,
        contactEmail,
        contactName: String(body.contactName || '').trim() || undefined,
        contactPhone,
        omsType: body.omsType!,
        warehouse: String(body.warehouse).trim(),
        ...(permissions
          ? { permissions }
          : { permissionTemplate: permissionTemplate as 'ecommerce' | 'catalog' | 'hybrid' }),
        temporaryPassword: String(body.temporaryPassword),
      })
      res.status(201).json(provisioned)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.patch('/api/accounts/:id', requireSysAdmin, async (req, res) => {
    if (useErpPricingSource()) {
      return res.status(410).json({ error: '客户账户管理已合并至 ERP 客户列表，请前往 ERP 维护' })
    }
    try {
      const accountId = String(req.params.id)
      const existing = await prisma.customerAccount.findUnique({ where: { id: accountId } })
      if (!existing) return res.status(404).json({ error: '客户不存在' })

      const patch = req.body as Record<string, unknown>
      const erpPatch: Parameters<typeof updateOmsCustomer>[1] = {}
      const customerName = patch.customerName ?? patch.name
      const companyName = patch.companyName
      const contactName = patch.contactName ?? patch.contact
      const contactEmail = patch.contactEmail ?? patch.email
      const omsType = patch.omsType ?? patch.type

      if (customerName !== undefined) {
        const value = String(customerName).trim()
        if (!value || value.length > 200) {
          return res.status(400).json({ error: '客户名称须为 1-200 个字符' })
        }
        erpPatch.customerName = value
      }
      if (companyName !== undefined) {
        const value = String(companyName).trim()
        if (value.length > 200) return res.status(400).json({ error: '公司名称最多 200 个字符' })
        erpPatch.companyName = value
      }
      if (contactName !== undefined) {
        const value = String(contactName).trim()
        if (value.length > 50) return res.status(400).json({ error: '联系人最多 50 个字符' })
        erpPatch.contactName = value
      }
      if (contactEmail !== undefined) {
        const value = normalizeEmail(contactEmail)
        if (value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          return res.status(400).json({ error: '联系邮箱格式无效' })
        }
        erpPatch.contactEmail = value
      }
      if (patch.contactPhone !== undefined) {
        const value = String(patch.contactPhone).trim()
        if (value.length > 30) return res.status(400).json({ error: '联系电话最多 30 个字符' })
        erpPatch.contactPhone = value
      }
      if (patch.status !== undefined) {
        if (patch.status === 'active' || patch.status === 1 || patch.status === true) {
          erpPatch.status = 1
        } else if (patch.status === 'disabled' || patch.status === 0 || patch.status === false) {
          erpPatch.status = 0
        } else {
          return res.status(400).json({ error: '账号状态无效' })
        }
      }
      if (omsType !== undefined) {
        const value = String(omsType)
        if (!['ecommerce', 'catalog', 'hybrid'].includes(value)) {
          return res.status(400).json({ error: '客户类型无效' })
        }
        erpPatch.omsType = value as 'ecommerce' | 'catalog' | 'hybrid'
      }
      if (patch.warehouse !== undefined) {
        const value = String(patch.warehouse).trim()
        if (!value || value.length > 100) return res.status(400).json({ error: '仓库编码无效' })
        erpPatch.warehouse = value
      }
      if (patch.permissions !== undefined) {
        if (!Array.isArray(patch.permissions)) {
          return res.status(400).json({ error: '权限列表格式无效' })
        }
        erpPatch.permissions = patch.permissions.map(String)
      }
      if (patch.permissionTemplate !== undefined) {
        erpPatch.permissionTemplate = String(patch.permissionTemplate).trim()
      }
      if (Object.keys(erpPatch).length > 0) {
        await updateOmsCustomer(existing.code, erpPatch)
      }

      const localData: Record<string, unknown> = {}
      if (patch.priceTemplateId !== undefined) {
        localData.priceTemplateId = patch.priceTemplateId == null
          ? null
          : String(patch.priceTemplateId)
      }
      if (patch.priceTemplateByRegion !== undefined) {
        localData.priceTemplateByRegion = JSON.stringify(patch.priceTemplateByRegion)
      }
      if (Object.keys(localData).length > 0) {
        await prisma.customerAccount.update({ where: { id: accountId }, data: localData })
      }
      const updated = await prisma.customerAccount.findUniqueOrThrow({
        where: { id: accountId },
        include: {
          portalUser: {
            select: {
              username: true,
              status: true,
              mustChangePassword: true,
              lastLoginAt: true,
            },
          },
        },
      })
      res.json({
        ...updated,
        portalUser: updated.portalUser
          ? { ...updated.portalUser, mustChangePassword: false }
          : null,
        permissions: parseJson(updated.permissions, []),
        priceTemplateByRegion: updated.priceTemplateByRegion
          ? parseJson<Record<string, string | null>>(updated.priceTemplateByRegion, {})
          : undefined,
      })
    } catch (e) {
      sendErpError(res, e)
    }
  })

  function inventoryProductStateData(product: Record<string, unknown>, scopedCustomerId?: string | null) {
    return {
      customerId: scopedCustomerId ?? (product.customerId as string | null | undefined) ?? null,
      internalSku: String(product.internalSku),
      customerSku: String(product.customerSku || '').trim(),
      name: String(product.name),
      spec: String(product.spec),
      image: String(product.image ?? '').trim(),
      price: Number(product.price),
      cost: Number(product.cost),
      availableQty: Number(product.availableQty),
      lockedQty: Number(product.lockedQty),
      customCode: (product.customCode as string | null | undefined) ?? null,
      category: String(product.category),
      categoryPath: String(product.categoryPath),
      weight: String(product.weight),
      weightKg: Number(product.weightKg),
      lengthCm: Number(product.lengthCm),
      widthCm: Number(product.widthCm),
      heightCm: Number(product.heightCm),
      inCatalog: Boolean(product.inCatalog),
      productStatus: String(product.productStatus),
      productSource: product.productSource === 'manual' || product.productSource === 'import'
        ? product.productSource
        : null,
      hasBattery: Boolean(product.hasBattery),
      certUploaded: Boolean(product.certUploaded),
      hasBoxSpec: Boolean(product.hasBoxSpec),
      outerBoxBarcode: (product.outerBoxBarcode as string | null | undefined) ?? null,
      declaredNameEn: String(product.declaredNameEn),
      declaredNameCn: String(product.declaredNameCn),
      declaredValue: Number(product.declaredValue),
      unit: String(product.unit),
    }
  }

  // Older full snapshots must not overwrite server-owned stock or purchase records.
  app.put('/api/inventory-state', (_req, res) => {
    res.status(409).json({ error: '旧版库存快照不能保存库存或采购数量，请刷新页面；商品请在商品管理保存，库存请使用同步ERP' })
  })

  const oldProductWriteMessage = '旧版商品快照不能直接保存资料或状态，请刷新页面；资料请在商品表单保存，审核、废弃和恢复请使用当前列表操作'
  app.put('/api/inventory-products', (_req, res) => res.status(409).json({ error: oldProductWriteMessage }))

  for (const [method, suffix] of [['get', ''], ['post', ''], ['post', '/cancel']] as const) {
    app[method](`/api/inventory-products/actions/:requestId${suffix}`, async (req, res) => {
      const auth = (req as AuthenticatedRequest).auth
      if (!auth || !(auth.role === 'sys_admin' || auth.permissions.includes('product:write'))) return res.status(403).json({ error: '请使用有商品维护权限的原账号核对商品操作' })
      try {
        return res.json(method === 'get' ? await readProductAction(prisma, req.params.requestId, auth)
          : await applyProductAction(prisma, req.params.requestId, req.body, auth, assertInventorySkuAvailable, suffix === '/cancel'))
      } catch (error) {
        if (error instanceof InventoryWriteError) return res.status(error.status).json({ error: error.message })
        if (error instanceof GlobalSkuConflict) return res.status(400).json({ error: error.message })
        sendErpError(res, error)
      }
    })
  }

  for (const [method, suffix] of [['get', ''], ['post', ''], ['post', '/cancel']] as const) {
    app[method](`/api/inventory-products/saves/:customerId/:requestId${suffix}`, async (req, res) => {
      const auth = (req as AuthenticatedRequest).auth, customer = String(req.params.customerId || '')
      if (!auth || !(auth.role === 'sys_admin' || auth.permissions.includes('product:write')) || (auth.role !== 'sys_admin' && auth.customerId !== customer)) return res.status(403).json({ error: '请使用有商品维护权限的原账号核对保存结果' })
      try {
        return res.json(method === 'get' ? await readProductSave(prisma, req.params.requestId, auth.userId, customer)
          : suffix === '/cancel' ? await cancelProductSave(prisma, req.params.requestId, auth.userId, customer)
            : await saveProductWithReceipt(prisma, req.params.requestId, req.body, auth.userId, customer, inventoryProductStateData, assertInventorySkuAvailable))
      } catch (error) {
        if (error instanceof InventoryWriteError) return res.status(error.status).json({ error: error.message })
        if (error instanceof GlobalSkuConflict) return res.status(400).json({ error: error.message })
        sendErpError(res, error)
      }
    })
  }

  for (const [method, suffix] of [['get', ''], ['post', ''], ['post', '/cancel']] as const) {
    app[method](`/api/inventory-products/imports/:requestId${suffix}`, async (req, res) => {
      const auth = (req as AuthenticatedRequest).auth
      if (!auth?.customerId || !auth.permissions.includes('product:write')) return res.status(403).json({ error: '请使用有商品维护权限的原客户账号核对导入批次' })
      try {
        const result = method === 'get'
          ? await readProductImport(prisma, req.params.requestId, auth.userId, auth.customerId)
          : suffix === '/cancel'
            ? await cancelProductImport(prisma, req.params.requestId, auth.userId, auth.customerId)
            : await importProductBatch(prisma, req.params.requestId, req.body?.products, auth.userId, auth.customerId, inventoryProductStateData, assertInventorySkuAvailable)
        return res.json(result)
      } catch (error) {
        if (error instanceof InventoryWriteError) return res.status(error.status).json({ error: error.message })
        if (error instanceof GlobalSkuConflict) return res.status(400).json({ error: error.message })
        sendErpError(res, error)
      }
    })
  }

  async function assertInventorySkuAvailable(db: any, data: any, id: string) {
    const account = data.customerId ? await db.customerAccount.findUnique({ where: { id: data.customerId }, select: { code: true } }) : null
    const mirrors = await db.$queryRaw(Prisma.sql`SELECT sku FROM product WHERE sku = ${data.internalSku} AND (customer_sku = ${data.customerSku} OR customer_sku IS NULL) AND ((remark LIKE ${`%OMS客户:${account?.code || '__none__'} ·%`} OR remark = ${`OMS客户:${account?.code || '__none__'}`}) OR (${Boolean(data.inCatalog)} AND sku NOT REGEXP '^TKL[0-9]+-')) LIMIT 1`) as Array<{ sku: string }>
    await assertGlobalSkuAvailable(db, { sku: data.internalSku, customerSku: data.customerSku, excludeOmsId: id, excludeErpSku: mirrors[0]?.sku })
  }

  /** Persist one product card without making unchanged legacy duplicate cards block the operation. */
  app.put('/api/inventory-state/products/:id', (req, res) => {
    if (!req.body?.product || req.body.product.id !== req.params.id) return res.status(400).json({ error: '商品卡ID无效，请刷新后重新打开' })
    return res.status(409).json({ error: oldProductWriteMessage })
  })

  app.delete('/api/inventory-state/products/:id', async (req, res) => {
    try {
      await deleteInventoryProduct(prisma, String(req.params.id || '').trim(), customerScope(req as AuthenticatedRequest))
      res.status(204).end()
    } catch (error) {
      if (error instanceof InventoryWriteError) return res.status(error.status).json({ error: error.message })
      sendErpError(res, error)
    }
  })

  /**
   * Remove only obsolete ERP catalog mirrors created before stock source was
   * synchronized. Normal inventory rows cannot be deleted through this route.
   */
  app.delete('/api/inventory-state/inventory/:id', (_req, res) => {
    res.status(409).json({ error: '库存镜像由ERP维护，请刷新页面后使用同步ERP核对，不能直接删除库存记录' })
  })
}
