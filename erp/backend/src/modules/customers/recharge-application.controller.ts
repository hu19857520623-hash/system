import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Query, Res } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import type { Response } from 'express'
import { CurrentUser } from '../../common/decorators/current-user.decorator'
import { OmsBridge } from '../../common/decorators/oms-bridge.decorator'
import { RequirePerms } from '../../common/decorators/require-perms.decorator'
import { notifyOms } from '../../common/oms-notify.util'
import { PrismaService } from '../../common/prisma/prisma.service'
import { creditCustomer } from './customer-recharge.util'

const maxProofBytes = 3 * 1024 * 1024
const noPattern = /^RA-[A-F0-9]{24}$/
const statuses = ['pending', 'approved', 'rejected']
const listFields = Prisma.sql`a.recharge_no AS rechargeNo, c.customer_code AS customerCode, c.customer_name AS customerName,
  a.amount, a.bank_name AS bankName, a.account_name AS accountName, RIGHT(a.account_number,4) AS accountTail,
  a.bank_reference AS bankReference, a.proof_filename AS proofFilename, a.status,
  a.created_at AS createdAt, a.reviewed_at AS reviewedAt, a.review_note AS reviewNote`

function checkedText(value: unknown, max: number, label: string) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) throw new BadRequestException(`请填写有效的${label}`)
  return text
}

