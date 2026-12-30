import test from 'node:test'
import assert from 'node:assert/strict'
import { PDFDocument } from 'pdf-lib'
import { buildBarcodeLabelsPdf } from './barcodeLabelPdf.ts'

test('SKU label PDF uses 50x30mm pages and one page per copy', async () => {
  const pdf = await PDFDocument.load(await buildBarcodeLabelsPdf([
    { code: 'TKL005-713091', copies: 2 },
    { code: 'JM233-50', copies: 1 },
  ]))
  assert.equal(pdf.getPageCount(), 3)
  const { width, height } = pdf.getPage(0).getSize()
  assert.ok(Math.abs(width - 50 * 72 / 25.4) < 0.01)
  assert.ok(Math.abs(height - 30 * 72 / 25.4) < 0.01)
})

test('SKU label PDF rejects an empty download', async () => {
  await assert.rejects(buildBarcodeLabelsPdf([{ code: '  ', copies: 2 }]), /没有可下载的 SKU 标签/)
})
