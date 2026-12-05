import { parseRechargeApplication } from './recharge-application.controller'
import { creditCustomer } from './customer-recharge.util'

const valid = {
  rechargeNo: 'RA-0123456789ABCDEF01234567', amount: '120.5', paymentMethodId: 'pm-bank',
  bankReference: 'BANK-1', proofFilename: 'receipt.txt', proofBase64: Buffer.from('%PDF-1.7\nproof').toString('base64'),
}

describe('recharge application input', () => {
  it('normalizes currency, identifies the file from bytes and fixes its download extension', () => {
    expect(parseRechargeApplication(valid)).toMatchObject({ amount: '120.50', proofMime: 'application/pdf', proofFilename: 'receipt.pdf', digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
  })
  it.each([{ amount: '0' }, { amount: '0.001' }, { bankReference: '' }, { proofFilename: '../proof.pdf' }, { proofBase64: Buffer.from('<html>').toString('base64') }])('rejects invalid application fields %p', patch => {
    expect(() => parseRechargeApplication({ ...valid, ...patch })).toThrow()
  })
  it('blocks direct posting of application numbers before touching the database', async () => {
    const db = { $transaction: jest.fn() }
    await expect(creditCustomer(db, 42, { rechargeNo: valid.rechargeNo, amount: 120.5 })).rejects.toThrow('收款审核')
    expect(db.$transaction).not.toHaveBeenCalled()
  })
})
