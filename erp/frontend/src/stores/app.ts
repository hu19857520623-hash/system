import { userFacingError } from '@erp/shared/user-facing-error'
import { defineStore } from 'pinia'
import { authApi } from '@/api/client'
import { clearAccessToken, getAccessToken, setAccessToken } from '@/auth/tokenStore'
import {
  EXPORT_PERM_ROLES,
  isKnownRoleCode,
  ROLE_PERM_TEMPLATES,
  templatePermsForRoleName,
} from '@erp/shared/permissions.catalog'

function mapRoleCodeToFrontendRole(roleCode: string, roleName?: string): string {
  if (roleName?.includes('开发主管')) return '产品开发主管'
  const map: Record<string, string> = {
    admin: '系统管理员',
    ops: '运营',
    ops_manager: '运营主管',
    purchaser: '采购',
    purchase_manager: '采购主管',
    finance: '财务',
    cs: '销售',
    sales_manager: '销售主管',
    coach: '陪跑',
    coach1: '陪跑1',
    coach2: '陪跑2',
    viewer: '产品开发',
    warehouse: '仓库操作',
    warehouse_manager: '仓库主管',
    inbound_clerk: '入库员',
    outbound_clerk: '出库员',
    returns_clerk: '退货员',
    warehouse_reviewer: '复核员',
    dev_manager: '产品开发主管',
  }
  return map[roleCode] || roleName || '未知岗位'
}

export interface AuthUser {
  id: number
  username: string
  realName: string
  roleCode: string
  roleName?: string
  roleSide?: 'office' | 'warehouse' | 'system'
  phone?: string | null
  email?: string | null
  permissions?: string[]
  workstation?: string | null
  warehouseCode?: string | null
}

export interface Account {
  id: string
  login: string
  name: string
  role: string
  status: string
  lastLogin: string
}

export interface NavItem {
  id: string
  name: string
  badgeKey?: string
}

export type NavChannel = 'domestic' | 'overseas_wms'

export interface NavGroup {
  label: string
  items: NavItem[]
  /** 业务渠道：国内供应链 vs 海外仓内部作业 */
  channel?: NavChannel
}

export const NAV_CHANNEL_LABELS: Record<NavChannel, string> = {
  domestic: '国内供应链',
  overseas_wms: '海外仓作业',
}

const ACCOUNTS: Account[] = []

const NAV: NavGroup[] = [
  {
    label: '概览',
    items: [{ id: 'dashboard', name: '工作台' }],
  },
  {
    label: '获客与销售',
    items: [
      { id: 'leads_pool', name: '线索池' },
      { id: 'leads_mine', name: '我的线索' },
      { id: 'leads_follow', name: '待跟进', badgeKey: 'leads_follow' },
      { id: 'leads_deals', name: '成交管理' },
      { id: 'leads_reports', name: '获客报表' },
    ],
  },
  {
    label: '商品与选品',
    items: [
      { id: 'products', name: '商品主数据' },
      { id: 'product_dev', name: '产品开发' },
      { id: 'product_audit', name: '产品审核', badgeKey: 'product_audit' },
    ],
  },
  {
    label: '采购',
    channel: 'domestic',
    items: [
      { id: 'suppliers', name: '供应商管理' },
      { id: 'purchase', name: '采购订单', badgeKey: 'purchase' },
    ],
  },
  {
    label: '物流中转',
    channel: 'domestic',
    items: [
      { id: 'logistics_wh', name: '物流中转仓' },
      { id: 'logistics_pending_pos', name: '待收货采购单', badgeKey: 'logistics_wh' },
      { id: 'logistics_inventory', name: '中转仓库存查询' },
      { id: 'mingrui', name: '明瑞物流', badgeKey: 'mingrui' },
      { id: 'create_inbound', name: '发运海外仓' },
    ],
  },
  {
    label: '仓储作业',
    channel: 'overseas_wms',
    items: [
      { id: 'warehouse_locations', name: '库位管理' },
      { id: 'takealot_dest', name: 'Takealot 目的仓' },
      { id: 'inbound_arrival', name: '到仓扫描', badgeKey: 'inbound_in_transit' },
      { id: 'inbound', name: '入库单管理', badgeKey: 'inbound_receipt' },
      { id: 'returns', name: '退件管理' },
      { id: 'work_orders', name: '工单处理' },
      { id: 'outbound', name: '出库单管理', badgeKey: 'outbound' },
      { id: 'outbound_review', name: '复核换标扫描' },
      { id: 'inventory_query', name: '库存查询' },
      { id: 'sku_query', name: 'SKU 查询' },
      { id: 'anheng', name: '安衡测量仪' },
    ],
  },
  {
    label: '同步',
    items: [
      { id: 'sync', name: '同步日志', badgeKey: 'sync' },
      { id: 'operation_log', name: '操作日志' },
    ],
  },
  {
    label: '管理闭环',
    channel: 'overseas_wms',
    items: [
      { id: 'wms_reports', name: '作业报表' },
      { id: 'stocktake', name: '盘点管理' },
      { id: 'capacity', name: '容量预警' },
    ],
  },
  {
    label: '财务',
    items: [
      { id: 'customers', name: '客户列表' },
      { id: 'billing', name: '仓库作业费用明细', badgeKey: 'billing' },
      { id: 'outbound_price_templates', name: '出库价格模板' },
      { id: 'region_templates', name: '地区模板' },
      { id: 'work_order_fee_templates', name: '工单收费模板' },
      { id: 'manual_recharge', name: '客户充值' },
      { id: 'recharge_review', name: '收款审核' },
      { id: 'finance_books', name: '账本分析' },
    ],
  },
  {
    label: '运营',
    items: [
      { id: 'pricing', name: '货盘库存', badgeKey: 'pricing' },
    ],
  },
]

