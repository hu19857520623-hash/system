import 'reflect-metadata'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { FileStoreService } from '../../common/file-store.service'
import * as omsNotifyUtil from '../../common/oms-notify.util'
import { decodeMultipartFilename, WorkOrderService } from './work-order.service'

describe('WorkOrderService regression fixes', () => {
  let tmpDir: string
  let fileStore: FileStoreService

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vas-wo-spec-'))
    fileStore = new FileStoreService().useRoot(tmpDir)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    jest.restoreAllMocks()
  })

  it('decodes Multer latin1-mangled UTF-8 Chinese filenames without double-decoding UTF-8', () => {
    const chinese = '外箱破损照片_新标签.pdf'
    const mangled = Buffer.from(chinese, 'utf8').toString('latin1')
    expect(decodeMultipartFilename(mangled)).toBe(chinese)
    expect(decodeMultipartFilename(chinese)).toBe(chinese)
    expect(decodeMultipartFilename('plain-ascii.jpg')).toBe('plain-ascii.jpg')
  })

  it('rejects replace_label creation with only hasPendingLabelUpload=true and accepts verified staged label attachment', async () => {
    const prisma: any = {
      customer: { findUnique: jest.fn().mockResolvedValue({ id: 10n, customerCode: 'CUS01', customerName: '客户A' }) },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ warehouseCode: 'WMS-JHB-01', status: 1 }) },
    }
    const feeTemplates: any = {
      resolveEffectiveTemplate: jest.fn(),
    }
    const billing: any = { createCharge: jest.fn(), pushCustomerBillingToOms: jest.fn() }
    const opLog: any = { log: jest.fn() }
    const service = new WorkOrderService(prisma, fileStore, feeTemplates, billing, opLog)

    await expect(
      service.createFromOms({
        customerCode: 'CUS01',
        warehouseCode: 'WMS-JHB-01',
        serviceType: 'replace_label',
        sku: 'SKU-1',
        applyQty: 5,
        servicePayload: { operationNote: '更换外箱标' },
        hasPendingLabelUpload: true,
      }),
    ).rejects.toThrow('标签要求或上传新标签')

    const staged = await service.uploadStagedAttachmentFromOms('CUS01', 'customer_label', {
      originalname: Buffer.from('新标签.pdf', 'utf8').toString('latin1'),
      mimetype: 'application/pdf',
      size: 12,
      buffer: Buffer.from('%PDF-1.4 test'),
    })
    expect(staged.fileName).toBe('新标签.pdf')
    expect(staged.token).toBeTruthy()
  })

  it('returns existing work order idempotently when clientRequestId matches', async () => {
    const existingDetail = { id: 1, workOrderNo: 'TKL202612290001', status: 'pending' }
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 10n }]),
      vasWorkOrder: {
        findFirst: jest.fn().mockResolvedValue({ workOrderNo: 'TKL202612290001' }),
        create: jest.fn(),
      },
    }
    const prisma: any = {
      customer: { findUnique: jest.fn().mockResolvedValue({ id: 10n, customerCode: 'CUS01', customerName: '客户A' }) },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ warehouseCode: 'WMS-JHB-01', status: 1 }) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    }
    const service = new WorkOrderService(prisma, fileStore, {} as any, {} as any, { log: jest.fn() } as any)
    const detailSpy = jest.spyOn(service, 'detailByNoForOms').mockResolvedValue(existingDetail as any)

    const res = await service.createFromOms({
      clientRequestId: 'req-idem-001',
      customerCode: 'CUS01',
      warehouseCode: 'WMS-JHB-01',
      serviceType: 'other_service',
      applyQty: 1,
      servicePayload: { serviceDescription: '定制服务' },
    })
    expect(res).toEqual(existingDetail)
    expect(tx.vasWorkOrder.create).not.toHaveBeenCalled()
    expect(detailSpy).toHaveBeenCalledWith('TKL202612290001', 'CUS01')
  })

  it('blocks completion with non-CNY template and returns syncPending when OMS billing push fails', async () => {
    const baseOrder = {
      id: 7n,
      workOrderNo: 'TKL202612290007',
      customerId: 10n,
      omsCustomerCode: 'CUS01',
      warehouseCode: 'WMS-JHB-01',
      serviceType: 'replace_label',
      status: 'processing',
      primarySku: 'SKU-1',
      applyQty: 5,
      actualQty: 5,
      servicePayload: {},
      resultSummary: null,
      checkResult: null,
      diffRemark: null,
    }
    const makeTx = () => ({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 7n }]),
      vasWorkOrder: {
        findUnique: jest.fn().mockResolvedValue(baseOrder),
        update: jest.fn().mockResolvedValue({ ...baseOrder, status: 'completed' }),
      },
      vasWorkOrderAttachment: { findMany: jest.fn().mockResolvedValue([]) },
      vasWorkOrderItem: {
        findMany: jest.fn().mockResolvedValue([{ id: 99n, sku: 'SKU-1' }]),
        update: jest.fn().mockResolvedValue({}),
      },
      vasWorkOrderFee: { create: jest.fn().mockResolvedValue({}) },
      vasWorkOrderLog: { create: jest.fn().mockResolvedValue({}) },
    })

    const txZar = makeTx()
    const prisma: any = {
      sysUser: { findUnique: jest.fn().mockResolvedValue({ id: 1n, username: 'admin', realName: '管理员', roleCode: 'admin', warehouseCode: null }) },
      $transaction: jest.fn(async (cb: any) => cb(txZar)),
    }
    const feeTemplates: any = {
      resolveEffectiveTemplate: jest.fn().mockResolvedValue({
        id: 2,
        templateName: '南非兰特模板',
        customerId: null,
        warehouseCode: 'WMS-JHB-01',
        currency: 'ZAR',
        effectiveAt: new Date('2026-01-01T00:00:00Z'),
        status: 'active',
        version: 1,
        items: [{ serviceType: 'replace_label', enabled: true, billingMode: 'per_piece', unitPrice: 10 }],
      }),
    }
    const billing: any = {
      createCharge: jest.fn().mockResolvedValue({ id: 50, chargeNo: 'CUS01-CHG-001' }),
      pushCustomerBillingToOms: jest.fn().mockResolvedValue(false),
    }
    const opLog: any = { log: jest.fn() }
    const service = new WorkOrderService(prisma, fileStore, feeTemplates, billing, opLog)

    await expect(
      service.complete(7, { actualQty: 5 }, { userId: 1, roleCode: 'admin' }),
    ).rejects.toThrow('仅支持 CNY')
    expect(billing.createCharge).not.toHaveBeenCalled()

    // Now test CNY template with OMS billing push returning false -> syncPending=true & single item actualQty updated
    const txCny = makeTx()
    prisma.$transaction = jest.fn(async (cb: any) => cb(txCny))
    feeTemplates.resolveEffectiveTemplate.mockResolvedValue({
      id: 3,
      templateName: '人民币标准模板',
      customerId: null,
      warehouseCode: 'WMS-JHB-01',
      currency: 'CNY',
      effectiveAt: new Date('2026-01-01T00:00:00Z'),
      status: 'active',
      version: 2,
      items: [{ serviceType: 'replace_label', enabled: true, billingMode: 'per_piece', unitPrice: 10 }],
    })
    jest.spyOn(service, 'detailForErp').mockResolvedValue({ id: 7, status: 'completed' } as any)
    const notifySpy = jest.spyOn(omsNotifyUtil, 'notifyOms').mockResolvedValue(true)

    const result = await service.complete(7, { actualQty: 8 }, { userId: 1, roleCode: 'admin' })
    expect(txCny.vasWorkOrderItem.update).toHaveBeenCalledWith({
      where: { id: 99n },
      data: { actualQty: 8 },
    })
    expect(billing.pushCustomerBillingToOms).toHaveBeenCalledWith(10)
    expect(notifySpy).toHaveBeenCalledWith(
      'work_order.status',
      'CUS01',
      expect.objectContaining({
        workOrderNo: 'TKL202612290007',
        status: 'completed',
        finalAmount: 80,
        finalCurrency: 'CNY',
      }),
    )
    expect(result.syncPending).toBe(true)
    expect(result.warning).toContain('OMS 账务同步暂未完成')
  })

  it('uses Asia/Shanghai (+08:00) date filter bounds and includes items in keyword search', async () => {
    const prisma: any = {
      vasWorkOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    }
    const service = new WorkOrderService(prisma, fileStore, {} as any, {} as any, {} as any)
    await service.listForOms('CUS01', {
      keyword: 'LOC-A01',
      dateFrom: '2026-12-29',
      dateTo: '2026-12-29',
    })

    const where = prisma.vasWorkOrder.findMany.mock.calls[0][0].where
    expect(where.createdAt.gte.toISOString()).toBe('2026-12-28T16:00:00.000Z')
    expect(where.createdAt.lte.toISOString()).toBe('2026-12-29T15:59:59.999Z')
    expect(JSON.stringify(where.OR)).toContain('locationCode')
  })

  it('cleans up uploaded disk file if concurrent status change rejects upload inside FOR UPDATE lock', async () => {
    const prisma: any = {
      sysUser: { findUnique: jest.fn().mockResolvedValue({ id: 1n, username: 'wh', realName: '仓管', roleCode: 'admin', warehouseCode: null }) },
      vasWorkOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 12n,
          workOrderNo: 'TKL202612290012',
          warehouseCode: 'WMS-JHB-01',
          status: 'processing',
        }),
      },
      $transaction: jest.fn(async (cb: any) =>
        cb({
          $queryRaw: jest.fn().mockResolvedValue([{ id: 12n }]),
          vasWorkOrder: {
            findUnique: jest.fn().mockResolvedValue({
              id: 12n,
              workOrderNo: 'TKL202612290012',
              warehouseCode: 'WMS-JHB-01',
              status: 'completed',
            }),
          },
        }),
      ),
    }
    const service = new WorkOrderService(prisma, fileStore, {} as any, {} as any, {} as any)

    await expect(
      service.uploadAttachmentFromErp(
        12,
        'result_photo',
        { originalname: 'photo.jpg', mimetype: 'image/jpeg', size: 10, buffer: Buffer.from('0123456789') },
        { userId: 1, roleCode: 'admin' },
      ),
    ).rejects.toThrow('仅「处理中」状态')

    const woDir = path.join(tmpDir, 'work-orders', 'TKL202612290012')
    const remaining = fs.existsSync(woDir) ? fs.readdirSync(woDir) : []
    expect(remaining).toHaveLength(0)
  })
})
