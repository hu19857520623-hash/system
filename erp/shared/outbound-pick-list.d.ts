/** Single-order downloads and batch printing share the same paper layout. */
export interface PickListOrder {
    outboundNo: string;
    warehouseCode: string;
    customerName?: string;
    customerCode?: string;
    pickerName?: string;
    pickerWorkstation?: string;
    items: Array<{
        sku: string;
        productName?: string;
        qty: number;
        locationUncovered?: number;
        suggestedLocations?: Array<{
            locationCode: string;
            pickQty: number;
        }>;
        pickAllocations?: Array<{
            locationCode: string;
            qty: number;
            status?: string;
        }>;
    }>;
}
export declare function renderPickListHtml(orders: PickListOrder[], printedAt?: string): string;
