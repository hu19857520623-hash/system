import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export interface OmsImpersonateTicketPayload {
  nonce: string
  customerCode: string
  erpAdminUserId: number
  erpAdminUsername: string
  erpAdminRealName: string
  exp: number
}

const TICKET_TTL_SECONDS = 30
const activeNonces = new Map<string, number>()

function pruneExpiredNonces(nowMs = Date.now()) {
  for (const [nonce, exp] of activeNonces.entries()) {
    if (exp <= nowMs) activeNonces.delete(nonce)
  }
}

function getSigningSecret(): string {
  const secret = String(process.env.OMS_INTERNAL_TOKEN || '').trim()
  if (!secret || secret.length < 16) {
    throw new Error('OMS_INTERNAL_TOKEN 未配置或长度不足，无法签发 OMS 客户视角票据')
  }
  return secret
}

function signPayload(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret).update(encodedPayload).digest('hex')
}

export function issueOmsImpersonateTicket(params: {
  customerCode: string
  erpAdminUserId: number
  erpAdminUsername: string
  erpAdminRealName: string
  ttlSeconds?: number
  secretOverride?: string
}): { ticket: string; expiresInSeconds: number; payload: OmsImpersonateTicketPayload } {
  const nowMs = Date.now()
  pruneExpiredNonces(nowMs)

  const ttlSeconds = Math.max(5, Math.min(120, params.ttlSeconds ?? TICKET_TTL_SECONDS))
  const nonce = randomBytes(16).toString('hex')
  const exp = nowMs + ttlSeconds * 1000
  const payload: OmsImpersonateTicketPayload = {
    nonce,
    customerCode: params.customerCode.trim(),
    erpAdminUserId: params.erpAdminUserId,
    erpAdminUsername: params.erpAdminUsername,
    erpAdminRealName: params.erpAdminRealName || params.erpAdminUsername,
    exp,
  }

  const secret = params.secretOverride ?? getSigningSecret()
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = signPayload(encoded, secret)
  activeNonces.set(nonce, exp)

  return {
    ticket: `${encoded}.${sig}`,
    expiresInSeconds: ttlSeconds,
    payload,
  }
}

export function consumeOmsImpersonateTicket(
  ticket: string,
  secretOverride?: string,
): OmsImpersonateTicketPayload | null {
  const raw = String(ticket || '').trim()
  const dotIdx = raw.lastIndexOf('.')
  if (dotIdx <= 0) return null

  const encoded = raw.slice(0, dotIdx)
  const providedSig = raw.slice(dotIdx + 1)
  if (!encoded || !providedSig) return null

  let secret: string
  try {
    secret = secretOverride ?? getSigningSecret()
  } catch {
    return null
  }

  const expectedSig = signPayload(encoded, secret)
  const a = Buffer.from(providedSig, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null

  let payload: OmsImpersonateTicketPayload
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as OmsImpersonateTicketPayload
  } catch {
    return null
  }

  if (!payload?.nonce || !payload?.customerCode || typeof payload.exp !== 'number') {
    return null
  }

  const nowMs = Date.now()
  pruneExpiredNonces(nowMs)
  if (payload.exp <= nowMs) {
    activeNonces.delete(payload.nonce)
    return null
  }

  // 一次性消费：仅当 nonce 仍在活跃池中时允许通过，消费后立即删除
  if (!activeNonces.has(payload.nonce)) {
    return null
  }
  activeNonces.delete(payload.nonce)
  return payload
}
