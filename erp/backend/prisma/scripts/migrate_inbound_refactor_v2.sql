-- 货盘与电商入库流程重构：外箱全局唯一码、独立箱状态、断点续作草稿、数量差异、异常箱管理、尺寸审计日志与按箱永久库存
-- 兼容历史数据，可幂等重复执行。

-- 0. 确保 operation_log 具备幂等键 client_request_id（兼容旧库）
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_log' AND COLUMN_NAME = 'client_request_id');
SET @sql := IF(@col = 0, 'ALTER TABLE `operation_log` ADD COLUMN `client_request_id` VARCHAR(120) NULL AFTER `target_id`, ADD INDEX `idx_oplog_idempotency` (`module`, `action`, `client_request_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 1. inbound_order 增加 business_mode（pallet / ecommerce）
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_order' AND COLUMN_NAME = 'business_mode');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_order` ADD COLUMN `business_mode` VARCHAR(20) NULL AFTER `inbound_type`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE `inbound_order`
SET `business_mode` = CASE
  WHEN `oms_customer_code` IS NOT NULL AND TRIM(`oms_customer_code`) <> ''
       AND (`source_warehouse_code` IS NULL OR TRIM(`source_warehouse_code`) = '')
  THEN 'ecommerce'
  ELSE 'pallet'
END
WHERE `business_mode` IS NULL OR TRIM(`business_mode`) = '';

-- 2. product 增加 owner_customer_code（货主隔离实测尺寸）
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product' AND COLUMN_NAME = 'owner_customer_code');
SET @sql := IF(@col = 0, 'ALTER TABLE `product` ADD COLUMN `owner_customer_code` VARCHAR(30) NULL AFTER `customer_sku`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE `product`
SET `owner_customer_code` = SUBSTRING_INDEX(SUBSTRING_INDEX(`remark`, 'OMS客户:', -1), ' ', 1)
WHERE (`owner_customer_code` IS NULL OR TRIM(`owner_customer_code`) = '')
  AND `remark` LIKE '%OMS客户:%';

-- 3. inbound_carton 扩展独立箱级生命周期与追踪字段
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'warehouse_code');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `warehouse_code` VARCHAR(30) NULL AFTER `box_seq`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'customer_code');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `customer_code` VARCHAR(30) NULL AFTER `warehouse_code`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'product_id');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `product_id` BIGINT NULL AFTER `customer_code`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'sku');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `sku` VARCHAR(30) NULL AFTER `product_id`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'forecast_qty');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `forecast_qty` INT NOT NULL DEFAULT 0 AFTER `sku`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'actual_qty');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `actual_qty` INT NULL AFTER `forecast_qty`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'diff_qty');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `diff_qty` INT NOT NULL DEFAULT 0 AFTER `actual_qty`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'putaway_qty');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `putaway_qty` INT NOT NULL DEFAULT 0 AFTER `diff_qty`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'remaining_qty');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `remaining_qty` INT NOT NULL DEFAULT 0 AFTER `putaway_qty`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'work_status');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `work_status` VARCHAR(30) NOT NULL DEFAULT ''pending_receive'' AFTER `status`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'inventory_status');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `inventory_status` VARCHAR(30) NOT NULL DEFAULT ''none'' AFTER `work_status`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'location_id');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `location_id` BIGINT NULL AFTER `inventory_status`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'location_code');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `location_code` VARCHAR(30) NULL AFTER `location_id`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'counted_at');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `counted_at` DATETIME(3) NULL AFTER `received_by`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'counted_by');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `counted_by` BIGINT NULL AFTER `counted_at`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'putaway_at');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `putaway_at` DATETIME(3) NULL AFTER `counted_by`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'putaway_by');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `putaway_by` BIGINT NULL AFTER `putaway_at`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'is_legacy_mixed');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `is_legacy_mixed` TINYINT(1) NOT NULL DEFAULT 0 AFTER `putaway_by`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'active_exception_id');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `active_exception_id` BIGINT NULL AFTER `is_legacy_mixed`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'version');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `version` INT NOT NULL DEFAULT 1 AFTER `active_exception_id`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'counting_lock_user_id');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `counting_lock_user_id` BIGINT NULL AFTER `version`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'counting_lock_device_id');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `counting_lock_device_id` VARCHAR(100) NULL AFTER `counting_lock_user_id`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'counting_lock_at');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `counting_lock_at` DATETIME(3) NULL AFTER `counting_lock_device_id`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND COLUMN_NAME = 'updated_at');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_carton` ADD COLUMN `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) AFTER `created_at`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 回填历史外箱归属仓库、客户、SKU与状态（不破坏历史单据）
UPDATE `inbound_carton` c
JOIN `inbound_order` o ON o.id = c.inbound_id
SET
  c.warehouse_code = COALESCE(NULLIF(c.warehouse_code, ''), o.warehouse_code),
  c.customer_code = COALESCE(NULLIF(c.customer_code, ''), o.oms_customer_code)
