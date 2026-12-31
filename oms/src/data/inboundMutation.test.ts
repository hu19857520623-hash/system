import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { getStoredAuthSession, storeAuthSession } from '../api/client'
import { inboundPendingKey } from './inboundPending'
import type { InboundOrder } from './mockData'
import { hydrateAccounts } from '../auth/accountStore'
import { inboundSaveKey, readInboundSave, storeInboundSave, clearInboundSave, requestInboundSave, saveInboundBatch } from './inboundSaveWorkflow'
import { getInboundOrdersSnapshot, setInboundOrders } from './entityStore'
import { inboundMutationFailure, submitInboundToErp, updateInboundOnErp, withdrawInboundOrder,
  voidInboundOrder, reorderInboundOnErp, retryInboundOriginal, resolveInboundOriginal, pendingInboundOperation, readInboundOriginal, refreshInboundsFromErp } from './inboundStore'

const draft: InboundOrder = {
  id: 'oms-one', customerId: 'c1', inboundNo: 'RV-TKL9001-001', source: '客户自发',
  inboundType: '自发头程', deliveryMethod: 'self', stockSource: 'owned', boxCount: 1,
  skuCount: 1, totalQty: 2, receivedQty: 0, status: 'draft', createdAt: '2026-10-16', warehouse: 'jhb1',
  lineItems: [{ sku: 'TKL9001-A', name: '产品一', qty: 2, boxNo: 1 }],
}
const erp = { id: 12, inboundNo: draft.inboundNo, warehouseCode: 'WMS-JHB-01', trackingNo: null,
  revision: 'a'.repeat(64),
  status: 'pending_receipt', omsStatus: 'on_the_way', totalExpectedQty: 2, totalReceivedQty: 0,
  items: [{ sku: 'TKL9001-A', expectedQty: 2, receivedQty: 0, productName: '产品一' }] }

function savedReply(init?: RequestInit) {
  const orders = JSON.parse(String(init?.body))
  return Response.json({ requestId: orders[0].saveRequestId, status: 'confirmed', identities: orders.map((order: any) => ({ id: order.id, inboundNo: order.inboundNo, omsRevision: 'b'.repeat(64) })) })
}

function environment(t: TestContext) {
  const previousFetch = globalThis.fetch
  const descriptors = ['localStorage', 'sessionStorage', 'navigator'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of ['localStorage', 'sessionStorage']) {
    const values = new Map<string, string>()
    Object.defineProperty(globalThis, key, { configurable: true, value: { getItem: (name: string) => values.get(name) ?? null, setItem: (name: string, value: string) => { values.set(name, value) }, removeItem: (name: string) => { values.delete(name) } } })
  }
  const held = new Set<string>()
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (key: string, _options: unknown, fn: (lock: unknown) => unknown) => {
    if (held.has(key)) return fn(null)
    held.add(key); try { return await fn({ name: key }) } finally { held.delete(key) }
  } } } })
  storeAuthSession({ token: 'test-one', user: { id: 'u-one', username: 'test-one', role: 'hybrid', customerId: 'c1', customerCode: 'TKL9001', warehouse: 'jhb1', permissions: ['inbound:read', 'inbound:write'], status: 'active', mustChangePassword: false, name: '测试' } } as any)
  hydrateAccounts([{ id: 'c1', code: 'TKL9001', permissions: [] } as any])
  t.after(() => {
    globalThis.fetch = previousFetch
    setInboundOrders([])
    hydrateAccounts([])
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
}

test('正常提交只保存当前单据，ERP 确认后才转为在途', async t => {
  environment(t)
  const unrelated = { ...draft, id: 'other', inboundNo: 'OTHER', status: 'receiving' as const }
  setInboundOrders([draft, unrelated])
  const calls: string[] = []
  globalThis.fetch = async (input, init) => {
    const path = String(input); calls.push(path)
    if (path === '/api/inbound-orders') {
      const saved = JSON.parse(String(init?.body))
      assert.equal(saved.length, 1)
      assert.equal(saved[0].status, 'on_the_way')
      return savedReply(init)
    }
    assert.equal(getInboundOrdersSnapshot()[0].status, 'draft')
    return Response.json(erp)
  }
  const result = await submitInboundToErp(draft)
  assert.equal(result.ok, true)
  assert.equal(getInboundOrdersSnapshot().find(row => row.id === draft.id)?.status, 'on_the_way')
  assert.equal(getInboundOrdersSnapshot().find(row => row.id === unrelated.id)?.status, 'receiving')
  assert.equal(calls.length, 2)
})

const mutations = [
  { name: '提交', action: (o: InboundOrder) => submitInboundToErp(o), initial: 'draft' as const, erpStatus: 'on_the_way', expected: 'on_the_way' as const },
  { name: '作废', action: (o: InboundOrder) => voidInboundOrder(o, { confirmNotShipped: true }), initial: 'on_the_way' as const, erpStatus: 'cancelled', expected: 'voided' as const },
]
for (const mutation of mutations) test(`${mutation.name}已被 ERP 确认、OMS 回写失败时保留已完成结果和中文核对提示`, async t => {
  environment(t)
  const before = { ...draft, status: mutation.initial, ...(mutation.initial === 'draft' ? {} : { erpRevision: erp.revision }) }
  setInboundOrders([before])
  let erpCalls = 0, omsCalls = 0
  globalThis.fetch = async input => {
    if (String(input) === '/api/inbound-orders') {
      omsCalls++
      return Response.json({ error: 'Storage unavailable' }, { status: 503 })
    }
    erpCalls++
    return Response.json({ ...erp, omsStatus: mutation.erpStatus })
  }
  const result = await mutation.action(before)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.order.status, mutation.expected)
  assert.match(result.warning || '', /OMS 回写失败/)
  assert.match(result.warning || '', /重试原请求.*请勿新建重复单据/)
  assert.doesNotMatch(result.warning || '', /Storage unavailable/)
  assert.equal(getInboundOrdersSnapshot()[0].status, mutation.expected)
  assert.equal(before.status, mutation.initial)
  assert.equal(erpCalls, 1)
  assert.equal(omsCalls, 1)
})

