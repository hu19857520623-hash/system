/**
 * 出库价格模板、仓租模板与地区配送规则的权威共享计算模块。
 * 与原 OMS `src/data/feeTemplates.ts` 及 `server/outbound-pre-deduct.util.ts` 保持 100% 公式与口径一致。
 */
export interface SkuDimensions {
    lengthCm: number;
    widthCm: number;
    heightCm: number;
    weightKg: number;
}
export interface OutboundFeeLine {
    type: 'handling' | 'shipping';
    label: string;
    amount: number;
    detail: string;
}
/** 物流目的地区代码（可扩展，不限于 JHB/CPT/DBN） */
export type ShippingRegion = string;
export declare const DEFAULT_SHIPPING_REGION_CODES: readonly ["jhb", "cpt", "dbn"];
export declare const SHIPPING_REGION_LABELS: Record<string, string>;
/** 地区模板：发往某地区时默认使用的配送方式（卡派 / 快递） */
export type RegionDispatchMethod = '卡派' | '快递';
export interface RegionDispatchRule {
    id: string;
    /** 地区代码，如 jhb / cpt / pe */
    code: string;
    /** 展示名称 */
    label: string;
    shippingMethod: RegionDispatchMethod;
    enabled: boolean;
    remark?: string;
}
export declare const DEFAULT_REGION_DISPATCH_RULES: RegionDispatchRule[];
export declare function regionLabel(code: string, rules?: RegionDispatchRule[]): string;
export declare function regionDispatchLabel(rule: RegionDispatchRule): string;
export declare function findDispatchRuleForRegion(rules: RegionDispatchRule[], code: string): RegionDispatchRule | undefined;
export declare function enabledDispatchRules(rules: RegionDispatchRule[]): RegionDispatchRule[];
export declare function normalizeRegionDispatchRules(raw: unknown[]): RegionDispatchRule[];
export declare const DEFAULT_VOLUMETRIC_RATIO = 4000;
export interface ChannelShippingRule {
    mode: 'volume' | 'weight';
    /** 抛重比：体积重(kg) = 长×宽×高(cm³) ÷ 抛重比，与实重取大后为计费重 */
    volumetricRatio?: number;
    ratePerCbm?: number;
    ratePerKg?: number;
    minCharge: number;
}
export type RegionShippingRates = Record<'卡派' | '快递', ChannelShippingRule>;
/** 自提费 — 按目的地区配置（每单 + 每件，含最低收费） */
export interface PickupRegionRule {
    perOrder: number;
    perUnit: number;
    minCharge: number;
}
/** 出库价格模板 — 按收货地区独立维护，提交出库单时按 SKU 尺寸 + 目的地区预扣操作费 / 物流费 / 自提费 */
export interface PriceTemplate {
    id: string;
    name: string;
    /** 所属收货地区（jhb / cpt / dbn 或自定义地区） */
    regionCode: string;
    warehouseId: string;
    status: 'active' | 'draft';
    handling: {
        perOrderBase: number;
        perUnit: number;
        perSkuLine: number;
    };
    /** 物流费 × 配送方式（卡派/快递），仅含本模板所属地区 */
    shippingByRegion: Record<string, RegionShippingRates>;
    /** 自提费，仅含本模板所属地区 */
    pickupByRegion: Record<string, PickupRegionRule>;
    /** 包材收费：原箱/客户自备是否免收，自定义纸箱规则 */
    packaging?: {
        originalCartonFree?: boolean;
        customerCartonFree?: boolean;
        customMode?: 'none' | 'fixed' | 'volume';
        customFixedAmount?: number;
        customRatePerCbm?: number;
    };
    updatedAt: string;
}
/** 仓租模板 — 按库存体积 / 件数每日计费 */
export interface StorageRentTemplate {
    id: string;
    name: string;
    warehouseId: string;
    status: 'active' | 'draft';
    billingUnit: 'volume' | 'piece';
    pricePerCbmPerDay: number;
    pricePerPiecePerDay: number;
    minChargePerDay: number;
    freeStorageDays: number;
    updatedAt: string;
}
export declare const DEFAULT_PRICE_TEMPLATE: PriceTemplate;
export declare const DEFAULT_PRICE_TEMPLATE_VIP: PriceTemplate;
export declare const DEFAULT_PRICE_TEMPLATES: PriceTemplate[];
/** 客户按收货地区绑定的价格模板 ID */
export type PriceTemplateByRegion = Partial<Record<string, string | null>>;
export declare function emptyPriceTemplateByRegion(): Record<string, string | null>;
/**
 * 解析客户在各地区的模板绑定（严格保持与原 OMS 现网一致：jhb/cpt/dbn + 兼容旧版单一 priceTemplateId）
 */