WHERE c.warehouse_code IS NULL OR c.warehouse_code = '';

UPDATE `inbound_carton` c
JOIN (
  SELECT carton_id,
         COUNT(DISTINCT sku) AS sku_cnt,
         MIN(product_id) AS first_product_id,
         MIN(sku) AS first_sku,
         SUM(qty) AS total_qty
  FROM `inbound_carton_item`
  GROUP BY carton_id
) ci ON ci.carton_id = c.id
SET
  c.is_legacy_mixed = CASE WHEN ci.sku_cnt > 1 THEN 1 ELSE 0 END,
  c.product_id = COALESCE(c.product_id, ci.first_product_id),
  c.sku = COALESCE(NULLIF(c.sku, ''), ci.first_sku),
  c.forecast_qty = CASE WHEN c.forecast_qty = 0 THEN ci.total_qty ELSE c.forecast_qty END;

UPDATE `inbound_carton` c
JOIN `inbound_order` o ON o.id = c.inbound_id
SET
  c.work_status = CASE
    WHEN o.status = 'cancelled' THEN 'voided'
    WHEN o.status IN ('completed', 'confirmed') THEN 'shelved'
    WHEN o.status = 'pending_putaway' THEN 'pending_putaway'
    WHEN c.status = 'received' THEN 'pending_count'
    ELSE 'pending_receive'
  END,
  c.inventory_status = CASE
    WHEN o.status IN ('completed', 'confirmed') THEN 'in_stock'
    ELSE 'none'
  END,
  c.actual_qty = CASE
    WHEN o.status IN ('completed', 'confirmed', 'pending_putaway') AND c.actual_qty IS NULL THEN c.forecast_qty
    ELSE c.actual_qty
  END,
  c.putaway_qty = CASE
    WHEN o.status IN ('completed', 'confirmed') AND c.putaway_qty = 0 THEN COALESCE(c.actual_qty, c.forecast_qty)
    ELSE c.putaway_qty
  END,
  c.remaining_qty = CASE
    WHEN o.status IN ('completed', 'confirmed') AND c.remaining_qty = 0 THEN COALESCE(c.actual_qty, c.forecast_qty)
    ELSE c.remaining_qty
  END
WHERE c.work_status = 'pending_receive' AND (o.status <> 'pending_receipt' OR c.status = 'received');

