-- 幂等添加 operation_log.client_request_id 独立幂等列及核心高频表复合索引

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_log' AND COLUMN_NAME = 'client_request_id'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE operation_log ADD COLUMN client_request_id VARCHAR(120) NULL AFTER target_id',
  'SELECT 1'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 历史记录一次性回填 client_request_id
UPDATE operation_log
SET client_request_id = LEFT(JSON_UNQUOTE(JSON_EXTRACT(detail, '$.clientRequestId')), 120)
WHERE client_request_id IS NULL
  AND detail IS NOT NULL
  AND JSON_VALID(detail)
  AND JSON_EXTRACT(detail, '$.clientRequestId') IS NOT NULL
  AND JSON_UNQUOTE(JSON_EXTRACT(detail, '$.clientRequestId')) <> '';

-- 辅助幂等建索引（按表逐条检查 information_schema.STATISTICS）
SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_log' AND INDEX_NAME = 'idx_oplog_idempotency');
SET @sql := IF(@idx = 0, 'ALTER TABLE operation_log ADD INDEX idx_oplog_idempotency (operator_id, module, action, client_request_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_log' AND INDEX_NAME = 'idx_oplog_mod_act_req');
SET @sql := IF(@idx = 0, 'ALTER TABLE operation_log ADD INDEX idx_oplog_mod_act_req (module, action, client_request_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_log' AND INDEX_NAME = 'idx_oplog_target');
SET @sql := IF(@idx = 0, 'ALTER TABLE operation_log ADD INDEX idx_oplog_target (module, action, target_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_log' AND INDEX_NAME = 'idx_inv_log_prod_wh_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE inventory_log ADD INDEX idx_inv_log_prod_wh_time (product_id, warehouse_code, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_log' AND INDEX_NAME = 'idx_inv_log_sku_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE inventory_log ADD INDEX idx_inv_log_sku_time (sku, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_log' AND INDEX_NAME = 'idx_inv_log_ref');
SET @sql := IF(@idx = 0, 'ALTER TABLE inventory_log ADD INDEX idx_inv_log_ref (reference_no)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND INDEX_NAME = 'idx_billing_charge_biz_ref');
SET @sql := IF(@idx = 0, 'ALTER TABLE billing_charge ADD INDEX idx_billing_charge_biz_ref (biz_ref)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND INDEX_NAME = 'idx_billing_charge_billing_id');
SET @sql := IF(@idx = 0, 'ALTER TABLE billing_charge ADD INDEX idx_billing_charge_billing_id (billing_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_order' AND INDEX_NAME = 'idx_inbound_status_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE inbound_order ADD INDEX idx_inbound_status_time (status, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_order' AND INDEX_NAME = 'idx_inbound_wh_status');
SET @sql := IF(@idx = 0, 'ALTER TABLE inbound_order ADD INDEX idx_inbound_wh_status (warehouse_code, status)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_order' AND INDEX_NAME = 'idx_inbound_po_id');
SET @sql := IF(@idx = 0, 'ALTER TABLE inbound_order ADD INDEX idx_inbound_po_id (po_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'outbound_order' AND INDEX_NAME = 'idx_ob_customer_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE outbound_order ADD INDEX idx_ob_customer_time (customer_id, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_order' AND INDEX_NAME = 'idx_billing_order_customer_status');
SET @sql := IF(@idx = 0, 'ALTER TABLE billing_order ADD INDEX idx_billing_order_customer_status (customer_id, status)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_recharge' AND INDEX_NAME = 'idx_customer_recharge_customer_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE customer_recharge ADD INDEX idx_customer_recharge_customer_time (customer_id, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'async_io_job' AND INDEX_NAME = 'idx_async_io_op_status_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE async_io_job ADD INDEX idx_async_io_op_status_time (operator_id, status, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'async_io_job' AND INDEX_NAME = 'idx_async_io_status_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE async_io_job ADD INDEX idx_async_io_status_time (status, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_dev' AND INDEX_NAME = 'idx_product_dev_status_time');
SET @sql := IF(@idx = 0, 'ALTER TABLE product_dev ADD INDEX idx_product_dev_status_time (status, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
