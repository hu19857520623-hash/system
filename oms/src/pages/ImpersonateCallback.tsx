import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useRole } from '../auth/RoleContext'
import { userFacingError } from '../utils/userFacingError'

export default function ImpersonateCallback() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const { exchangeImpersonateTicket } = useRole()
  const [error, setError] = useState('')
  const consumedRef = useRef(false)

  useEffect(() => {
    if (consumedRef.current) return
    consumedRef.current = true
    const ticket = String(params.get('ticket') || '').trim()
    if (!ticket) {
      setError('缺少免密登录票据，请返回 ERP 客户列表重新点击「进入 OMS」。')
      return
    }
    void exchangeImpersonateTicket(ticket)
      .then(() => {
        navigate('/', { replace: true })
      })
      .catch(err => {
        setError(userFacingError(err, undefined, '登录票据无效或已过期，请返回 ERP 重新进入'))
      })
  }, [exchangeImpersonateTicket, navigate, params])

  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-muted p-6">
        <div className="w-full max-w-md rounded-2xl border border-border bg-white p-6 shadow-sm">
          <h1 className="text-base font-semibold text-text-primary">无法进入 OMS 客户视角</h1>
          <p className="mt-2 text-sm text-red-600">{error}</p>
          <div className="mt-5 flex gap-2">
            <button
              type="button"
              className="rounded-lg bg-primary-600 px-4 py-2 text-xs font-medium text-white hover:bg-primary-700"
              onClick={() => navigate('/login', { replace: true })}
            >
              前往 OMS 登录页
            </button>
            <button
              type="button"
              className="rounded-lg border border-border px-4 py-2 text-xs font-medium text-text-secondary hover:bg-surface-muted"
              onClick={() => window.close()}
            >
              关闭窗口
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-muted p-6">
      <div className="rounded-xl border border-border bg-white px-6 py-5 text-sm text-text-secondary shadow-sm">
        正在核验 ERP 授权票据并切换至客户视角，请稍候…
      </div>
    </div>
  )
}