export function parseRechargeApplication(body: Record<string, unknown>) {
  const rechargeNo = checkedText(body.rechargeNo, 30, '申请单号')
  if (!noPattern.test(rechargeNo)) throw new BadRequestException('充值申请单号无效')
  const amount = typeof body.amount === 'string' ? body.amount.trim() : ''
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) throw new BadRequestException('请输入有效充值金额，最多两位小数')
  const paymentMethodId = checkedText(body.paymentMethodId, 50, '银行账户')
  const bankReference = checkedText(body.bankReference, 100, '银行交易流水号').replace(/\s+/g, ' ')
  const name = checkedText(body.proofFilename, 140, '凭证文件名')
  if (/[/\\]/.test(name)) throw new BadRequestException('凭证文件名无效')
  const base64 = typeof body.proofBase64 === 'string' ? body.proofBase64 : ''
  if (!base64 || base64.length > Math.ceil(maxProofBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new BadRequestException('请上传不超过 3 MB 的充值凭证')
  const proof = Buffer.from(base64, 'base64')
  if (!proof.length || proof.length > maxProofBytes || proof.toString('base64') !== base64) throw new BadRequestException('凭证内容无效')
  const proofMime = proof.subarray(0, 5).toString('ascii') === '%PDF-' ? 'application/pdf'
    : proof.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png'
      : proof.subarray(0, 3).equals(Buffer.from([255,216,255])) ? 'image/jpeg' : ''
  if (!proofMime) throw new BadRequestException('凭证须为 PDF、PNG 或 JPEG 文件')
  const extension = proofMime === 'application/pdf' ? '.pdf' : proofMime === 'image/png' ? '.png' : '.jpg'
  const proofFilename = Buffer.from(name.replace(/\.[^.]{1,12}$/, ''), 'utf8').toString('utf8') + extension
  return { rechargeNo, amount: Number(amount).toFixed(2), paymentMethodId, bankReference, proofFilename, proofMime, proof, digest: createHash('sha256').update(proof).digest('hex') }
}

type Bank = { id: string; title: string; bankName: string; accountName: string; accountNumber: string; branch: string | null; swiftCode: string | null }
const bankRevision = (bank: Bank) => createHash('sha256').update(JSON.stringify([bank.id, bank.bankName, bank.accountName, bank.accountNumber, bank.branch, bank.swiftCode])).digest('hex')
type Application = { id: bigint; customerId: bigint; amount: Prisma.Decimal; status: string; paymentMethodId: string; bankReference: string; digest: string; reviewNote: string | null }
const applicationFields = Prisma.sql`id, customer_id AS customerId, amount, status, payment_method_id AS paymentMethodId, bank_reference AS bankReference, proof_sha256 AS digest, review_note AS reviewNote`

@Controller('recharge-applications')
export class RechargeApplicationController {
  constructor(private readonly db: PrismaService) {}

  private banks(tx: Prisma.TransactionClient, id?: string) {
    return tx.$queryRaw<Bank[]>(Prisma.sql`SELECT id, title, bankName, accountName, accountNumber, branch, swiftCode
      FROM oms_paymentmethod WHERE enabled=1 AND type='bank_transfer' AND TRIM(bankName)<>'' AND TRIM(accountName)<>'' AND TRIM(accountNumber)<>''
      ${id ? Prisma.sql`AND id=${id}` : Prisma.empty} ORDER BY sortOrder, id`)
  }

  @OmsBridge()
  @Get('oms/banks')
  async bankAccounts() { return (await this.banks(this.db)).map(bank => ({ ...bank, revision: bankRevision(bank) })) }

  @OmsBridge()
  @Get('oms/:customerCode')
  customerApplications(@Param('customerCode') code: string) {
    return this.db.$queryRaw(Prisma.sql`SELECT ${listFields} FROM customer_recharge_application a
      JOIN customer c ON c.id=a.customer_id WHERE c.customer_code=${code} ORDER BY a.id DESC LIMIT 100`)
  }

  @OmsBridge()
  @Post('oms/:customerCode')
  async submit(@Param('customerCode') code: string, @Body() body: Record<string, unknown>) {
    const p = parseRechargeApplication(body || {})
    return this.db.$transaction(async tx => {
      const [customer] = await tx.$queryRaw<Array<{ id: bigint; status: number }>>`SELECT id,status FROM customer WHERE customer_code=${code} FOR UPDATE`
      if (!customer || customer.status !== 1) throw new NotFoundException('客户不存在或已停用')
      const [existing] = await tx.$queryRaw<Application[]>(Prisma.sql`SELECT ${applicationFields} FROM customer_recharge_application WHERE recharge_no=${p.rechargeNo}`)
      if (existing) {
        if (existing.customerId !== customer.id || Number(existing.amount).toFixed(2) !== p.amount || existing.paymentMethodId !== p.paymentMethodId || existing.bankReference !== p.bankReference || existing.digest !== p.digest) throw new ConflictException('原申请单号已提交其他内容，请核对原单')
        return { rechargeNo: p.rechargeNo, status: existing.status }
      }
      const [bank] = await this.banks(tx, p.paymentMethodId)
      if (!bank) throw new BadRequestException('该收款账户已停用，请重新选择')
      if (body.bankRevision !== bankRevision(bank)) throw new ConflictException('收款账户已变更，请刷新并核对原转账账户')
      await tx.$executeRaw`INSERT INTO customer_recharge_application (recharge_no,customer_id,amount,payment_method_id,bank_name,account_name,account_number,bank_reference,proof_filename,proof_mime,proof_sha256,proof_data)
        VALUES (${p.rechargeNo},${customer.id},${p.amount},${bank.id},${bank.bankName},${bank.accountName},${bank.accountNumber},${p.bankReference},${p.proofFilename},${p.proofMime},${p.digest},${p.proof})`
      return { rechargeNo: p.rechargeNo, status: 'pending' }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  }

  @RequirePerms('budget_credit.view')
  @Get()
  async list(@Query('status') status = 'pending', @Query('page') pageValue = '1') {
    if (!statuses.includes(status) && status !== 'all') throw new BadRequestException('审核状态无效')
    const page = Number(pageValue)
    if (!Number.isInteger(page) || page < 1 || page > 100000) throw new BadRequestException('页码无效')
    const where = status === 'all' ? Prisma.empty : Prisma.sql`WHERE a.status=${status}`
    const [items, count] = await this.db.$transaction([
      this.db.$queryRaw(Prisma.sql`SELECT ${listFields} FROM customer_recharge_application a JOIN customer c ON c.id=a.customer_id ${where} ORDER BY a.id DESC LIMIT 20 OFFSET ${(page - 1) * 20}`),
      this.db.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`SELECT COUNT(*) total FROM customer_recharge_application a ${where}`),
    ])
    return { items, total: Number(count[0]?.total || 0) }
  }

  @RequirePerms('budget_credit.view')
  @Get(':rechargeNo/proof')
  async proof(@Param('rechargeNo') no: string, @Res() res: Response) {
    const [proof] = await this.db.$queryRaw<Array<{ name: string; mime: string; bytes: Uint8Array }>>`SELECT proof_filename AS name,proof_mime AS mime,proof_data AS bytes FROM customer_recharge_application WHERE recharge_no=${no}`
    if (!proof) throw new NotFoundException('充值凭证不存在')
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(proof.name)}`)
    res.type(proof.mime).send(Buffer.from(proof.bytes))
  }

  @RequirePerms('budget_credit.create')
  @Post(':rechargeNo/review')
  async review(@Param('rechargeNo') no: string, @Body() body: Record<string, unknown>, @CurrentUser('userId') actor: number) {
    const status = body?.decision === 'approve' ? 'approved' : body?.decision === 'reject' ? 'rejected' : ''
    if (!status || !Number.isSafeInteger(actor) || actor <= 0) throw new BadRequestException('审核操作无效')
    const note = status === 'rejected' || body.note ? checkedText(body.note, 300, '审核说明') : null
    try {
      const result = await this.db.$transaction(async tx => {
        const [row] = await tx.$queryRaw<Application[]>(Prisma.sql`SELECT ${applicationFields} FROM customer_recharge_application WHERE recharge_no=${no} FOR UPDATE`)
        if (!row) throw new NotFoundException('充值申请不存在')
        if (row.status !== 'pending' && (row.status !== status || row.reviewNote !== note)) throw new ConflictException('该申请已审核，请刷新列表')
        const duplicate = row.status !== 'pending'
        if (!duplicate) {
          await tx.$executeRaw`UPDATE customer_recharge_application SET status=${status},review_note=${note},reviewed_by=${actor},reviewed_at=CURRENT_TIMESTAMP(3),approved_reference=${status === 'approved' ? row.bankReference : null},approved_proof_sha256=${status === 'approved' ? row.digest : null} WHERE id=${row.id}`
          await tx.operationLog.create({ data: { operatorId: BigInt(actor), module: 'billing', action: 'recharge_application_review', targetType: 'customer_recharge_application', targetId: no, detail: { status, note, amount: String(row.amount) } } })
        }
        const credited = status === 'approved' ? await creditCustomer(this.db, Number(row.customerId), { rechargeNo: no, amount: Number(row.amount), paymentMethod: 'bank', remark: '银行转账凭证审核入账' }, actor, tx) : null
        if (duplicate && credited && !credited.duplicate) throw new ConflictException('审核记录与入账记录不一致，请财务核对')
        return { status, duplicate, credited }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 })
      const credit = result.credited
      const synced = !credit || await notifyOms('balance.changed', credit.customerCode, { balance: credit.balance, ...credit.record }).catch(() => false)
      return { status: result.status, duplicate: result.duplicate, syncPending: !synced }
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && String(error.meta?.code) === '1062') throw new ConflictException('同一收款账户的流水号或该凭证已入账，请核对原申请')
      throw error
    }
  }
}
