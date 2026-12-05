import { openReturnQtyByOwner } from './return-pipeline-qty.util'
import { inventoryOwnerKey } from '../inventory/inventory-source.util'

describe('open return quantity', () => {
  it('counts an open return and ignores cancelled or completed orders', () => {
    const totals = openReturnQtyByOwner([
      { status: 'pending_arrival', omsCustomerCode: 'TKL9001', returnWarehouse: 'JHB3', items: [{ sku: 'TKL9001-A', quantity: 2 }] },
      { status: 'awaiting_customer', omsCustomerCode: 'TKL9001', returnWarehouse: 'jhb1', items: [{ sku: 'TKL9001-A', quantity: 1 }] },
      { status: 'completed', omsCustomerCode: 'TKL9001', returnWarehouse: 'JHB3', items: [{ sku: 'TKL9001-A', quantity: 9 }] },
      { status: 'cancelled', omsCustomerCode: 'TKL9001', returnWarehouse: 'JHB3', items: [{ sku: 'TKL9001-A', quantity: 4 }] },
    ])
    expect(totals.get(inventoryOwnerKey('TKL9001', 'TKL9001-A', 'WMS-JHB-01'))).toBe(3)
  })
})
