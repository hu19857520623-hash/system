import { WarehouseLocationService } from './warehouse-location.service'

describe('WarehouseLocationService.buildLocationLabelHtml XSS hardening', () => {
  const service = new WarehouseLocationService({} as any, {} as any)

  it('escapes HTML injection in warehouse, zone, and locationCode and avoids external CDN scripts', () => {
    const html = service.buildLocationLabelHtml(
      [
        {
          warehouseCode: 'WMS-JHB-01',
          warehouseName: '<img src=x onerror=alert(1)>',
          zoneName: '<script>alert(2)</script>',
          locationCode: 'A01" onload="alert(3)',
        },
      ],
      false,
    )

    expect(html).not.toContain('<script>alert(2)</script>')
    expect(html).not.toContain('<img src=x onerror=alert(1)>')
    expect(html).not.toContain('onload="alert(3)"')
    expect(html).not.toContain('cdn.jsdelivr.net')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;')
    expect(html).toContain('<svg class="barcode"')
  })
})