test('ERP 明确拒绝时保留草稿，允许修改后重试', async t => {
  environment(t); setInboundOrders([draft])
  let calls = 0
  globalThis.fetch = async () => { calls++; return Response.json({ error: 'Forbidden' }, { status: 403 }) }
  const result = await submitInboundToErp(draft)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.uncertain, false)
  assert.match(result.error, /没有权限/)
  assert.equal(getInboundOrdersSnapshot()[0].status, 'draft')
  assert.equal(calls, 1)
})

test('传输中断时不把未确认的 ERP 请求称为提交失败或自动重发', async t => {
  environment(t); setInboundOrders([draft])
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new TypeError('Failed to fetch') }
  const result = await submitInboundToErp(draft)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.uncertain, true)
  assert.match(result.error, /结果暂无法确认.*刷新核对.*请勿重复提交/)
  assert.doesNotMatch(result.error, /Failed to fetch|已保留为草稿/)
  assert.equal(calls, 1)
})

test('确认原单不存在后仅创建一次，不把其他拒绝误当成原单不存在', async t => {
  environment(t); setInboundOrders([draft])
  const calls: string[] = []
  globalThis.fetch = async input => {
    const path = String(input); calls.push(path)
    if (path.endsWith('/reactivate')) return Response.json({ error: '未找到入库单' }, { status: 404 })
    return Response.json(path === '/api/inbound-orders' ? { ok: true } : erp)
  }
  assert.equal((await submitInboundToErp(draft)).ok, true)
  assert.equal(calls.filter(path => path === '/api/erp/inbound').length, 1)
})

test('没有客户编码时不发起任何保存或提交', async t => {
  environment(t); hydrateAccounts([])
  globalThis.fetch = async () => { assert.fail('不应请求接口') }
  const result = await submitInboundToErp({ ...draft, customerId: 'unbound' })
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.error, /未绑定客户编码/)
})

test('超时、网关错误及未知状态均保留结果待核对语义', () => {
  for (const status of [0, 408, 500, 502, 503, 504]) {
    const result = inboundMutationFailure(Object.assign(new Error('Request unavailable'), { status }))
    assert.equal(result.uncertain, true)
    assert.match(result.error, /刷新核对/)
    assert.doesNotMatch(result.error, /Request unavailable/)
  }
})

