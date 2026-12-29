import assert from 'node:assert/strict'
import test from 'node:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server'
import Accounts from './Accounts'
import { RoleProvider } from '../auth/RoleContext'
import { storeAuthSession, type AuthSession } from '../api/client'
import { hydrateAccounts } from '../auth/accountStore'
import type { CustomerAccountDto } from '../api/types'

const storage = () => {
  const rows = new Map<string, string>()
  return {
    getItem: (key: string) => rows.get(key) || null,
    setItem: (key: string, value: string) => { rows.set(key, value) },
    removeItem: (key: string) => { rows.delete(key) },
  }
}

function account(index: number): CustomerAccountDto {
  const n = String(index).padStart(2, '0')
  return {
    id: `acc-${n}`,
    name: `分页客户${n}`,
    code: `PAGE${n}`,
    type: 'ecommerce',
    contact: `联系人${n}`,
    email: `page${n}@example.com`,
    status: 'active',
    permissions: ['dashboard:read'],
    warehouse: 'jhb1',
    createdAt: '2026-12-01',
    lastLoginAt: '—',
  }
}

function render(content: ReactNode, location = '/accounts') {
  return renderToStaticMarkup(
    <StaticRouter location={location}>
      <RoleProvider>{content}</RoleProvider>
    </StaticRouter>,
  )
}

test('账号管理默认每页 20 条并显示页码', t => {
  const descriptors = ['localStorage', 'sessionStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key] of descriptors) Object.defineProperty(globalThis, key, { configurable: true, value: storage() })
  t.after(() => {
    hydrateAccounts([])
    for (const [key, value] of descriptors) {
      if (value) Object.defineProperty(globalThis, key, value)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  storeAuthSession({
    token: 'isolated-render-only',
    user: {
      id: 'admin', username: 'omsadmin', email: '', name: '管理员', role: 'sys_admin', status: 'active',
      permissions: [], mustChangePassword: false,
      customerId: null, customerCode: '', type: null, warehouse: '',
    },
  } as AuthSession)
  hydrateAccounts(Array.from({ length: 25 }, (_, i) => account(i + 1)))

  const html = render(<Accounts />)
  assert.ok(html.includes('PAGE01'))
  assert.ok(html.includes('PAGE20'))
  assert.ok(!html.includes('PAGE21'))
  assert.ok(html.includes('共 25 条 · 第 1 / 2 页'))
  assert.ok(html.includes('>1</button>'))
  assert.ok(html.includes('>2</button>'))
  assert.ok(html.includes('20 条/页'))
  assert.ok(html.includes('操作'))
  assert.ok(!html.includes('登录 OMS'))
  assert.ok(!html.includes('编辑资料'))
  assert.ok(!html.includes('重置密码'))
})
