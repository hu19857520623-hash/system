-- 出库流程优化：纸箱规格、客户纸箱价、验货打印进度。兼容历史数据，可幂等重复执行。

CREATE TABLE IF NOT EXISTS `outbound_carton_spec` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `spec_code` VARCHAR(30) NOT NULL,
  `name` VARCHAR(100) NOT NULL,
  `barcode` VARCHAR(50) NOT NULL,
  `length_cm` DECIMAL(10, 2) NOT NULL,
  `width_cm` DECIMAL(10, 2) NOT NULL,
  `height_cm` DECIMAL(10, 2) NOT NULL,
  `unit_price` DECIMAL(12, 2) NOT NULL DEFAULT 0,
  `warehouse_code` VARCHAR(30) NULL,
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `remark` VARCHAR(200) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ob_carton_spec_code` (`spec_code`),
  UNIQUE KEY `uk_ob_carton_spec_barcode` (`barcode`),
  KEY `idx_ob_carton_spec_wh` (`warehouse_code`, `enabled`, `sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `outbound_carton_spec_price` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `spec_id` BIGINT NOT NULL,
  `customer_id` BIGINT NOT NULL,
  `unit_price` DECIMAL(12, 2) NOT NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ob_carton_spec_customer` (`spec_id`, `customer_id`),
  KEY `idx_ob_carton_spec_price_customer` (`customer_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `outbound_review_progress` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `outbound_id` BIGINT NOT NULL,
  `operator_id` BIGINT NULL,
  `progress_json` JSON NOT NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ob_review_progress_order` (`outbound_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `outbound_review_unit` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `outbound_id` BIGINT NOT NULL,
  `outbound_item_id` BIGINT NOT NULL,
  `sku` VARCHAR(30) NOT NULL,
  `source_barcode` VARCHAR(50) NULL,
  `unit_seq` INT NOT NULL,
  `label_unit_index` INT NULL,
  `review_status` VARCHAR(20) NOT NULL DEFAULT 'reviewed',
  `print_status` VARCHAR(30) NOT NULL DEFAULT 'not_required',
  `print_count` INT NOT NULL DEFAULT 0,
  `printed_at` DATETIME(3) NULL,
  `reprint_count` INT NOT NULL DEFAULT 0,
  `operator_id` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ob_review_unit` (`outbound_id`, `outbound_item_id`, `unit_seq`),
  KEY `idx_ob_review_unit_order` (`outbound_id`, `print_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'erp_outbound_price_template' AND COLUMN_NAME = 'packaging');
SET @sql := IF(@col = 0, 'ALTER TABLE `erp_outbound_price_template` ADD COLUMN `packaging` JSON NULL AFTER `pickup_by_region`', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