test('下发 ERP 后永久禁止修改、撤回草稿与作废重新下单，未勾选未发货确认禁止作废', async t => {
  environment(t)
  const inTransit = { ...draft, status: 'on_the_way' as const, erpRevision: erp.revision }
  const voided = { ...draft, status: 'voided' as const, erpRevision: erp.revision }
  let calls = 0
  globalThis.fetch = async () => { calls++; return Response.json(erp) }
  assert.equal((await updateInboundOnErp(inTransit)).ok, false)
  assert.equal((await withdrawInboundOrder(inTransit)).ok, false)
  assert.equal((await reorderInboundOnErp(voided)).ok, false)
  const unconfirmedVoid = await voidInboundOrder(inTransit)
  assert.equal(unconfirmedVoid.ok, false)
  if (!unconfirmedVoid.ok) assert.match(unconfirmedVoid.error, /尚未发出/)
  assert.equal(calls, 0)
})

test('作废传输中断时不标为已作废并保留原请求，显式重试按原请求完成作废', async t => {
  environment(t)
  const original = { ...draft, status: 'on_the_way' as const, erpRevision: erp.revision }
  setInboundOrders([original])
  let calls = 0; const bodies: any[] = []
  globalThis.fetch = async (input, init) => {
    if (String(input) === '/api/inbound-orders') {
      assert.equal(JSON.parse(String(init?.body))[0].status, 'voided')
      return savedReply(init)
    }
    bodies.push(JSON.parse(String(init?.body))); calls++
    if (calls === 1) throw new TypeError('Failed to fetch')
    return Response.json({ ...erp, idempotent: true, revision: 'b'.repeat(64), status: 'cancelled', omsStatus: 'voided' })
  }
  const first = await voidInboundOrder(original, { confirmNotShipped: true })
  assert.equal(first.ok, false)
  if (!first.ok) assert.match(first.error, /暂时无法核实仓库作业状态/)
  assert.equal(getInboundOrdersSnapshot()[0].status, 'on_the_way')
  assert.ok(pendingInboundOperation(original).record)
  const second = await voidInboundOrder(original, { confirmNotShipped: true })
  assert.equal(second.ok, false); assert.equal(calls, 1)
  const recovered = await retryInboundOriginal(original)
  assert.equal(recovered.ok, true); assert.deepEqual(bodies[0], bodies[1])
  if (recovered.ok) assert.equal(recovered.order.status, 'voided')
  assert.equal(pendingInboundOperation(original).record, null)
})

test('OMS 回写失败保留原请求，读取不清除，重试不生成新操作标识', async t => {
  environment(t); setInboundOrders([draft])
  let failSave = true; const bodies: string[] = []
  globalThis.fetch = async (input, init) => {
    if (String(input) === '/api/inbound-orders') return failSave ? Response.json({ error: 'Storage unavailable' }, { status: 503 }) : savedReply(init)
    if (init?.method === 'POST') bodies.push(String(init.body))
    return Response.json(erp)
  }
  const first = await submitInboundToErp(draft); assert.equal(first.ok, true)
  assert.ok(pendingInboundOperation(draft).record)
  assert.equal((await readInboundOriginal(draft)).ok, true); assert.ok(pendingInboundOperation(draft).record)
  failSave = false
  assert.equal((await retryInboundOriginal(draft)).ok, true)
  assert.equal(bodies[0], bodies[1]); assert.equal(pendingInboundOperation(draft).record, null)
})

test('版本冲突时作废拒绝并不保留脏记录，且有明确发货记录时前端直接拦截不发起请求', async t => {
  environment(t)
  const inTransit = { ...draft, status: 'on_the_way' as const, erpRevision: 'a'.repeat(64) }
  setInboundOrders([inTransit])
  let calls = 0
  globalThis.fetch = async (_input, init) => {
    calls++; assert.equal(JSON.parse(String(init?.body)).expectedVersion, 'a'.repeat(64))
    return Response.json({ error: '入库单状态已更新，请刷新后重新操作。' }, { status: 409 })
  }
  const shippedBlocked = await voidInboundOrder({ ...inTransit, trackingNo: 'TRACK-001' }, { confirmNotShipped: true })
  assert.equal(shippedBlocked.ok, false); assert.equal(calls, 0)
  if (!shippedBlocked.ok) assert.match(shippedBlocked.error, /已有发货记录/)
  assert.equal((await voidInboundOrder(inTransit, { confirmNotShipped: true })).ok, false)
  assert.equal(calls, 1); assert.equal(pendingInboundOperation(inTransit).record, null)
})

