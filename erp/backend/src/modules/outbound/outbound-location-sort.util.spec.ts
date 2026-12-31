import { compareLocationCode, sortByLocationCode } from './outbound-location-sort.util'

describe('outbound location sort', () => {
  it('orders warehouse locations for pick route', () => {
    expect(compareLocationCode('A01-01', 'A01-02')).toBeLessThan(0)
    expect(sortByLocationCode([
      { locationCode: 'B01-01' },
      { locationCode: 'A01-02' },
      { locationCode: 'A01-01' },
    ]).map((row) => row.locationCode)).toEqual(['A01-01', 'A01-02', 'B01-01'])
  })
})