-- 外箱码全局唯一索引（仅在无重复历史箱码时创建；若有重复则先由人工核对）
SET @has_uk := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND INDEX_NAME = 'uk_carton_box_code_global');
SET @dup_cnt := (SELECT COUNT(*) FROM (SELECT box_code FROM `inbound_carton` GROUP BY box_code HAVING COUNT(*) > 1) t);
SET @sql := IF(@has_uk = 0 AND @dup_cnt = 0, 'ALTER TABLE `inbound_carton` ADD UNIQUE KEY `uk_carton_box_code_global` (`box_code`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @has_idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND INDEX_NAME = 'idx_carton_wh_work_status');
SET @sql := IF(@has_idx = 0, 'ALTER TABLE `inbound_carton` ADD INDEX `idx_carton_wh_work_status` (`warehouse_code`, `work_status`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @has_idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_carton' AND INDEX_NAME = 'idx_carton_sku');
SET @sql := IF(@has_idx = 0, 'ALTER TABLE `inbound_carton` ADD INDEX `idx_carton_sku` (`sku`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4. inbound_putaway_item 关联外箱码
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_putaway_item' AND COLUMN_NAME = 'carton_id');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_putaway_item` ADD COLUMN `carton_id` BIGINT NULL AFTER `inbound_item_id`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_putaway_item' AND COLUMN_NAME = 'box_code');
SET @sql := IF(@col = 0, 'ALTER TABLE `inbound_putaway_item` ADD COLUMN `box_code` VARCHAR(50) NULL AFTER `carton_id`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @has_idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_putaway_item' AND INDEX_NAME = 'idx_putaway_carton');
SET @sql := IF(@has_idx = 0, 'ALTER TABLE `inbound_putaway_item` ADD INDEX `idx_putaway_carton` (`carton_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5. 全局永久外箱码注册表（防止已作废/已清空/已归档箱码被重复分配）
CREATE TABLE IF NOT EXISTS `inbound_box_code_registry` (
  `box_code` VARCHAR(64) NOT NULL,
  `inbound_id` BIGINT NULL,
  `inbound_no` VARCHAR(30) NOT NULL,
  `customer_code` VARCHAR(30) NULL,
  `warehouse_code` VARCHAR(30) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'active',
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `voided_at` DATETIME(3) NULL,
  `archived_at` DATETIME(3) NULL,
  PRIMARY KEY (`box_code`),
  INDEX `idx_box_reg_inbound` (`inbound_no`),
  INDEX `idx_box_reg_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `inbound_box_code_registry` (`box_code`, `inbound_id`, `inbound_no`, `customer_code`, `warehouse_code`, `status`, `created_at`)
SELECT c.box_code, c.inbound_id, o.inbound_no, o.oms_customer_code, o.warehouse_code,
       CASE WHEN o.status = 'cancelled' THEN 'voided' ELSE 'active' END,
       c.created_at
FROM `inbound_carton` c
JOIN `inbound_order` o ON o.id = c.inbound_id;

-- 6. 电商外箱清点断点续作草稿表
CREATE TABLE IF NOT EXISTS `inbound_carton_count_draft` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `carton_id` BIGINT NOT NULL,
  `box_code` VARCHAR(50) NOT NULL,
  `inbound_id` BIGINT NOT NULL,
  `sku` VARCHAR(30) NOT NULL,
  `counted_qty` INT NULL,
  `length_cm` DECIMAL(8, 2) NULL,
  `width_cm` DECIMAL(8, 2) NULL,
  `height_cm` DECIMAL(8, 2) NULL,
  `remeasure` TINYINT(1) NOT NULL DEFAULT 0,
  `current_step` VARCHAR(30) NOT NULL DEFAULT 'qty',
  `operator_id` BIGINT NOT NULL,
  `operator_name` VARCHAR(50) NULL,
  `device_id` VARCHAR(100) NULL,
  `draft_version` INT NOT NULL DEFAULT 1,
  `client_saved_at` DATETIME(3) NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_carton_count_draft_carton` (`carton_id`),
  INDEX `idx_carton_draft_box` (`box_code`),
  INDEX `idx_carton_draft_inbound` (`inbound_id`),
  CONSTRAINT `fk_carton_draft_carton` FOREIGN KEY (`carton_id`) REFERENCES `inbound_carton` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. 电商外箱数量差异记录表（逐箱留痕，禁止汇总抵消）
CREATE TABLE IF NOT EXISTS `inbound_carton_discrepancy` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `inbound_id` BIGINT NOT NULL,
  `inbound_no` VARCHAR(30) NOT NULL,
  `carton_id` BIGINT NOT NULL,
  `box_code` VARCHAR(50) NOT NULL,
  `customer_code` VARCHAR(30) NULL,
  `warehouse_code` VARCHAR(30) NOT NULL,
  `product_id` BIGINT NOT NULL,
  `sku` VARCHAR(30) NOT NULL,
  `forecast_qty` INT NOT NULL,
  `actual_qty` INT NOT NULL,
  `diff_qty` INT NOT NULL,
  `discrepancy_type` VARCHAR(20) NOT NULL,
  `notified_erp` TINYINT(1) NOT NULL DEFAULT 1,
  `acknowledged` TINYINT(1) NOT NULL DEFAULT 0,
  `acknowledged_by` BIGINT NULL,
  `acknowledged_at` DATETIME(3) NULL,
  `operator_id` BIGINT NULL,
  `operator_name` VARCHAR(50) NULL,
  `remark` VARCHAR(500) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_carton_diff_inbound` (`inbound_id`),
  INDEX `idx_carton_diff_box` (`box_code`),
  INDEX `idx_carton_diff_customer` (`customer_code`),
  INDEX `idx_carton_diff_sku` (`sku`),
  INDEX `idx_carton_diff_type_time` (`discrepancy_type`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. 电商异常箱独立管理表
CREATE TABLE IF NOT EXISTS `inbound_carton_exception` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `inbound_id` BIGINT NOT NULL,
  `inbound_no` VARCHAR(30) NOT NULL,
  `carton_id` BIGINT NOT NULL,
  `box_code` VARCHAR(50) NOT NULL,
  `customer_code` VARCHAR(30) NULL,
  `warehouse_code` VARCHAR(30) NOT NULL,
  `product_id` BIGINT NULL,
  `sku` VARCHAR(30) NULL,
  `exception_type` VARCHAR(30) NOT NULL,
  `blocking` TINYINT(1) NOT NULL DEFAULT 1,
  `status` VARCHAR(30) NOT NULL DEFAULT 'pending',
  `description` VARCHAR(500) NULL,
  `reported_by` BIGINT NULL,
  `reported_by_name` VARCHAR(50) NULL,
  `reported_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `resolution` VARCHAR(500) NULL,
  `resolved_by` BIGINT NULL,
  `resolved_by_name` VARCHAR(50) NULL,
  `resolved_at` DATETIME(3) NULL,
  `recounted_at` DATETIME(3) NULL,
  `recounted_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_carton_exc_inbound_status` (`inbound_id`, `status`),
  INDEX `idx_carton_exc_carton_status` (`carton_id`, `status`),
  INDEX `idx_carton_exc_box` (`box_code`),
  INDEX `idx_carton_exc_wh_status` (`warehouse_code`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. SKU 实测尺寸变更审计表
CREATE TABLE IF NOT EXISTS `product_dimension_log` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `product_id` BIGINT NOT NULL,
  `sku` VARCHAR(30) NOT NULL,
  `customer_code` VARCHAR(30) NULL,
  `inbound_no` VARCHAR(30) NULL,
  `box_code` VARCHAR(50) NULL,
  `old_length_cm` DECIMAL(8, 2) NULL,
  `old_width_cm` DECIMAL(8, 2) NULL,
  `old_height_cm` DECIMAL(8, 2) NULL,
  `new_length_cm` DECIMAL(8, 2) NOT NULL,
  `new_width_cm` DECIMAL(8, 2) NOT NULL,
  `new_height_cm` DECIMAL(8, 2) NOT NULL,
  `change_type` VARCHAR(20) NOT NULL,
  `operator_id` BIGINT NULL,
  `operator_name` VARCHAR(50) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_dim_log_product` (`product_id`, `created_at`),
  INDEX `idx_dim_log_sku` (`sku`),
  INDEX `idx_dim_log_box` (`box_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 10. 按箱永久库存追踪表（兼容移库、盘点、整箱出库、拆箱拣货）
CREATE TABLE IF NOT EXISTS `inventory_box` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `box_code` VARCHAR(50) NOT NULL,
  `carton_id` BIGINT NOT NULL,
  `inbound_id` BIGINT NOT NULL,
  `inbound_no` VARCHAR(30) NOT NULL,
  `customer_code` VARCHAR(30) NULL,
  `warehouse_code` VARCHAR(30) NOT NULL,
  `location_id` BIGINT NOT NULL,
  `location_code` VARCHAR(30) NOT NULL,
  `product_id` BIGINT NOT NULL,
  `sku` VARCHAR(30) NOT NULL,
  `putaway_qty` INT NOT NULL,
  `outbound_qty` INT NOT NULL DEFAULT 0,
  `remaining_qty` INT NOT NULL,
  `inventory_status` VARCHAR(20) NOT NULL DEFAULT 'in_stock',
  `inventory_location_id` BIGINT NULL,
  `putaway_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `putaway_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_inv_box_code` (`box_code`),
  UNIQUE KEY `uk_inv_box_carton` (`carton_id`),
  INDEX `idx_inv_box_wh_loc_sku` (`warehouse_code`, `location_id`, `sku`),
  INDEX `idx_inv_box_sku_wh` (`sku`, `warehouse_code`),
  INDEX `idx_inv_box_inbound` (`inbound_id`),
  INDEX `idx_inv_box_customer` (`customer_code`),
  INDEX `idx_inv_box_status` (`inventory_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
