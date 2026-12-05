import test from 'node:test'
import assert from 'node:assert/strict'
import { returnQtyForSku } from './returnQty.ts'

test('未完成退件计入退件数，草稿、作废和已完成不计入', () => {
  const orders = [
    { customerId: 'c1', status: 'pending_arrival', returnWarehouse: 'JHB3', lineItems: [{ sku: 'TKL9001-A', qty: 2 }] },
    { customerId: 'c1', status: 'awaiting_customer', returnWarehouse: 'jhb1', lineItems: [{ sku: 'TKL9001-A', qty: 1 }, { sku: 'TKL9001-B', qty: 4 }] },
    { customerId: 'c1', status: 'draft', returnWarehouse: 'JHB3', lineItems: [{ sku: 'TKL9001-A', qty: 8 }] },
    { customerId: 'c1', status: 'completed', returnWarehouse: 'JHB3', lineItems: [{ sku: 'TKL9001-A', qty: 5 }] },
    { customerId: 'c2', status: 'pending_arrival', returnWarehouse: 'JHB3', lineItems: [{ sku: 'TKL9001-A', qty: 7 }] },
  ]
  assert.equal(returnQtyForSku(orders, { customerId: 'c1', sku: 'TKL9001-A', warehouse: 'jhb1' }), 3)
  assert.equal(returnQtyForSku(orders, { customerId: 'c1', sku: 'TKL9001-B', warehouse: 'jhb1' }), 4)
})
