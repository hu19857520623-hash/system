import assert from 'node:assert/strict'
import test from 'node:test'
import { clampPageSize, DEFAULT_LIST_PAGE_SIZE } from './listPagination'

test('list page size falls back to the default when invalid', () => {
  assert.equal(clampPageSize(10), 10)
  assert.equal(clampPageSize(20), 20)
  assert.equal(clampPageSize(50), 50)
  assert.equal(clampPageSize(100), 100)
  assert.equal(clampPageSize(0), DEFAULT_LIST_PAGE_SIZE)
  assert.equal(clampPageSize(Number.NaN), DEFAULT_LIST_PAGE_SIZE)
})
