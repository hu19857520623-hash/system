import type {
  OmsCustomerType,
  OmsPortalPermission,
} from '@erp/shared/oms-portal.permissions'

type ApiMethod = (...args: any[]) => Promise<any>
type ApiGroup = Record<string, ApiMethod>

export type { OmsCustomerType, OmsPortalPermission }

export interface CustomerCreateRequest {
  customerCode: string
  customerName: string
  companyName?: string
  contactEmail?: string
  contactName?: string
  contactPhone: string
  status?: 0 | 1
  balance?: number
  portalType: OmsCustomerType
  /** Compatibility field used by the current ERP provisioning service. */
  omsType: OmsCustomerType
  warehouse: string
  permissionTemplate?: OmsCustomerType
  permissions?: OmsPortalPermission[]
  /** OMS login is derived from contactPhone. */
  username?: string
  temporaryPassword: string
}

export interface CustomerPortalAccountWire {
  omsId: string
  type: OmsCustomerType
  warehouse: string
  permissions: OmsPortalPermission[]
  omsStatus: 'active' | 'disabled'
  portalReady: boolean
  portalUsername?: string | null
  portalLoginEmail: string | null
  portalStatus: 'active' | 'disabled' | null
  mustChangePassword: boolean | null
  lastLoginAt?: string | null
  priceTemplateId?: string | null
  priceTemplateByRegion?: Record<string, string | null> | null
  creditBalance?: number | null
  monthlySpent?: number | null
  pendingBill?: number | null
}

export interface PortalTemporaryPasswordRequest {
  /** @deprecated Login account is derived from the customer contact phone. */
  username?: string
  temporaryPassword: string
}

export interface PortalTemporaryPasswordResult {
  customerCode: string
  portalReady: true
  portalUsername?: string
  portalLoginEmail: string
  portalStatus: 'active' | 'disabled'
  mustChangePassword: false
}

export interface CustomerUpdateRequest {
  customerName?: string
  companyName?: string
  contactEmail?: string
  contactName?: string
  contactPhone?: string
  status?: 0 | 1
  balance?: number
  portalType?: OmsCustomerType
  omsType?: OmsCustomerType
  warehouse?: string
  permissionTemplate?: OmsCustomerType
  permissions?: OmsPortalPermission[]
  username?: string
  loginEmail?: string
}

export interface CustomerWire {
  catalogPriceTier?: 'A' | 'B' | 'C' | 'D'
  id: number
  customerCode: string
  customerName: string
  companyName: string | null
  contactEmail: string | null
  contactName: string | null
  contactPhone: string | null
  balance: number
  status: 0 | 1
  createdAt: string
  updatedAt: string
  totalRecharge?: number
  lastRechargeAt?: string | null
  dataSource?: 'erp' | 'oms' | 'both'
  readOnly?: boolean
  priceTemplateByRegion?: Record<string, string | null>
  oms?: CustomerPortalAccountWire | null
}

export interface CustomerListResponse {
  items: CustomerWire[]
  total: number
  page: number
  pageSize: number
}

export interface FileDownload {
  blob: Blob
  fileName: string
}

export function triggerBrowserDownload(
  blob: Blob,
  fileName?: string,
): 'download'

export interface OutboundApi extends ApiGroup {
  detail(id: number | string): Promise<any>
  batchPickDetails(ids: Array<number | string>): Promise<{ items: any[] }>
  reviewQueue(params?: Record<string, unknown>): Promise<any>
  scanLookup(code: string): Promise<any>
  reviewStation(id: number | string): Promise<any>
  completeReviewRelabel(id: number | string, data?: Record<string, unknown>): Promise<any>
  downloadSkuLabels(id: number | string): Promise<FileDownload>
  downloadSkuLabelsBySku(id: number | string, sku: string): Promise<FileDownload>
  downloadSkuLabelUnit(
    id: number | string,
    sku: string,
    unitIndex: number,
  ): Promise<FileDownload>
}

export interface CustomerApi {
  rechargeRecords(params?: Record<string, unknown>): Promise<any>
  list(params?: Record<string, unknown>): Promise<CustomerListResponse>
  detail(id: number): Promise<CustomerWire>
  create(data: CustomerCreateRequest): Promise<CustomerWire>
  update(id: number, data: CustomerUpdateRequest): Promise<CustomerWire>
  updatePriceTemplates(
    id: number,
    priceTemplateByRegion: Record<string, string | null>,
  ): Promise<{ customerId: number; customerCode: string; priceTemplateByRegion: Record<string, string | null> }>
  createOmsImpersonateTicket(id: number): Promise<{
    ticket: string
    expiresInSeconds: number
    customerCode: string
    customerName: string
  }>
  resetPortalTemporaryPassword(
    id: number,
    data: PortalTemporaryPasswordRequest,
  ): Promise<PortalTemporaryPasswordResult>
  recharge(id: number, data: Record<string, unknown>): Promise<any>
  rechargeHistory(id: number): Promise<unknown[]>
  skuInventory(id: number): Promise<
    { sku: string; productName: string; quantity: number; unitPrice: number | null }[]
  >
}

export const api: ApiGroup
export const authApi: ApiGroup
export const dashboardApi: ApiGroup
export const usersApi: ApiGroup
export const permissionsApi: ApiGroup
export const leadApi: ApiGroup
export const productApi: ApiGroup
export const productDevApi: ApiGroup
export const supplierApi: ApiGroup
export const purchaseApi: ApiGroup
export const inboundApi: ApiGroup
export const flowDebugApi: ApiGroup
export const returnsApi: ApiGroup
export const inventoryApi: ApiGroup
export const outboundApi: OutboundApi
export const warehouseApi: ApiGroup
export const takealotDestApi: ApiGroup
export const warehouseZoneApi: ApiGroup
export const locationApi: ApiGroup
export const managementLoopApi: ApiGroup
export const inboundFeeApi: ApiGroup
export const logisticsReceiptApi: ApiGroup
export const pricingApi: ApiGroup
export const costApi: ApiGroup
export const syncApi: ApiGroup
export const operationLogApi: ApiGroup
export const customerApi: CustomerApi
export const outboundPricingApi: ApiGroup
export const rechargeApplicationApi: ApiGroup
export const billingApi: ApiGroup
export const freightBillApi: ApiGroup
export const mingruiApi: ApiGroup
export const profitApi: ApiGroup
export const operatingLedgerApi: ApiGroup
export const announcementApi: ApiGroup
export const asyncIoApi: ApiGroup
export const anhengApi: ApiGroup
export const workOrderApi: ApiGroup
export const workOrderFeeTemplateApi: ApiGroup

export default api