export declare function resolveCustomerPriceTemplateBindings(priceTemplateByRegion?: PriceTemplateByRegion | null, legacyPriceTemplateId?: string | null): Record<string, string | null>;
export declare function inferTemplateRegionCode(raw: Partial<PriceTemplate>): string;
export declare const DEFAULT_STORAGE_TEMPLATE: StorageRentTemplate;
/** Takealot 目的仓 ID → 计费地区代码 */
export declare function warehouseIdToRegion(warehouseId: string): string;
export declare function defaultRegionShippingRates(): RegionShippingRates;
export declare function defaultPickupRegionRule(): PickupRegionRule;
export declare function calcSkuVolumeM3(d: SkuDimensions, qty: number): number;
export declare function calcSkuWeightKg(d: SkuDimensions, qty: number): number;
/** 计费重 = max(实重 kg, 体积 cm³ ÷ 抛重比) */
export declare function calcBillingWeightKg(totalVolumeM3: number, totalWeightKg: number, volumetricRatio?: number): number;
export declare function normalizeChannelShippingRule(rule: ChannelShippingRule): ChannelShippingRule;
/** 估算单 SKU 日仓租（用于库存侧展示） */
export declare function estimateDailyStorageRent(dims: SkuDimensions, qty: number, template?: StorageRentTemplate): number;
export declare function calculateOutboundPreDeduct(lines: {
    sku: string;
    qty: number;
}[], shippingMethod: string, destRegion: string, getDimensions: (sku: string) => SkuDimensions | undefined, priceTemplate?: PriceTemplate, regionRules?: RegionDispatchRule[]): {
    lines: OutboundFeeLine[];
    total: number;
    totalVolumeM3: number;
    totalWeightKg: number;
    destRegion: string;
    pickupOnly: boolean;
};
/** 生成 ERP 实算所需的价格模板快照 */
export declare function buildOutboundTemplateSnapshot(priceTemplate: PriceTemplate, destRegion: string, shippingMethod: string): {
    handling: {
        perOrderBase: number;
        perUnit: number;
        perSkuLine: number;
    };
    shipping: {
        mode: "volume";
        ratePerCbm: number;
        minCharge: number;
        volumetricRatio?: undefined;
        ratePerKg?: undefined;
    } | {
        mode: "volume" | "weight";
        volumetricRatio: number;
        ratePerCbm: number | undefined;
        ratePerKg: number | undefined;
        minCharge: number;
    };
    packaging: {
        originalCartonFree?: boolean;
        customerCartonFree?: boolean;
        customMode?: "none" | "fixed" | "volume";
        customFixedAmount?: number;
        customRatePerCbm?: number;
    } | undefined;
    pickup: {
        perOrder: number;
        perUnit: number;
        minCharge: number;
    };
    shippingMethod: string;
    destRegion: string;
};
/** 同步价格模板中的地区费率（仅维护模板所属地区） */
export declare function syncPriceTemplateRegions(priceTemplate: PriceTemplate, rules: RegionDispatchRule[]): PriceTemplate;
/** 兼容旧版结构并规范化价格模板 */
export declare function normalizePriceTemplate(raw: Partial<PriceTemplate> & {
    shippingChannels?: unknown;
}): PriceTemplate;
export declare function selectAuthoritativePriceTemplate(params: {
    templates: PriceTemplate[];
    destRegion: string;
    priceTemplateByRegion?: PriceTemplateByRegion | null;
    legacyPriceTemplateId?: string | null;
}): PriceTemplate;
export type AuthoritativePreDeduct = {
    destRegion: string;
    priceTemplateId: string;
    priceTemplateName: string;
    preDeductTotal: number;
    totalVolumeM3: number;
    totalWeightKg: number;
    lines: OutboundFeeLine[];
    deductedAt: string;
    templateSnapshot: ReturnType<typeof buildOutboundTemplateSnapshot>;
};
export declare function computeAuthoritativeOutboundPreDeduct(params: {
    items: {
        sku: string;
        qty: number;
    }[];
    shippingMethod?: string;
    destRegion?: string;
    fbaWarehouse?: string;
    templates: PriceTemplate[];
    regionRules?: RegionDispatchRule[];
    priceTemplateByRegion?: PriceTemplateByRegion | null;
    legacyPriceTemplateId?: string | null;
    dimensionsBySku: Map<string, SkuDimensions>;
    nowIso?: string;
}): AuthoritativePreDeduct | null;
