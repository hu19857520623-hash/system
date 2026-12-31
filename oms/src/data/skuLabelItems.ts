import type { InboundOrder, Product } from './mockData'
import { getCustomerSkuDisplay } from './skuCode'
import type { SkuLabelItem } from './skuLabelPrint'

export function productToSkuLabelItem(product: Product, customerCode?: string): SkuLabelItem {
  const productSku = getCustomerSkuDisplay(product, customerCode)
  const warehouseCode = product.customCode || product.outerBoxBarcode || product.internalSku
  return {
    id: product.id,
    sku: productSku || product.internalSku,
    name: product.name,
    category: product.category || product.categoryPath || '',
    qty: 1,
    template: '默认',
    productCode: product.customerSku || productSku || product.internalSku,
    productSku,
    customCode: product.customCode || '',
    warehouseCode,
    nameEn: product.declaredNameEn || '',
    customerCode: customerCode || '',
    description: product.spec || '',
  }
}

export function inboundOrderToSkuLabelItems(order: InboundOrder, products: Product[], customerCode?: string): SkuLabelItem[] {
  const lines = order.lineItems?.length
    ? order.lineItems
    : [{ sku: order.skuHint || order.inboundNo, name: order.inboundNo, qty: 1, boxNo: 1 }]
  return lines.map((line, index) => {
    const product = products.find(item => item.internalSku === line.sku && (!order.customerId || item.customerId === order.customerId))
    const base = product
      ? productToSkuLabelItem(product, customerCode)
      : {
          id: `${order.id}-${index}`,
          sku: line.sku,
          name: line.name,
          category: '',
          qty: 1,
          template: '默认',
          productCode: line.sku,
          productSku: line.sku,
          customCode: '',
          warehouseCode: line.sku,
          nameEn: '',
          customerCode: customerCode || '',
          description: '',
        }
    return { ...base, id: `${order.id}-${line.boxNo}-${line.sku}-${index}`, boxNo: line.boxNo || null, name: base.name || line.name }
  })
}
