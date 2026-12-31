/**
 * Compare critical Prisma-mapped columns/tables with live MySQL.
 * Usage: npm run verify:schema
 */
import { PrismaClient } from '@prisma/client'

const checks = [
  { table: 'async_io_job', columns: ['result_detail', 'execution_token', 'lease_until'] },
  {
    table: 'outbound_order',
    columns: [
      'cargo_type',
      'fba_warehouse',
      'seller_store_name',
      'appointment_date',
      'recipient_json',
      'problem_type',
      'exception_type',
    ],
  },
  { table: 'warehouse', columns: ['required_outbound_files'] },
  { table: 'inbound_order', columns: ['oms_customer_code', 'inbound_type', 'delivery_method', 'reference_no', 'eta'] },
  { table: 'product', columns: ['sea_freight_per_unit', 'domestic_fee_per_unit', 'customer_sku', 'declared_name_en', 'declared_name_cn', 'unit', 'has_battery'] },
  {
    table: 'product_pricing',
    columns: [
      'inbound_qty',
      'sold_qty',
      'visible_stock_qty',
      'visible_on_oms',
      'orderable_on_oms',
      'share_status',
    ],
  },
  { table: 'customer_sku_inventory', columns: ['customer_id', 'sku', 'quantity'] },
  { table: 'inbound_carton', columns: ['inbound_id', 'box_code'] },
  { table: 'inbound_carton_item', columns: ['carton_id', 'sku'] },
  { table: 'oms_catalog_order', columns: ['order_no', 'customer_id', 'sku'] },
  { table: 'billing_charge', columns: ['charge_no', 'customer_id', 'charge_type', 'biz_ref', 'operation_type'] },
  { table: 'inbound_fee_rule', columns: ['rule_name', 'qc_unit_price', 'measure_unit_price', 'label_unit_price', 'putaway_unit_price'] },
  { table: 'inbound_order_item', columns: ['cost_rmb', 'sea_freight_per_unit', 'domestic_fee_per_unit'] },
  { table: 'inventory_location', columns: ['inbound_no', 'batch_no', 'cost_rmb', 'sea_freight_per_unit', 'unit_cost_rmb'] },
  { table: 'outbound_pick_allocation', columns: ['inbound_no', 'batch_no', 'unit_cost_rmb'] },
  { table: 'outbound_carton_spec', columns: ['spec_code', 'barcode', 'unit_price', 'warehouse_code', 'enabled'] },
  { table: 'outbound_carton_spec_price', columns: ['spec_id', 'customer_id', 'unit_price'] },
  { table: 'outbound_review_progress', columns: ['outbound_id', 'progress_json'] },
  { table: 'outbound_review_unit', columns: ['outbound_id', 'outbound_item_id', 'unit_seq', 'print_status'] },
  { table: 'erp_outbound_price_template', columns: ['packaging'] },
  { table: 'stocktake_plan', columns: ['stocktake_no', 'warehouse_code', 'mode', 'status'] },
  { table: 'stocktake_line', columns: ['plan_id', 'sku', 'book_qty'] },
  { table: 'inbound_draft', columns: ['draft_no', 'form_data', 'saved_at'] },
  { table: 'inbound_attachment', columns: ['inbound_id', 'file_name', 'file_path'] },
  {
    table: 'outbound_attachment',
    columns: [
      'outbound_id',
      'file_path',
      'sku',
      'platform_barcode',
      'unit_index',
      'source_page',
      'source_row',
      'source_column',
      'label_role',
      'content_hash',
    ],
  },
  { table: 'purchase_order', columns: ['payment_status', 'paid_at', 'paid_by'] },
  { table: 'lead_deal_attachment', columns: ['deal_id', 'file_name', 'file_path'] },
  { table: 'mingrui_shipment', columns: ['shipment_no', 'status', 'mingrui_order_no', 'api_status'] },
  { table: 'operating_ledger', columns: ['entry_no', 'direction', 'category', 'amount', 'currency', 'occurred_on'] },
  { table: 'wcs_weigh_event', columns: ['tickets_num', 'weight_kg', 'raw_json', 'result', 'message'] },
  { table: 'wcs_weigh_photo', columns: ['express_no', 'file_path', 'is_ok'] },
  { table: 'wcs_device_config', columns: ['enabled', 'device_key', 'chute_message', 'require_member_id'] },
  { table: 'supplier_freight_bill', columns: ['container_no', 'sku_details'] },
  { table: 'daily_business_code', columns: ['prefix', 'business_date', 'current_serial'] },
  { table: 'sys_user', columns: ['warehouse_code'] },
  { table: 'vas_fee_template', columns: ['template_name', 'warehouse_code', 'currency', 'effective_at', 'status', 'version'] },
  { table: 'vas_fee_template_item', columns: ['template_id', 'service_type', 'enabled', 'billing_mode', 'unit_price'] },
  { table: 'vas_work_order', columns: ['work_order_no', 'client_request_id', 'customer_id', 'oms_customer_code', 'warehouse_code', 'service_type', 'status'] },
  { table: 'vas_work_order_item', columns: ['work_order_id', 'sku', 'location_code', 'box_no', 'apply_qty', 'actual_qty'] },
  { table: 'vas_work_order_attachment', columns: ['work_order_id', 'scene', 'file_name', 'file_path', 'mime_type'] },
  { table: 'vas_work_order_fee', columns: ['work_order_id', 'work_order_no', 'template_version', 'billing_mode', 'amount', 'billing_charge_id'] },
  { table: 'vas_work_order_log', columns: ['work_order_id', 'work_order_no', 'action', 'from_status', 'to_status'] },
  { table: 'erp_outbound_price_template', columns: ['id', 'name', 'region_code', 'warehouse_id', 'status', 'handling', 'shipping_by_region', 'pickup_by_region'] },
  { table: 'erp_storage_rent_template', columns: ['id', 'name', 'billing_unit', 'price_per_cbm_per_day', 'price_per_piece_per_day', 'min_charge_per_day', 'free_storage_days'] },
  { table: 'erp_region_dispatch_rule', columns: ['id', 'code', 'label', 'shipping_method', 'enabled'] },
  { table: 'erp_customer_price_template_binding', columns: ['customer_id', 'region_code', 'template_id'] },
  { table: 'inbound_order', columns: ['business_mode'] },
  { table: 'product', columns: ['owner_customer_code'] },
  { table: 'inbound_carton', columns: ['warehouse_code', 'customer_code', 'product_id', 'sku', 'forecast_qty', 'actual_qty', 'diff_qty', 'putaway_qty', 'remaining_qty', 'work_status', 'inventory_status', 'version'] },
  { table: 'inbound_putaway_item', columns: ['carton_id', 'box_code'] },
  { table: 'inbound_box_code_registry', columns: ['box_code', 'inbound_no', 'warehouse_code', 'status'] },
  { table: 'inbound_carton_count_draft', columns: ['carton_id', 'box_code', 'counted_qty', 'draft_version'] },
  { table: 'inbound_carton_discrepancy', columns: ['inbound_no', 'box_code', 'sku', 'forecast_qty', 'actual_qty', 'diff_qty', 'discrepancy_type'] },
  { table: 'inbound_carton_exception', columns: ['inbound_no', 'box_code', 'exception_type', 'blocking', 'status'] },
  { table: 'product_dimension_log', columns: ['product_id', 'sku', 'new_length_cm', 'new_width_cm', 'new_height_cm', 'change_type'] },
  { table: 'inventory_box', columns: ['box_code', 'carton_id', 'inbound_no', 'location_code', 'sku', 'putaway_qty', 'remaining_qty', 'inventory_status'] },
]

const prisma = new PrismaClient()

async function columnExists(table, column) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    table,
    column,
  )
  return Number(rows[0]?.c) > 0
}

async function tableExists(table) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT COUNT(*) AS c FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    table,
  )
  return Number(rows[0]?.c) > 0
}

async function main() {
  const missing = []
  for (const { table, columns } of checks) {
    if (!(await tableExists(table))) {
      missing.push(`TABLE ${table}`)
      continue
    }
    for (const col of columns) {
      if (!(await columnExists(table, col))) missing.push(`${table}.${col}`)
    }
  }

  if (missing.length) {
    console.error('Schema drift detected:')
    for (const m of missing) console.error('  -', m)
    console.error('\nFix: npm run migrate:all (do not baseline a database with missing objects)')
    process.exit(1)
  }

  console.log('Schema sync OK: all critical tables/columns present.')
}

main()
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())
