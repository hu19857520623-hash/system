-- 增值服务工单 + 收费模板 + 仓内人员归属仓库

-- 0. 确保日流水编码表存在（TKL+YYYYMMDD+流水 依赖）
CREATE TABLE IF NOT EXISTS `daily_business_code` (
  `prefix` VARCHAR(3) NOT NULL,
  `business_date` CHAR(8) NOT NULL,
  `current_serial` INT UNSIGNED NOT NULL,
  PRIMARY KEY (`prefix`, `business_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 1. sys_user 增加可选所属仓库字段（兼容幂等执行）
SET @has_user_wh := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sys_user' AND COLUMN_NAME = 'warehouse_code'
);
SET @sql_add_user_wh := IF(
  @has_user_wh = 0,
  'ALTER TABLE `sys_user` ADD COLUMN `warehouse_code` VARCHAR(30) NULL AFTER `workstation`',
  'SELECT 1'
);
PREPARE stmt_add_user_wh FROM @sql_add_user_wh;
EXECUTE stmt_add_user_wh;
DEALLOCATE PREPARE stmt_add_user_wh;

-- 1b. 确保 billing_charge 具备追溯与幂等字段（供工单计费直连 BillingService.createCharge）
SET @has_bc_op := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND COLUMN_NAME = 'operation_type');
SET @sql_bc_op := IF(@has_bc_op = 0, 'ALTER TABLE `billing_charge` ADD COLUMN `operation_type` VARCHAR(30) NULL', 'SELECT 1');
PREPARE s1 FROM @sql_bc_op; EXECUTE s1; DEALLOCATE PREPARE s1;

SET @has_bc_idem := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND COLUMN_NAME = 'idempotency_key');
SET @sql_bc_idem := IF(@has_bc_idem = 0, 'ALTER TABLE `billing_charge` ADD COLUMN `idempotency_key` VARCHAR(160) NULL, ADD UNIQUE KEY `uk_billing_charge_idempotency_key` (`idempotency_key`)', 'SELECT 1');
PREPARE s2 FROM @sql_bc_idem; EXECUTE s2; DEALLOCATE PREPARE s2;

SET @has_bc_calc := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND COLUMN_NAME = 'calc_basis');
SET @sql_bc_calc := IF(@has_bc_calc = 0, 'ALTER TABLE `billing_charge` ADD COLUMN `calc_basis` JSON NULL', 'SELECT 1');
PREPARE s3 FROM @sql_bc_calc; EXECUTE s3; DEALLOCATE PREPARE s3;

SET @has_bc_rule := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND COLUMN_NAME = 'rule_snapshot');
SET @sql_bc_rule := IF(@has_bc_rule = 0, 'ALTER TABLE `billing_charge` ADD COLUMN `rule_snapshot` JSON NULL', 'SELECT 1');
PREPARE s4 FROM @sql_bc_rule; EXECUTE s4; DEALLOCATE PREPARE s4;

SET @has_bc_rev := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND COLUMN_NAME = 'reversal_of');
SET @sql_bc_rev := IF(@has_bc_rev = 0, 'ALTER TABLE `billing_charge` ADD COLUMN `reversal_of` BIGINT NULL', 'SELECT 1');
PREPARE s5 FROM @sql_bc_rev; EXECUTE s5; DEALLOCATE PREPARE s5;

SET @has_bc_occ := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_charge' AND COLUMN_NAME = 'occurred_at');
SET @sql_bc_occ := IF(@has_bc_occ = 0, 'ALTER TABLE `billing_charge` ADD COLUMN `occurred_at` DATETIME(3) NULL', 'SELECT 1');
PREPARE s6 FROM @sql_bc_occ; EXECUTE s6; DEALLOCATE PREPARE s6;

-- 2. 工单收费模板主表
CREATE TABLE IF NOT EXISTS `vas_fee_template` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `template_name` VARCHAR(120) NOT NULL,
  `customer_id` BIGINT NULL,
  `warehouse_code` VARCHAR(30) NOT NULL,
  `currency` VARCHAR(10) NOT NULL DEFAULT 'CNY',
  `effective_at` DATETIME(3) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'active',
  `version` INT NOT NULL DEFAULT 1,
  `remark` VARCHAR(500) NULL,
  `created_by` BIGINT NULL,
  `updated_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_vas_tpl_scope` (`customer_id`, `warehouse_code`, `status`),
  INDEX `idx_vas_tpl_wh_status` (`warehouse_code`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. 工单收费模板服务明细
CREATE TABLE IF NOT EXISTS `vas_fee_template_item` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `template_id` BIGINT NOT NULL,
  `service_type` VARCHAR(30) NOT NULL,
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `billing_mode` VARCHAR(30) NOT NULL,
  `unit_price` DECIMAL(12, 2) NULL,
  `remark` VARCHAR(300) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_vas_tpl_item_service` (`template_id`, `service_type`),
  INDEX `idx_vas_tpl_item_tpl` (`template_id`),
  CONSTRAINT `fk_vas_tpl_item_tpl` FOREIGN KEY (`template_id`) REFERENCES `vas_fee_template` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. 增值服务工单主表
CREATE TABLE IF NOT EXISTS `vas_work_order` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `work_order_no` VARCHAR(30) NOT NULL,
  `client_request_id` VARCHAR(80) NULL,
  `customer_id` BIGINT NOT NULL,
  `oms_customer_code` VARCHAR(30) NOT NULL,
  `warehouse_code` VARCHAR(30) NOT NULL,
  `service_type` VARCHAR(30) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `ref_type` VARCHAR(20) NULL,
  `ref_no` VARCHAR(80) NULL,
  `primary_sku` VARCHAR(60) NULL,
  `box_no` VARCHAR(80) NULL,
  `apply_qty` INT NOT NULL DEFAULT 1,
  `actual_qty` INT NULL,
  `service_payload` JSON NULL,
  `customer_remark` TEXT NULL,
  `assignee_id` BIGINT NULL,
  `assignee_name` VARCHAR(50) NULL,
  `claimed_at` DATETIME(3) NULL,
  `result_summary` TEXT NULL,
  `check_result` VARCHAR(200) NULL,
  `diff_remark` TEXT NULL,
  `reject_reason` TEXT NULL,
  `estimated_currency` VARCHAR(10) NOT NULL DEFAULT 'CNY',
  `estimated_amount` DECIMAL(14, 2) NULL,
  `estimated_is_manual_quote` TINYINT(1) NOT NULL DEFAULT 0,
  `estimated_pricing_snapshot` JSON NULL,
  `final_currency` VARCHAR(10) NULL,
  `final_amount` DECIMAL(14, 2) NULL,
  `template_id` BIGINT NULL,
  `template_name` VARCHAR(120) NULL,
  `template_version` INT NULL,
  `completed_at` DATETIME(3) NULL,
  `completed_by` BIGINT NULL,
  `cancelled_at` DATETIME(3) NULL,
  `created_by_oms_user` VARCHAR(80) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_vas_wo_no` (`work_order_no`),
  UNIQUE KEY `uk_vas_wo_customer_client_req` (`customer_id`, `client_request_id`),
  INDEX `idx_vas_wo_customer_time` (`customer_id`, `created_at`),
  INDEX `idx_vas_wo_oms_code_time` (`oms_customer_code`, `created_at`),
  INDEX `idx_vas_wo_wh_status` (`warehouse_code`, `status`, `created_at`),
  INDEX `idx_vas_wo_service_status` (`service_type`, `status`),
  INDEX `idx_vas_wo_ref_no` (`ref_no`),
  INDEX `idx_vas_wo_sku` (`primary_sku`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. 工单明细（SKU / 库位 / 箱号）
CREATE TABLE IF NOT EXISTS `vas_work_order_item` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `work_order_id` BIGINT NOT NULL,
  `sku` VARCHAR(60) NULL,
  `product_name` VARCHAR(300) NULL,
  `location_code` VARCHAR(50) NULL,
  `box_no` VARCHAR(80) NULL,
  `apply_qty` INT NOT NULL DEFAULT 1,
  `actual_qty` INT NULL,
  `remark` VARCHAR(500) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_vas_wo_item_wo` (`work_order_id`),
  INDEX `idx_vas_wo_item_sku` (`sku`),
  CONSTRAINT `fk_vas_wo_item_wo` FOREIGN KEY (`work_order_id`) REFERENCES `vas_work_order` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. 工单附件（客户标签/参考附件 + 仓库回传照片/视频）
CREATE TABLE IF NOT EXISTS `vas_work_order_attachment` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `work_order_id` BIGINT NOT NULL,
  `scene` VARCHAR(30) NOT NULL,
  `file_name` VARCHAR(200) NOT NULL,
  `file_path` VARCHAR(500) NOT NULL,
  `mime_type` VARCHAR(100) NOT NULL,
  `file_size` INT NOT NULL DEFAULT 0,
  `uploaded_by_side` VARCHAR(10) NOT NULL,
  `uploaded_by_id` BIGINT NULL,
  `uploaded_by_name` VARCHAR(80) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_vas_wo_att_wo_scene` (`work_order_id`, `scene`),
  CONSTRAINT `fk_vas_wo_att_wo` FOREIGN KEY (`work_order_id`) REFERENCES `vas_work_order` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. 工单费用明细与单价快照
CREATE TABLE IF NOT EXISTS `vas_work_order_fee` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `work_order_id` BIGINT NOT NULL,
  `work_order_no` VARCHAR(30) NOT NULL,
  `client_request_id` VARCHAR(80) NULL,
  `customer_id` BIGINT NOT NULL,
  `warehouse_code` VARCHAR(30) NOT NULL,
  `service_type` VARCHAR(30) NOT NULL,
  `template_id` BIGINT NULL,
  `template_name` VARCHAR(120) NULL,
  `template_version` INT NULL,
  `billing_mode` VARCHAR(30) NOT NULL,
  `currency` VARCHAR(10) NOT NULL DEFAULT 'CNY',
  `unit_price` DECIMAL(12, 2) NULL,
  `billable_qty` DECIMAL(12, 2) NOT NULL DEFAULT 1.00,
  `qty_source` VARCHAR(30) NOT NULL,
  `amount` DECIMAL(14, 2) NOT NULL,
  `is_manual_quote` TINYINT(1) NOT NULL DEFAULT 0,
  `billing_charge_id` BIGINT NULL,
  `charge_no` VARCHAR(40) NULL,
  `remark` VARCHAR(500) NULL,
  `created_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_vas_wo_fee_wo` (`work_order_id`),
  INDEX `idx_vas_wo_fee_no` (`work_order_no`),
  INDEX `idx_vas_wo_fee_customer` (`customer_id`, `created_at`),
  CONSTRAINT `fk_vas_wo_fee_wo` FOREIGN KEY (`work_order_id`) REFERENCES `vas_work_order` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. 工单操作日志
CREATE TABLE IF NOT EXISTS `vas_work_order_log` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `work_order_id` BIGINT NOT NULL,
  `work_order_no` VARCHAR(30) NOT NULL,
  `operator_side` VARCHAR(10) NOT NULL,
  `operator_id` BIGINT NULL,
  `operator_name` VARCHAR(80) NOT NULL,
  `action` VARCHAR(30) NOT NULL,
  `from_status` VARCHAR(20) NULL,
  `to_status` VARCHAR(20) NULL,
  `remark` TEXT NULL,
  `detail` JSON NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_vas_wo_log_wo_time` (`work_order_id`, `created_at`),
  INDEX `idx_vas_wo_log_no` (`work_order_no`),
  CONSTRAINT `fk_vas_wo_log_wo` FOREIGN KEY (`work_order_id`) REFERENCES `vas_work_order` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. 给所有现有 OMS 客户账号补充开放工单读写权限（若表存在且尚无该权限）
SET @has_oms_customer := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'oms_customeraccount'
);
SET @sql_grant_wo_read := IF(
  @has_oms_customer > 0,
  'UPDATE `oms_customeraccount` SET `permissions` = JSON_ARRAY_APPEND(`permissions`, ''$'', ''work_order:read'') WHERE JSON_VALID(`permissions`) AND JSON_TYPE(`permissions`) = ''ARRAY'' AND JSON_SEARCH(`permissions`, ''one'', ''work_order:read'') IS NULL',
  'SELECT 1'
);
PREPARE stmt_grant_wo_read FROM @sql_grant_wo_read;
EXECUTE stmt_grant_wo_read;
DEALLOCATE PREPARE stmt_grant_wo_read;

SET @sql_grant_wo_write := IF(
  @has_oms_customer > 0,
  'UPDATE `oms_customeraccount` SET `permissions` = JSON_ARRAY_APPEND(`permissions`, ''$'', ''work_order:write'') WHERE JSON_VALID(`permissions`) AND JSON_TYPE(`permissions`) = ''ARRAY'' AND JSON_SEARCH(`permissions`, ''one'', ''work_order:write'') IS NULL',
  'SELECT 1'
);
PREPARE stmt_grant_wo_write FROM @sql_grant_wo_write;
EXECUTE stmt_grant_wo_write;
DEALLOCATE PREPARE stmt_grant_wo_write;

-- 10. 同步 ERP 工单处理与工单收费模板权限到 sys_permission / sys_role_permission
INSERT INTO `sys_permission` (`perm_code`, `perm_name`, `module`) VALUES
  ('work_order.view', '工单处理 · 查看', 'work_order'),
  ('work_order.assign', '工单处理 · 领取/指派', 'work_order'),
  ('work_order.process', '工单处理 · 处理/驳回/完成', 'work_order'),
  ('work_order_fee_template.view', '工单收费模板 · 查看', 'work_order_fee_template'),
  ('work_order_fee_template.manage', '工单收费模板 · 维护', 'work_order_fee_template')
ON DUPLICATE KEY UPDATE `perm_name` = VALUES(`perm_name`), `module` = VALUES(`module`);

INSERT IGNORE INTO `sys_role_permission` (`role_code`, `perm_code`) VALUES
  ('admin', 'work_order.view'),
  ('admin', 'work_order.assign'),
  ('admin', 'work_order.process'),
  ('admin', 'work_order_fee_template.view'),
  ('admin', 'work_order_fee_template.manage'),
  ('finance', 'work_order.view'),
  ('finance', 'work_order_fee_template.view'),
  ('finance', 'work_order_fee_template.manage'),
  ('warehouse', 'work_order.view'),
  ('warehouse', 'work_order.assign'),
  ('warehouse', 'work_order.process'),
  ('warehouse_manager', 'work_order.view'),
  ('warehouse_manager', 'work_order.assign'),
  ('warehouse_manager', 'work_order.process'),
  ('inbound_clerk', 'work_order.view'),
  ('inbound_clerk', 'work_order.assign'),
  ('inbound_clerk', 'work_order.process'),
  ('outbound_clerk', 'work_order.view'),
  ('outbound_clerk', 'work_order.assign'),
  ('outbound_clerk', 'work_order.process'),
  ('returns_clerk', 'work_order.view'),
  ('returns_clerk', 'work_order.assign'),
  ('returns_clerk', 'work_order.process'),
  ('warehouse_reviewer', 'work_order.view'),
  ('warehouse_reviewer', 'work_order.assign'),
  ('warehouse_reviewer', 'work_order.process');
