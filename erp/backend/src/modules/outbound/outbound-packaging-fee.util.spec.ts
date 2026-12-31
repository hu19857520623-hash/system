import { calculatePackagingFees } from './outbound-packaging-fee.util'

describe('calculatePackagingFees', () => {
  const carton = { lengthCm: 40, widthCm: 35, heightCm: 30, volumeCbm: 0.042 }

  it('charges each standard carton once from configured unit price', () => {
    const result = calculatePackagingFees({
      cartons: [
        { ...carton, packMode: 'standard', specCode: 'L01', specName: '大号纸箱', unitPrice: 6.5 },
        { ...carton, packMode: 'standard', specCode: 'L01', specName: '大号纸箱', unitPrice: 6.5 },
        { ...carton, packMode: 'standard', specCode: 'M01', specName: '中号纸箱', unitPrice: 4 },
      ],
    })
    expect(result.total).toBe(17)
    expect(result.lines).toHaveLength(3)
  })

  it('waives original and customer cartons when template allows', () => {
    const result = calculatePackagingFees({
      cartons: [
        { ...carton, packMode: 'original' },
        { ...carton, packMode: 'customer' },
      ],
      rule: { originalCartonFree: true, customerCartonFree: true },
    })
    expect(result.total).toBe(0)
  })

  it('rejects custom cartons without a configured rule', () => {
    expect(() => calculatePackagingFees({ cartons: [{ ...carton, packMode: 'custom' }] }))
      .toThrow('自定义纸箱收费规则')
  })

  it('does not invent packaging fees when packing is skipped', () => {
    expect(calculatePackagingFees({ cartons: [], skipPack: true }).total).toBe(0)
  })
})