test('入库内容不同时保留原请求，并且不再重试', async t => {
  environment(t); setInboundOrders([draft])
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ error: '原入库操作对应的单据或内容不同，请先核对原操作，不要修改后重试' }, { status: 409 })
  }
  const first = await submitInboundToErp(draft)
  assert.equal(first.ok, false)
  if (!first.ok) assert.match(first.error, /不要重试原请求/)
  assert.equal(pendingInboundOperation(draft).record?.contentChanged, true)
  const second = await retryInboundOriginal(draft)
  assert.equal(second.ok, false)
  assert.equal(calls, 1)
})

test('多页面操作锁阻止第二次提交，存储失败也不发送请求', async t => {
  environment(t); setInboundOrders([draft])
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>(r => { release = r }), started = new Promise<void>(r => { entered = r })
  let calls = 0
  globalThis.fetch = async (input, init) => {
    if (String(input) === '/api/inbound-orders') return savedReply(init)
    calls++; entered(); await gate; return Response.json(erp)
  }
  const first = submitInboundToErp(draft); await started
  const second = await submitInboundToErp(draft)
  assert.equal(second.ok, false); if (!second.ok) assert.equal(second.uncertain, false)
  assert.equal(calls, 1); release(); await first
  const set = localStorage.setItem
  localStorage.setItem = () => { throw Error('quota') }
  const failed = await submitInboundToErp({ ...draft, inboundNo: 'SECOND' })
  assert.equal(failed.ok, false); assert.equal(calls, 1)
  localStorage.setItem = set
})

test('回写期间切换身份，旧失败不得恢复旧缓存或清除原请求', async t => {
  environment(t); setInboundOrders([draft]); const owner = getStoredAuthSession()!
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>(r => { release = r }), started = new Promise<void>(r => { entered = r })
  globalThis.fetch = async input => {
    if (String(input) !== '/api/inbound-orders') return Response.json(erp)
    entered(); await gate; return Response.json({ error: 'Storage unavailable' }, { status: 503 })
  }
  const pending = submitInboundToErp(draft); await started
  storeAuthSession({ ...owner, token: 'another', user: { ...owner.user, id: 'u-two' } })
  const other = { ...draft, id: 'new-login', inboundNo: 'NEW-LOGIN' }; setInboundOrders([other])
  release(); assert.equal((await pending).ok, false)
  assert.deepEqual(getInboundOrdersSnapshot(), [other])
  storeAuthSession(owner); assert.ok(pendingInboundOperation(draft).record)
})

for (const role of ['ecommerce', 'catalog', 'hybrid'] as const) test(`${role}: 撤销入库写权限后所有客户端写入口拒绝且保留原请求`, async t => {
  environment(t); setInboundOrders([draft])
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await submitInboundToErp(draft)
  const original = pendingInboundOperation(draft).record; assert.ok(original)
  const session = getStoredAuthSession()!; storeAuthSession({ ...session, user: { ...session.user, role, permissions: ['inbound:read'] } })
  globalThis.fetch = async () => { assert.fail('只读账号不得发起写请求') }
  for (const action of [submitInboundToErp, updateInboundOnErp, withdrawInboundOrder, voidInboundOrder, reorderInboundOnErp, retryInboundOriginal]) {
    const order = { ...draft, erpRevision: erp.revision, status: (action === reorderInboundOnErp ? 'voided' : 'on_the_way') as InboundOrder['status'] }
    const result = await action(order); assert.equal(result.ok, false)
    if (!result.ok) { assert.equal(result.uncertain, false); assert.match(result.error, /入库查看权限/) }
  }
  assert.deepEqual(pendingInboundOperation(draft).record, original)
  globalThis.fetch = async () => Response.json(erp)
  assert.equal((await readInboundOriginal(draft)).ok, true)
  assert.deepEqual(pendingInboundOperation(draft).record, original)
})

test('列表刷新等待期间离页，旧读取不能覆盖当前入库缓存', async t => {
  environment(t); setInboundOrders([draft])
  let current = true, release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  globalThis.fetch = async () => { entered(); await gate; return Response.json({ items: [{ ...erp, totalExpectedQty: 99 }], total: 1 }) }
  const request = refreshInboundsFromErp('c1', () => current); await started
  const latest = { ...draft, totalQty: 3 }; setInboundOrders([latest]); current = false; release()
  assert.equal(await request, 0); assert.deepEqual(getInboundOrdersSnapshot(), [latest])
})

