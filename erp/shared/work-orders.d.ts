export declare const WORK_ORDER_SERVICE_TYPES: readonly [{
    readonly code: "other_service";
    readonly label: "其它服务";
    readonly chargeType: "vas_other";
}, {
    readonly code: "replace_label";
    readonly label: "更换标签";
    readonly chargeType: "vas_relabel";
}, {
    readonly code: "stocktake";
    readonly label: "盘点";
    readonly chargeType: "vas_stocktake";
}, {
    readonly code: "inspect_sku";
    readonly label: "检查SKU";
    readonly chargeType: "vas_inspect_sku";
}, {
    readonly code: "take_photo";
    readonly label: "拍照";
    readonly chargeType: "vas_photo";
}, {
    readonly code: "take_video";
    readonly label: "拍视频";
    readonly chargeType: "vas_video";
}, {
    readonly code: "repack_outer";
    readonly label: "换产品外包装";
    readonly chargeType: "vas_repack";
}, {
    readonly code: "verify_sku";
    readonly label: "核对sku";
    readonly chargeType: "vas_verify_sku";
}];
export type WorkOrderServiceType = (typeof WORK_ORDER_SERVICE_TYPES)[number]['code'];
export declare const WORK_ORDER_SERVICE_LABELS: Record<WorkOrderServiceType, string>;
export declare const WORK_ORDER_CHARGE_TYPE_BY_SERVICE: Record<WorkOrderServiceType, string>;
export declare const WORK_ORDER_STATUSES: readonly [{
    readonly code: "pending";
    readonly label: "待处理";
}, {
    readonly code: "processing";
    readonly label: "处理中";
}, {
    readonly code: "completed";
    readonly label: "已完成";
}, {
    readonly code: "rejected";
    readonly label: "已驳回";
}, {
    readonly code: "cancelled";
    readonly label: "已取消";
}];
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number]['code'];
export declare const WORK_ORDER_STATUS_LABELS: Record<WorkOrderStatus, string>;
export declare const WORK_ORDER_BILLING_MODES: readonly [{
    readonly code: "per_piece";
    readonly label: "按件";
}, {
    readonly code: "per_sku";
    readonly label: "按SKU";
}, {
    readonly code: "per_order";
    readonly label: "按单";
}, {
    readonly code: "per_photo";
    readonly label: "按张";
}, {
    readonly code: "per_time";
    readonly label: "按次";
}, {
    readonly code: "per_duration";
    readonly label: "按时长（分钟）";
}, {
    readonly code: "manual_quote";
    readonly label: "人工报价";
}];
export type WorkOrderBillingMode = (typeof WORK_ORDER_BILLING_MODES)[number]['code'];
export declare const WORK_ORDER_BILLING_MODE_LABELS: Record<WorkOrderBillingMode, string>;
export declare const WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES: Record<WorkOrderServiceType, readonly WorkOrderBillingMode[]>;
export declare const WORK_ORDER_LEDGER_CURRENCY: "CNY";
export declare const WORK_ORDER_CURRENCIES: readonly [{
    readonly code: "CNY";
    readonly label: "CNY（人民币 · 账本结算币种）";
    readonly symbol: "¥";
}];
export type WorkOrderCurrency = (typeof WORK_ORDER_CURRENCIES)[number]['code'];
export declare const WORK_ORDER_REF_TYPES: readonly [{
    readonly code: "inbound";
    readonly label: "入库单";
}, {
    readonly code: "outbound";
    readonly label: "出库单";
}, {
    readonly code: "order";
    readonly label: "订单号";
}];
export declare const WORK_ORDER_REF_TYPE_LABELS: Record<string, string>;
export declare const WORK_ORDER_STOCKTAKE_SCOPES: readonly [{
    readonly code: "warehouse";
    readonly label: "按仓库";
}, {
    readonly code: "location";
    readonly label: "按库位";
}, {
    readonly code: "sku";
    readonly label: "按SKU";
}];
export declare const WORK_ORDER_IMAGE_MAX_BYTES: number;
export declare const WORK_ORDER_VIDEO_MAX_BYTES: number;
export declare const WORK_ORDER_GENERAL_FILE_MAX_BYTES: number;
export declare function isWorkOrderServiceType(value: string): value is WorkOrderServiceType;
export declare function isWorkOrderStatus(value: string): value is WorkOrderStatus;
export declare function isWorkOrderBillingMode(value: string): value is WorkOrderBillingMode;
export declare function workOrderServiceLabel(code?: string | null): string;
export declare function workOrderStatusLabel(code?: string | null): string;
export declare function workOrderBillingModeLabel(code?: string | null): string;
export declare function workOrderRefTypeLabel(code?: string | null): string;
export declare function workOrderCurrencySymbol(currency?: string | null): string;
