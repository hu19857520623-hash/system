-- 增值服务工单建单幂等键（兼容幂等执行）
SET @has_vas_wo_client_req := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vas_work_order' AND COLUMN_NAME = 'client_request_id'
);
SET @sql_add_vas_wo_client_req := IF(
  @has_vas_wo_client_req = 0,
  'ALTER TABLE `vas_work_order` ADD COLUMN `client_request_id` VARCHAR(80) NULL AFTER `work_order_no`, ADD UNIQUE KEY `uk_vas_wo_customer_client_req` (`customer_id`, `client_request_id`)',
  'SELECT 1'
);
PREPARE stmt_vas_wo_client_req FROM @sql_add_vas_wo_client_req;
EXECUTE stmt_vas_wo_client_req;
DEALLOCATE PREPARE stmt_vas_wo_client_req;