test('在途入库单自主作废确认后同步为 voided 并清除待核对记录', async t => {
  environment(t)
  const inTransit = { ...draft, status: 'on_the_way' as const, erpRevision: erp.revision }
  setInboundOrders([inTransit])
  let calls = 0
  globalThis.fetch = async (input, init) => {
    if (String(input) === '/api/inbound-orders') return savedReply(init)
    calls++
    const body = JSON.parse(String(init?.body))
    assert.equal(body.confirmNotShipped, true)
    return Response.json({ ...erp, status: 'cancelled', omsStatus: 'voided' })
  }
  const result = await voidInboundOrder(inTransit, { confirmNotShipped: true })
  assert.equal(result.ok, true); if (result.ok) assert.equal(result.order.status, 'voided')
  assert.equal(getInboundOrdersSnapshot()[0].status, 'voided'); assert.equal(calls, 1)
  assert.equal(pendingInboundOperation(inTransit).record, null)
})

test('重试入口遇到损坏原请求时不发请求、不清记录、不覆盖缓存；只读核对仍可用', async t => {
  environment(t); setInboundOrders([draft])
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await submitInboundToErp(draft)
  const original = pendingInboundOperation(draft).record!; assert.ok(original)
  const key = inboundPendingKey('u-one', 'TKL9001', draft.inboundNo)
  const changes = [
    { body: { ...original.body, inboundNo: 'OTHER' } },
    { body: { ...original.body, customerCode: 'OTHER' } },
    { body: { ...original.body, clientRequestId: null } },
    { localOrder: { ...original.localOrder, inboundNo: 'OTHER' } },
    // Internally consistent body/localOrder, but it belongs to a different customer ID.
    { localOrder: { ...original.localOrder, customerId: 'c2' }, body: { ...original.body, customerId: 'c2' } },
  ]
  for (const patch of changes) {
    const raw = JSON.stringify({ ...original, ...patch }); localStorage.setItem(key, raw)
    globalThis.fetch = async () => { assert.fail('损坏原请求不能发送') }
    const result = await retryInboundOriginal(draft); assert.equal(result.ok, false)
    if (!result.ok) { assert.equal(result.uncertain, false); assert.match(result.error, /原入库操作记录无法读取|当前客户或单据不符/) }
    assert.equal(localStorage.getItem(key), raw); assert.deepEqual(getInboundOrdersSnapshot(), [draft])
    assert.ok(pendingInboundOperation(draft).error)
    globalThis.fetch = async (_input, init) => { assert.equal(init?.method, undefined); return Response.json(erp) }
    assert.equal((await readInboundOriginal(draft)).ok, true); assert.equal(localStorage.getItem(key), raw)
    setInboundOrders([draft])
  }
})

async function uncertainCreate(t: TestContext) {
  environment(t); setInboundOrders([draft])
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  assert.equal((await submitInboundToErp(draft)).ok, false)
  const original = pendingInboundOperation(draft).record!
  assert.ok(original)
  return original
}

test('服务器仅查不到回执时保留原记录，不写 OMS、不把旧表单视为已取消', async t => {
  const original = await uncertainCreate(t)
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), `/api/erp/inbound/${draft.inboundNo}/original/check`)
    const body = JSON.parse(String(init?.body))
    assert.deepEqual(body.original, original.body); assert.equal(body.kind, 'create')
    return Response.json({ outcome: 'unresolved', order: null, message: '不能据此认定未执行' })
  }
  const result = await resolveInboundOriginal({ ...draft, totalQty: 99 })
  assert.equal(result.ok, true); if (result.ok) assert.match(result.warning || '', /不能据此认定未执行.*原请求记录仍保留/)
  assert.deepEqual(pendingInboundOperation(draft).record, original); assert.deepEqual(getInboundOrdersSnapshot(), [draft])
})

