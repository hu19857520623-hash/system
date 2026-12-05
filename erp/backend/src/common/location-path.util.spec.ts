import { locationPath } from './location-path.util'

describe('location path', () => {
  it('uses the complete shelf structure, including level', () => {
    expect(locationPath({ locationCode: 'JHB-A-01-02-03', aisle: 'A', rack: '01', level: '02', bin: '03' })).toBe('A-01-02-03')
  })

  it('rebuilds the path from the location code when shelf fields are incomplete', () => {
    expect(locationPath({ locationCode: 'JHB-A-01-100', aisle: 'A' })).toBe('A-01-100')
    expect(locationPath({ locationCode: 'A-01' })).toBe('A-01')
  })
})