const NAV_ROUTE_MAP: Record<string, string> = {
  dashboard: '/dashboard',
  leads_pool: '/leads/pool',
  leads_mine: '/leads/mine',
  leads_follow: '/leads/follow',
  leads_deals: '/leads/deals',
  leads_reports: '/leads/reports',
  products: '/products',
  product_dev: '/product-dev',
  product_audit: '/product-audit',
  suppliers: '/suppliers',
  purchase: '/purchase',
  logistics_wh: '/logistics-wh',
  logistics_pending_pos: '/logistics-wh/pending',
  logistics_inventory: '/logistics-inventory',
  mingrui: '/mingrui',
  warehouse_locations: '/warehouse/locations',
  takealot_dest: '/warehouse/takealot-dest',
  inbound_arrival: '/inbound/arrival-scan',
  create_inbound: '/inbound/create',
  inbound: '/inbound/receipt',
  returns: '/returns',
  work_orders: '/work-orders',
  outbound_price_templates: '/outbound-price-templates',
  region_templates: '/region-templates',
  work_order_fee_templates: '/work-order-fee-templates',
  inbound_putaway: '/inbound/arrival-scan?step=putaway',
  outbound: '/outbound',
  outbound_review: '/outbound/review-scan',
  pricing: '/pricing',
  inventory_query: '/inventory',
  sku_query: '/inventory/sku-query',
  anheng: '/warehouse/anheng',
  wms_reports: '/wms/reports',
  stocktake: '/wms/stocktake',
  capacity: '/wms/capacity',
  cost: '/finance-books/purchase',
  operating_ledger: '/finance-books/operating',
  finance_books: '/finance-books',
  sync: '/sync',
  operation_log: '/operation-logs',
  billing: '/billing',
  customers: '/customers',
  manual_recharge: '/manual-recharge',
  recharge_review: '/recharge-review',
  receivable_payable: '/finance-books/freight',
  reports: '/finance-books/analysis',
  profit_analysis: '/finance-books/analysis',
  budget_credit: '/finance-books/recharge',
  async_io: '/async-io',
  permissions: '/permissions',
  user_management: '/permissions',
}

const ROLE_TEMPLATES = ROLE_PERM_TEMPLATES

let initAuthPromise: Promise<boolean> | null = null
let profileRequestSequence = 0