test('服务器取消响应丢失时保留原记录，再次核对取消回执才清除；不重发创建', async t => {
  const original = await uncertainCreate(t)
  let calls = 0
  globalThis.fetch = async (input, init) => {
    calls++; assert.equal(String(input), `/api/erp/inbound/${draft.inboundNo}/original/cancel`)
    assert.deepEqual(JSON.parse(String(init?.body)).original, original.body)
    throw new TypeError('Failed to fetch')
  }
  assert.equal((await resolveInboundOriginal(draft, true)).ok, false)
  assert.deepEqual(pendingInboundOperation(draft).record, original)
  globalThis.fetch = async input => {
    calls++; assert.equal(String(input), `/api/erp/inbound/${draft.inboundNo}/original/check`)
    return Response.json({ outcome: 'cancelled', order: null, message: '已阻止该原请求继续执行' })
  }
  const result = await resolveInboundOriginal(draft)
  assert.equal(result.ok, true); assert.equal(pendingInboundOperation(draft).record, null)
  assert.equal(calls, 2); assert.deepEqual(getInboundOrdersSnapshot(), [draft])
})

test('取消遇到已完成原请求时只回写最新仓库进度，不撤销或再次执行原业务', async t => {
  await uncertainCreate(t)
  const calls: string[] = []
  globalThis.fetch = async (input, init) => {
    const path = String(input); calls.push(path)
    if (path.endsWith('/original/cancel')) return Response.json({ outcome: 'completed', order: { ...erp, status: 'receiving', omsStatus: 'receiving', totalExpectedQty: 3 }, message: '已找到执行回执' })
    assert.equal(path, '/api/inbound-orders')
    assert.equal(JSON.parse(String(init?.body))[0].status, 'receiving')
    return savedReply(init)
  }
  const result = await resolveInboundOriginal(draft, true)
  assert.equal(result.ok, true); if (result.ok) { assert.equal(result.order.status, 'receiving'); assert.equal(result.order.totalQty, 3) }
  assert.equal(pendingInboundOperation(draft).record, null); assert.equal(calls.length, 2)
})

test('取消未确认作废请求保留原在途单据，不错误标为已作废', async t => {
  environment(t)
  const order = { ...draft, status: 'on_the_way' as const, erpRevision: erp.revision }; setInboundOrders([order])
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await voidInboundOrder(order, { confirmNotShipped: true })
  const original = pendingInboundOperation(order).record!
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/original/cancel')) {
      const body = JSON.parse(String(init?.body)); assert.equal(body.kind, 'cancel'); assert.deepEqual(body.original, original.body)
      return Response.json({ outcome: 'cancelled', order: erp, message: '已阻止该原请求继续执行' })
    }
    assert.equal(String(input), '/api/inbound-orders')
    assert.equal(JSON.parse(String(init?.body))[0].status, 'on_the_way')
    return savedReply(init)
  }
  const result = await resolveInboundOriginal(order, true)
  assert.equal(result.ok, true); if (result.ok) assert.equal(result.order.status, 'on_the_way')
  assert.equal(pendingInboundOperation(order).record, null)
})

test('已完成回执的 OMS 回写仍失败时保留原请求，避免误报恢复完成', async t => {
  const original = await uncertainCreate(t)
  globalThis.fetch = async input => String(input).endsWith('/original/check')
    ? Response.json({ outcome: 'completed', order: erp, message: '已找到执行回执' })
    : Response.json({ error: 'Storage unavailable' }, { status: 503 })
  const result = await resolveInboundOriginal(draft)
  assert.equal(result.ok, true); if (result.ok) assert.equal(result.persistencePending, true)
  assert.deepEqual(pendingInboundOperation(draft).record, original)
})

test('只有入库查看权限可核对回执和读取最新状态，不能取消、回写或清除原记录', async t => {
  const original = await uncertainCreate(t)
  const session = getStoredAuthSession()!; storeAuthSession({ ...session, user: { ...session.user, permissions: ['inbound:read'] } })
  let calls = 0
  globalThis.fetch = async input => {
    calls++; assert.equal(String(input), `/api/erp/inbound/${draft.inboundNo}/original/check`)
    return Response.json({ outcome: 'completed', order: erp, message: '已找到执行回执' })
  }
  assert.equal((await resolveInboundOriginal(draft)).ok, true)
  assert.equal((await resolveInboundOriginal(draft, true)).ok, false)
  assert.equal(calls, 1); assert.deepEqual(pendingInboundOperation(draft).record, original)
})

test('核对等待中切换账号，不清除原请求、不回写前一账号的结果', async t => {
  const original = await uncertainCreate(t)
  globalThis.fetch = async () => {
    const session = getStoredAuthSession()!; storeAuthSession({ ...session, token: 'new-session' })
    return Response.json({ outcome: 'completed', order: erp, message: '已找到执行回执' })
  }
  assert.equal((await resolveInboundOriginal(draft, true)).ok, false)
  assert.deepEqual(pendingInboundOperation(draft).record, original); assert.deepEqual(getInboundOrdersSnapshot(), [draft])
})

