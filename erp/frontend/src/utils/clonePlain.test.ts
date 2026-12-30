import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import { clonePlain } from './clonePlain'

describe('clonePlain', () => {
  it('clones Vue reactive objects that structuredClone cannot copy', () => {
    const source = reactive({
      id: 'pt-jhb-std',
      handling: { perOrderBase: 8, perUnit: 1.2, perSkuLine: 2 },
    })

    expect(() => structuredClone(source)).toThrow()

    const cloned = clonePlain(source)
    expect(cloned).toEqual({
      id: 'pt-jhb-std',
      handling: { perOrderBase: 8, perUnit: 1.2, perSkuLine: 2 },
    })

    cloned.handling.perOrderBase = 99
    expect(source.handling.perOrderBase).toBe(8)
  })
})
