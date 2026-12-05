import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { apiGet, apiPost } from '../../api/client'
import { Button, Card } from '../ui'
import { formInput } from '../ui/form'
import { formatCurrency } from '../../data/mockData'
import { userFacingError } from '../../utils/userFacingError'

function BankFieldRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* ignore */ }
  }
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border-light py-2 last:border-0">
      <div className="min-w-0">
        <dt className="text-xs text-text-muted">{label}</dt>
        <dd className={`mt-0.5 select-all break-all text-sm font-medium text-text-primary ${mono ? 'font-mono' : ''}`}>{value}</dd>
      </div>
      <button
        type="button"
        onClick={() => void copy()}
        className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-text-secondary hover:bg-white hover:text-text-primary"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  )
}

interface Bank {
  id: string
  title: string
  bankName: string
  accountName: string
  accountNumber: string
  branch?: string
  swiftCode?: string
  revision: string
}

interface Application {
  rechargeNo: string
  amount: string | number
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
  reviewNote?: string
}

const statusLabel = { pending: '待审核', approved: '已入账', rejected: '未通过' }

function readProof(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('凭证读取失败，请重新选择'))
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.readAsDataURL(file)
  })
}

export function RechargeProofPanel({ canSubmit }: { canSubmit: boolean }) {
  const [banks, setBanks] = useState<Bank[]>([])
  const [items, setItems] = useState<Application[]>([])
  const [bankId, setBankId] = useState('')
  const [amount, setAmount] = useState('')
  const [reference, setReference] = useState('')
  const [proof, setProof] = useState<File | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState('')
  const attempt = useRef<string | null>(null)
  const busy = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const bank = banks.find(item => item.id === bankId)

  async function refresh() {
    setLoading(true)
    setError('')
    try {
      const [accounts, applications] = await Promise.all([
        apiGet<Bank[]>('/recharge-applications/banks'),
        apiGet<Application[]>('/recharge-applications'),
      ])
      setBanks(accounts)
      setItems(applications)
      setBankId(value => accounts.some(item => item.id === value) ? value : accounts[0]?.id || '')
    } catch (e) {
      setError(userFacingError(e, undefined, '充值申请读取失败'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void refresh() }, [])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!canSubmit || !bank || !proof || busy.current) return
    if (proof.size < 1 || proof.size > 3 * 1024 * 1024) { setError('请上传不超过 3 MB 的有效凭证'); return }
    busy.current = true
    setSubmitting(true)
    setError('')
    setSubmitted('')
    try {
      attempt.current ||= `RA-${crypto.randomUUID().replace(/-/g, '').slice(0, 24).toUpperCase()}`
      const result = await apiPost<{ rechargeNo: string; status: Application['status'] }>('/recharge-applications', {
        rechargeNo: attempt.current, amount, paymentMethodId: bank.id, bankReference: reference,
        bankRevision: bank.revision,
        proofFilename: proof.name, proofBase64: await readProof(proof),
      })
      setSubmitted(`${result.rechargeNo} · ${statusLabel[result.status]}`)
      attempt.current = null
      setAmount('')
      setReference('')
      setProof(null)
      if (fileInput.current) fileInput.current.value = ''
      await refresh()
    } catch (e) {
      setError(userFacingError(e, undefined, '提交失败，可用原申请重试'))
    } finally {
      busy.current = false
      setSubmitting(false)
    }
  }

  return <div className="grid gap-4 lg:grid-cols-2">
    <Card className="space-y-4 p-6">
      <h2 className="text-base font-semibold">银行转账</h2>
      {banks.length > 1 && <label className="block text-sm">收款账户<select className={formInput()} value={bankId} disabled={submitting} onChange={e => { attempt.current = null; setBankId(e.target.value) }}>{banks.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>}
      {bank ? <dl className="rounded-lg bg-surface-subtle px-4 py-1 text-sm">
        <BankFieldRow label="开户行" value={bank.bankName} />
        <BankFieldRow label="户名" value={bank.accountName} />
        <BankFieldRow label="卡号" value={bank.accountNumber} mono />
        {bank.branch && <BankFieldRow label="开户支行" value={bank.branch} />}
        {bank.swiftCode && <BankFieldRow label="SWIFT" value={bank.swiftCode} mono />}
      </dl> : <p className="text-sm text-text-secondary">{loading ? '正在读取银行账户…' : '暂无可用收款账户'}</p>}
      <form className="space-y-3" onSubmit={submit}>
        <label className="block text-sm">转账金额（人民币）<input className={formInput()} type="number" min="0.01" max="999999999999.99" step="0.01" value={amount} required disabled={submitting} onChange={e => { attempt.current = null; setAmount(e.target.value) }} /></label>
        <label className="block text-sm">银行交易流水号<input className={formInput()} value={reference} maxLength={100} required disabled={submitting} onChange={e => { attempt.current = null; setReference(e.target.value) }} /></label>
        <label className="block text-sm">充值凭证<input className={formInput()} ref={fileInput} type="file" accept="image/png,image/jpeg,application/pdf" required disabled={submitting} onChange={e => { attempt.current = null; setProof(e.target.files?.[0] || null) }} /></label>
        <p className="text-xs text-text-secondary">支持 PDF、PNG、JPEG，最大 3 MB。财务核实到账后增加余额。</p>
        <Button type="submit" disabled={!canSubmit || !bank || submitting}>{submitting ? '提交中…' : '提交收款审核'}</Button>
      </form>
      {submitted && <p role="status" className="text-sm text-emerald-700">{submitted}</p>}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </Card>
    <Card className="p-6">
      <div className="mb-3 flex items-center justify-between gap-2"><h2 className="text-base font-semibold">最近的充值申请</h2><Button size="sm" variant="secondary" disabled={loading || submitting} onClick={() => void refresh()}>刷新</Button></div>
      {items.length ? <ul className="divide-y divide-border-light">{items.map(item => <li key={item.rechargeNo} className="py-3 text-sm">
        <div className="flex flex-wrap justify-between gap-2"><span className="font-mono">{item.rechargeNo}</span><strong>{formatCurrency(Number(item.amount))} · {statusLabel[item.status]}</strong></div>
        <p className="mt-1 text-xs text-text-secondary">{new Date(item.createdAt).toLocaleString()}</p>
        {item.reviewNote && <p className="mt-1 text-text-secondary">{item.reviewNote}</p>}
      </li>)}</ul> : <p className="text-sm text-text-secondary">{loading ? '正在读取申请…' : '暂无充值申请'}</p>}
    </Card>
  </div>
}