const cancelledErp = { ...erp, status: 'cancelled', omsStatus: 'voided', totalExpectedQty: 3, items: [{ ...erp.items[0], expectedQty: 3 }] }
const savedDraft = { ...draft, totalQty: 5, remark: '已保存的计划5件', lineItems: [{ ...draft.lineItems![0], qty: 5 }] }

test('刷新同步时 ERP 已作废入库单统一同步为 voided 并锁定原数据', async t => {
  environment(t); setInboundOrders([{ ...savedDraft, totalQty: 9 }])
  globalThis.fetch = async () => Response.json({ items: [cancelledErp], total: 1, drafts: [], draftReadErrors: [] })
  assert.equal(await refreshInboundsFromErp('c1'), 1)
  const current = getInboundOrdersSnapshot()[0]
  assert.equal(current.status, 'voided'); assert.equal(current.totalQty, 3); assert.equal(current.erpRevision, erp.revision)
})

test('其他页面已作废入库单后，刷新立即同步为 voided 并保留原预报数量', async t => {
  environment(t); setInboundOrders([savedDraft])
  globalThis.fetch = async () => Response.json({ items: [cancelledErp], total: 1, drafts: [], draftReadErrors: [] })
  assert.equal(await refreshInboundsFromErp('c1'), 1)
  assert.equal(getInboundOrdersSnapshot()[0].status, 'voided'); assert.equal(getInboundOrdersSnapshot()[0].totalQty, 3)
})

test('已收货入库单刷新同步采用 ERP 最新数量和状态', async t => {
  environment(t)
  for (const current of [{ ...erp, totalExpectedQty: 7, items: [{ ...erp.items[0], expectedQty: 7 }] }, { ...cancelledErp, totalReceivedQty: 1 }]) {
    setInboundOrders([savedDraft]); globalThis.fetch = async () => Response.json({ items: [current], total: 1 })
    await refreshInboundsFromErp('c1')
    assert.notEqual(getInboundOrdersSnapshot()[0].status, 'draft'); assert.equal(getInboundOrdersSnapshot()[0].totalQty, current.totalExpectedQty)
  }
})

test('刷新等候期间本单已完成新操作，迟到响应不覆盖当前结果', async t => {
  environment(t); setInboundOrders([draft])
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  globalThis.fetch = async () => { entered(); await gate; return Response.json({ items: [cancelledErp], total: 1 }) }
  const pending = refreshInboundsFromErp('c1'); await started
  const latest = { ...draft, status: 'on_the_way' as const, totalQty: 7 }; setInboundOrders([latest]); release()
  assert.equal(await pending, 0); assert.deepEqual(getInboundOrdersSnapshot(), [latest])
})

test('多条入库单刷新同步时，已作废与在途单据分别按 ERP 真实状态更新', async t => {
  environment(t); setInboundOrders([savedDraft])
  globalThis.fetch = async () => Response.json({ items: [cancelledErp, { ...erp, id: 13, inboundNo: 'OTHER' }], total: 2 })
  assert.equal(await refreshInboundsFromErp('c1'), 2)
  assert.equal(getInboundOrdersSnapshot().find(row => row.inboundNo === draft.inboundNo)?.status, 'voided')
  assert.equal(getInboundOrdersSnapshot().find(row => row.inboundNo === 'OTHER')?.status, 'on_the_way')
})

test('原操作回执确认读取ERP最新3件，不借用草稿计划5件改写已完成结果', async t => {
  await uncertainCreate(t); setInboundOrders([savedDraft])
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/original/check')) return Response.json({ outcome: 'completed', order: cancelledErp, message: '原请求已完成' })
    assert.equal(String(input), '/api/inbound-orders')
    const row = JSON.parse(String(init?.body))[0]; assert.equal(row.status, 'voided'); assert.equal(row.totalQty, 3)
    return savedReply(init)
  }
  const result = await resolveInboundOriginal(draft)
  assert.equal(result.ok, true); if (result.ok) { assert.equal(result.order.status, 'voided'); assert.equal(result.order.totalQty, 3) }
  assert.equal(pendingInboundOperation(draft).record, null)
})