export const useAppStore = defineStore('app', {
  state: () => ({
    authReady: false,
    authReadError: '',
    profileRevision: 0,
    isAuthenticated: false,
    authenticatedUser: null as AuthUser | null,
    currentAccountId: '',
    accounts: ACCOUNTS,
    nav: NAV,
    navRouteMap: NAV_ROUTE_MAP,
    roleTemplates: ROLE_TEMPLATES,
    permOverrides: {} as Record<string, string[]>,
    userPermOverrides: (() => {
      try {
        return JSON.parse(localStorage.getItem('userPermOverrides') || '{}') as Record<string, string[]>
      } catch {
        return {}
      }
    })(),
  }),
  getters: {
    currentAccount(state): Account {
      if (state.authenticatedUser) {
        const u = state.authenticatedUser
        const matched = state.accounts.find((a) => a.login === u.username)
        const role = mapRoleCodeToFrontendRole(u.roleCode, u.roleName)
        if (matched) {
          return { ...matched, name: u.realName || matched.name, role }
        }
        return {
          id: `U-${u.id}`,
          login: u.username,
          name: u.realName || u.username,
          role,
          status: 'ok',
          lastLogin: '刚刚',
        }
      }
      return {
        id: '',
        login: '',
        name: '',
        role: '',
        status: '',
        lastLogin: '',
      }
    },
    currentRole(): string {
      return (this as any).currentAccount.role
    },
    currentPermSet(state): Set<string> {
      const auth = state.authenticatedUser
      if (auth) {
        if (Array.isArray(auth.permissions)) return new Set(auth.permissions)
        if (!isKnownRoleCode(auth.roleCode)) return new Set<string>()
        const role = mapRoleCodeToFrontendRole(auth.roleCode, auth.roleName)
        return new Set((this as any).templatePermsForRole(role))
      }
      return new Set<string>()
    },
    /** 按岗位权限过滤后的侧栏菜单（空分组自动隐藏） */
    visibleNav(): NavGroup[] {
      return this.nav
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => (this as any).canViewScreen(item.id)),
        }))
        .filter((group) => group.items.length > 0)
    },
  },
  actions: {
    applyAuthUser(user: AuthUser) {
      ++profileRequestSequence
      ++this.profileRevision
      this.authReadError = ''
      this.authenticatedUser = user
      this.isAuthenticated = true
      const matched = this.accounts.find((a) => a.login === user.username)
      this.currentAccountId = matched?.id ?? `U-${user.id}`
    },
    applyProfile(profile: {
      id: number
      username: string
      realName: string
      roleCode: string
      roleName?: string
      roleSide?: 'office' | 'warehouse' | 'system'
      phone?: string | null
      email?: string | null
      permissions?: string[]
      workstation?: string | null
      warehouseCode?: string | null
    }) {
      this.applyAuthUser({
        id: profile.id,
        username: profile.username,
        realName: profile.realName,
        roleCode: profile.roleCode,
        roleName: profile.roleName,
        roleSide: profile.roleSide,
        phone: profile.phone,
        email: profile.email,
        permissions: profile.permissions,
        workstation: profile.workstation,
        warehouseCode: profile.warehouseCode,
      })
    },
    async initAuth() {
      if (this.authReady) return this.isAuthenticated
      if (!initAuthPromise) {
        initAuthPromise = (async () => {
          const tokenAtStart = getAccessToken()
          const sequence = ++profileRequestSequence
          if (!tokenAtStart) {
            this.authReady = true
            return false
          }
          try {
            const profile = await authApi.profile()
            if (getAccessToken() !== tokenAtStart || sequence !== profileRequestSequence) return this.isAuthenticated
            this.applyProfile(profile)
          } catch (error) {
            // 过期 token 的 profile 可能晚于新登录返回；勿清掉刚写入的新会话。
            if (getAccessToken() === tokenAtStart && sequence === profileRequestSequence) {
              this.authReadError = userFacingError(error)
              if ((error as { status?: number })?.status === 401) { clearAccessToken(); this.authReadError = '' }
              this.authenticatedUser = null
              this.isAuthenticated = false
            }
          } finally {
            this.authReady = true
          }
          return this.isAuthenticated
        })().finally(() => {
          initAuthPromise = null
        })
      }
      return initAuthPromise
    },
    async login(username: string, password: string) {
      const res = await authApi.login({ username, password })
      if (!res?.token) throw new Error('登录失败')
      setAccessToken(res.token)
      const profile = await authApi.profile()
      this.applyProfile(profile)
      this.authReady = true
    },
    async refreshProfile() {
      const sequence = ++profileRequestSequence
      const token = getAccessToken()
      if (!token) throw new Error('登录已失效，请重新登录后继续')
      const profile = await authApi.profile()
      if (getAccessToken() !== token) throw new Error('登录账号已变化，请使用当前账号继续')
      if (sequence !== profileRequestSequence) return false
      this.applyProfile(profile)
      return true
    },
    logout() {
      ++profileRequestSequence
      this.authReadError = ''
      clearAccessToken()
      this.authenticatedUser = null
      this.isAuthenticated = false
      this.currentAccountId = ''
    },
    hasPerm(permId: string): boolean {
      if (this.authenticatedUser?.roleCode === 'admin') return true
      return this.currentPermSet.has(permId)
    },
    getPermsForUser(userId: string | number, roleName: string): string[] {
      const key = String(userId)
      if (this.userPermOverrides[key]?.length) return this.userPermOverrides[key]
      return this.templatePermsForRole(roleName)
    },
    setUserPermOverride(userId: string | number, perms: string[]) {
      const key = String(userId)
      this.userPermOverrides[key] = perms
      localStorage.setItem('userPermOverrides', JSON.stringify(this.userPermOverrides))
    },
    templatePermsForRole(roleName: string): string[] {
      return templatePermsForRoleName(roleName)
    },
    canViewScreen(screenId: string): boolean {
      if (this.authenticatedUser?.roleCode === 'admin') return true
      const permMap: Record<string, string | string[]> = {
        leads_pool: 'leads_pool.view',
        leads_mine: 'leads_follow.view',
        leads_follow: 'leads_follow.view',
        leads_deals: 'leads_deals.view',
        leads_reports: 'leads_reports.view',
        products: 'products.view',
        product_dev: 'product_dev.view',
        product_audit: 'product_audit.view',
        suppliers: 'suppliers.view',
        purchase: 'purchase.view',
        logistics_wh: 'logistics_wh.view',
        logistics_pending_pos: 'logistics_wh.receive',
        logistics_inventory: 'logistics_wh.view',
        mingrui: 'mingrui.view',
        warehouse_locations: 'warehouse_location.view',
        takealot_dest: 'logistics_wh.view',
        inbound_arrival: 'inbound.arrival_scan',
        create_inbound: 'create_inbound.view',
        inbound: 'inbound.view',
        returns: 'return.view',
        work_orders: ['work_order.view', 'work_order.assign', 'work_order.process'],
        outbound_price_templates: ['outbound_price_template.view', 'outbound_price_template.manage'],
        region_templates: ['outbound_price_template.view', 'outbound_price_template.manage'],
        work_order_fee_templates: ['work_order_fee_template.view', 'work_order_fee_template.manage'],
        inbound_putaway: 'inbound.view',
        outbound: 'outbound.view',
        outbound_review: ['outbound.pack', 'outbound.relabel'],
        pricing: 'pricing.view',
        inventory_query: 'inventory_query.view',
        sku_query: 'inventory_query.view',
        anheng: 'anheng.view',
        wms_reports: 'wms_reports.view',
        stocktake: 'stocktake.view',
        capacity: 'capacity.view',
        cost: 'cost.view',
        operating_ledger: 'operating_ledger.view',
        finance_books: [
          'budget_credit.view',
          'cost.view',
          'operating_ledger.view',
          'receivable_payable.view',
          'profit_analysis.view',
          'reports.view',
        ],
        sync: 'sync.view',
        operation_log: 'operation_log.view',
        billing: 'billing.view',
        customers: ['budget_credit.view', 'billing.view'],
        manual_recharge: 'budget_credit.create',
        recharge_review: 'budget_credit.view',
        receivable_payable: 'receivable_payable.view',
        reports: ['reports.view', 'profit_analysis.view'],
        profit_analysis: ['profit_analysis.view', 'reports.view'],
        budget_credit: 'budget_credit.view',
        async_io: ['async_io.import', 'async_io.export', ...Object.keys(EXPORT_PERM_ROLES)],
        permissions: 'permissions.view',
        user_management: 'permissions.view',
      }
      const perm = permMap[screenId]
      if (!perm) return true // dashboard
      if (Array.isArray(perm)) return perm.some(p => this.hasPerm(p))
      return this.hasPerm(perm)
    },
  },
})