test('草稿保存响应丢失保留原文，改动后不发新请求，原文重试读取最新计划而非回放旧计划', async t => {
  environment(t)
  let calls = 0, original: any
  globalThis.fetch = async (_input, init) => { calls++; original = JSON.parse(String(init?.body));throw new TypeError('Failed to fetch') }
  await assert.rejects(saveInboundBatch([draft]))
  const a = readInboundSave(localStorage, 'u-one', 'c1')!
  assert.deepEqual(a.orders, original);assert.ok(a.requestId);assert.equal(calls, 1)
  await assert.rejects(saveInboundBatch([{ ...draft, totalQty: 7 }]), /原草稿保存内容仍待核对/);assert.equal(calls, 1)
  globalThis.fetch = async (input, init) => {
    calls++
    if (String(input) === '/api/inbound-orders') { assert.deepEqual(JSON.parse(String(init?.body)), original);return Response.json({ requestId: a.requestId, status: 'confirmed', replay: true, identities: [{ id: draft.id, inboundNo: draft.inboundNo, omsRevision: 'b'.repeat(64) }] }) }
    return Response.json({ ...draft, totalQty: 9, omsRevision: 'c'.repeat(64) })
  }
  const result = await saveInboundBatch([draft])
  assert.equal(result.currentOrders[0].totalQty, 9);assert.equal(readInboundSave(localStorage, 'u-one', 'c1'), null)
})
test('草稿存储失败先于HTTP发送；损坏原记录保留原始字节且不能被新保存替换', async t => {
  environment(t);let calls = 0
  globalThis.fetch = async () => { calls++;throw Error('should not send') }
  localStorage.setItem(inboundSaveKey('u-one', 'c1'), '{broken')
  await assert.rejects(saveInboundBatch([draft]), /原草稿保存记录无法读取/)
  assert.equal(localStorage.getItem(inboundSaveKey('u-one', 'c1')), '{broken');assert.equal(calls, 0)
  localStorage.removeItem(inboundSaveKey('u-one', 'c1'))
  const old = localStorage.setItem.bind(localStorage)
  localStorage.setItem = () => { throw Error('quota') }
  await assert.rejects(saveInboundBatch([draft]), /未能可靠保存.*没有发送/)
  localStorage.setItem = old;assert.equal(calls, 0)
})
test('只读账号可核对原保存，不能重试或取消；换账号不发送原客户请求', async t => {
  environment(t)
  const id = crypto.randomUUID(), a: any = { version: 1, requestId: id, userId: 'u-one', customerId: 'c1', createdAt: new Date().toISOString(), orders: [{ ...draft, saveRequestId: id }] }
  storeInboundSave(localStorage, a)
  const session = getStoredAuthSession()!
  storeAuthSession({ ...session, user: { ...session.user, permissions: ['inbound:read'] } })
  let calls = 0
  globalThis.fetch = async input => { calls++;assert.match(String(input), /\/check$/);return Response.json({ requestId: id, status: 'unknown', identities: [] }) }
  assert.equal((await requestInboundSave(a, 'check')).status, 'unknown')
  await assert.rejects(requestInboundSave(a, 'submit'), /权限已变化/);await assert.rejects(requestInboundSave(a, 'cancel'), /权限已变化/)
  storeAuthSession({ ...session, user: { ...session.user, id: 'other' } })
  await assert.rejects(requestInboundSave(a, 'check'), /原保存账号/);assert.equal(calls, 1)
  assert.deepEqual(readInboundSave(localStorage, 'u-one', 'c1'), a)
})
test('迟到草稿确认不能清除其他页面替换的原请求', t => {
  environment(t)
  const id = crypto.randomUUID(), a: any = { version: 1, requestId: id, userId: 'u-one', customerId: 'c1', createdAt: new Date().toISOString(), orders: [{ ...draft, saveRequestId: id }] }
  storeInboundSave(localStorage, a)
  const nextId = crypto.randomUUID(), next = { ...a, requestId: nextId, orders: [{ ...draft, saveRequestId: nextId }] }
  localStorage.setItem(inboundSaveKey('u-one', 'c1'), JSON.stringify(next))
  assert.throws(() => clearInboundSave(localStorage, a), /被其他页面改变/)
  assert.deepEqual(readInboundSave(localStorage, 'u-one', 'c1'), next)
})
