-- 出库价格模板、仓租模板、地区配送规则与客户模板绑定迁移至 ERP（幂等）

-- 1. 出库价格模板（保留原 OMS 主键 ID，确保历史绑定与快照 100% 一致）
CREATE TABLE IF NOT EXISTS `erp_outbound_price_template` (
  `id` VARCHAR(50) NOT NULL,
  `name` VARCHAR(200) NOT NULL,
  `region_code` VARCHAR(50) NOT NULL DEFAULT 'jhb',
  `warehouse_id` VARCHAR(50) NOT NULL DEFAULT 'jhb',
  `status` VARCHAR(30) NOT NULL DEFAULT 'active',
  `handling` JSON NOT NULL,
  `shipping_by_region` JSON NOT NULL,
  `pickup_by_region` JSON NOT NULL,
  `updated_date` VARCHAR(40) NOT NULL DEFAULT '',
  `created_by` BIGINT NULL,
  `updated_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_erp_opt_region_status` (`region_code`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. 仓租模板（保留原 OMS 主键 ID）
CREATE TABLE IF NOT EXISTS `erp_storage_rent_template` (
  `id` VARCHAR(50) NOT NULL,
  `name` VARCHAR(200) NOT NULL,
  `warehouse_id` VARCHAR(50) NOT NULL DEFAULT 'jhb',
  `status` VARCHAR(30) NOT NULL DEFAULT 'active',
  `billing_unit` VARCHAR(30) NOT NULL DEFAULT 'volume',
  `price_per_cbm_per_day` DOUBLE NOT NULL DEFAULT 0,
  `price_per_piece_per_day` DOUBLE NOT NULL DEFAULT 0,
  `min_charge_per_day` DOUBLE NOT NULL DEFAULT 0,
  `free_storage_days` INT NOT NULL DEFAULT 30,
  `updated_date` VARCHAR(40) NOT NULL DEFAULT '',
  `updated_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. 地区配送规则（保留原 OMS 主键 ID，不对 code 建唯一索引以免迁移丢失历史停用/重复行）
CREATE TABLE IF NOT EXISTS `erp_region_dispatch_rule` (
  `id` VARCHAR(50) NOT NULL,
  `code` VARCHAR(50) NOT NULL,
  `label` VARCHAR(100) NOT NULL,
  `shipping_method` VARCHAR(50) NOT NULL DEFAULT '卡派',
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `remark` TEXT NULL,
  `sort_order` INT NOT NULL DEFAULT 0,
  `updated_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_erp_rdr_code_enabled` (`code`, `enabled`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. 客户按地区绑定出库价格模板
CREATE TABLE IF NOT EXISTS `erp_customer_price_template_binding` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `customer_id` BIGINT NOT NULL,
  `region_code` VARCHAR(50) NOT NULL,
  `template_id` VARCHAR(50) NOT NULL,
  `updated_by` BIGINT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_erp_cust_price_tpl` (`customer_id`, `region_code`),
  INDEX `idx_erp_cust_price_tpl_id` (`template_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. 幂等回填：从 oms_pricetemplate 迁移出库价格模板
SET @has_oms_pt := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'oms_pricetemplate'
);
SET @sql_backfill_pt := IF(
  @has_oms_pt > 0,
  'INSERT IGNORE INTO `erp_outbound_price_template`
    (`id`, `name`, `region_code`, `warehouse_id`, `status`, `handling`, `shipping_by_region`, `pickup_by_region`, `updated_date`)
   SELECT
    `id`,
    `name`,
    COALESCE(NULLIF(TRIM(`regionCode`), ''''), ''jhb''),
    COALESCE(NULLIF(TRIM(`warehouseId`), ''''), ''jhb''),
    COALESCE(NULLIF(TRIM(`status`), ''''), ''active''),
    IF(JSON_VALID(`handling`), CAST(`handling` AS JSON), JSON_OBJECT(''perOrderBase'', 8, ''perUnit'', 1.2, ''perSkuLine'', 2)),
    IF(JSON_VALID(`shippingByRegion`), CAST(`shippingByRegion` AS JSON), JSON_OBJECT()),
    IF(JSON_VALID(`pickupByRegion`), CAST(`pickupByRegion` AS JSON), JSON_OBJECT()),
    COALESCE(`updatedAt`, '''')
   FROM `oms_pricetemplate`',
  'SELECT 1'
);
PREPARE stmt_backfill_pt FROM @sql_backfill_pt;
EXECUTE stmt_backfill_pt;
DEALLOCATE PREPARE stmt_backfill_pt;

-- 6. 幂等回填：从 oms_storagerenttemplate 迁移仓租模板
SET @has_oms_st := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'oms_storagerenttemplate'
);
SET @sql_backfill_st := IF(
  @has_oms_st > 0,
  'INSERT IGNORE INTO `erp_storage_rent_template`
    (`id`, `name`, `warehouse_id`, `status`, `billing_unit`, `price_per_cbm_per_day`, `price_per_piece_per_day`, `min_charge_per_day`, `free_storage_days`, `updated_date`)
   SELECT
    `id`,
    `name`,
    COALESCE(NULLIF(TRIM(`warehouseId`), ''''), ''jhb''),
    COALESCE(NULLIF(TRIM(`status`), ''''), ''active''),
    COALESCE(NULLIF(TRIM(`billingUnit`), ''''), ''volume''),
    `pricePerCbmPerDay`,
    `pricePerPiecePerDay`,
    `minChargePerDay`,
    `freeStorageDays`,
    COALESCE(`updatedAt`, '''')
   FROM `oms_storagerenttemplate`',
  'SELECT 1'
);
PREPARE stmt_backfill_st FROM @sql_backfill_st;
EXECUTE stmt_backfill_st;
DEALLOCATE PREPARE stmt_backfill_st;

-- 7. 幂等回填：从 oms_regiondispatchrule 迁移地区配送规则
SET @has_oms_rdr := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'oms_regiondispatchrule'
);
SET @sql_backfill_rdr := IF(
  @has_oms_rdr > 0,
  'INSERT IGNORE INTO `erp_region_dispatch_rule`
    (`id`, `code`, `label`, `shipping_method`, `enabled`, `remark`, `sort_order`)
   SELECT
    `id`,
    LOWER(TRIM(`code`)),
    `label`,
    COALESCE(NULLIF(TRIM(`shippingMethod`), ''''), ''卡派''),
    IF(`enabled`, 1, 0),
    `remark`,
    CASE LOWER(TRIM(`code`)) WHEN ''jhb'' THEN 1 WHEN ''cpt'' THEN 2 WHEN ''dbn'' THEN 3 ELSE 10 END
   FROM `oms_regiondispatchrule`',
  'SELECT 1'
);
PREPARE stmt_backfill_rdr FROM @sql_backfill_rdr;
EXECUTE stmt_backfill_rdr;
DEALLOCATE PREPARE stmt_backfill_rdr;

-- 8. 幂等回填：从 oms_customeraccount.priceTemplateByRegion / priceTemplateId 迁移客户地区价格模板绑定（严格保持 jhb/cpt/dbn 现网语义）
SET @has_oms_ca := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'oms_customeraccount'
);
SET @sql_backfill_bind_jhb := IF(
  @has_oms_ca > 0,
  'INSERT IGNORE INTO `erp_customer_price_template_binding` (`customer_id`, `region_code`, `template_id`)
   SELECT
     c.id,
     ''jhb'',
     COALESCE(
       NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.jhb''))), ''null''),
       IF(
         NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.jhb''))), ''null'') IS NULL
         AND NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.cpt''))), ''null'') IS NULL
         AND NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.dbn''))), ''null'') IS NULL,
         NULLIF(TRIM(oa.priceTemplateId), ''''),
         NULL
       )
     ) AS tpl_id
   FROM `customer` c
   INNER JOIN `oms_customeraccount` oa ON oa.code = c.customer_code
   HAVING tpl_id IS NOT NULL AND tpl_id <> ''''',
  'SELECT 1'
);
PREPARE stmt_backfill_bind_jhb FROM @sql_backfill_bind_jhb;
EXECUTE stmt_backfill_bind_jhb;
DEALLOCATE PREPARE stmt_backfill_bind_jhb;

SET @sql_backfill_bind_cpt := IF(
  @has_oms_ca > 0,
  'INSERT IGNORE INTO `erp_customer_price_template_binding` (`customer_id`, `region_code`, `template_id`)
   SELECT
     c.id,
     ''cpt'',
     COALESCE(
       NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.cpt''))), ''null''),
       IF(
         NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.jhb''))), ''null'') IS NULL
         AND NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.cpt''))), ''null'') IS NULL
         AND NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.dbn''))), ''null'') IS NULL,
         NULLIF(TRIM(oa.priceTemplateId), ''''),
         NULL
       )
     ) AS tpl_id
   FROM `customer` c
   INNER JOIN `oms_customeraccount` oa ON oa.code = c.customer_code
   HAVING tpl_id IS NOT NULL AND tpl_id <> ''''',
  'SELECT 1'
);
PREPARE stmt_backfill_bind_cpt FROM @sql_backfill_bind_cpt;
EXECUTE stmt_backfill_bind_cpt;
DEALLOCATE PREPARE stmt_backfill_bind_cpt;

SET @sql_backfill_bind_dbn := IF(
  @has_oms_ca > 0,
  'INSERT IGNORE INTO `erp_customer_price_template_binding` (`customer_id`, `region_code`, `template_id`)
   SELECT
     c.id,
     ''dbn'',
     COALESCE(
       NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.dbn''))), ''null''),
       IF(
         NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.jhb''))), ''null'') IS NULL
         AND NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.cpt''))), ''null'') IS NULL
         AND NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(oa.priceTemplateByRegion), oa.priceTemplateByRegion, ''{}''), ''$.dbn''))), ''null'') IS NULL,
         NULLIF(TRIM(oa.priceTemplateId), ''''),
         NULL
       )
     ) AS tpl_id
   FROM `customer` c
   INNER JOIN `oms_customeraccount` oa ON oa.code = c.customer_code
   HAVING tpl_id IS NOT NULL AND tpl_id <> ''''',
  'SELECT 1'
);
PREPARE stmt_backfill_bind_dbn FROM @sql_backfill_bind_dbn;
EXECUTE stmt_backfill_bind_dbn;
DEALLOCATE PREPARE stmt_backfill_bind_dbn;

-- 9. 同步 ERP 权限：默认授予系统管理员 (admin) 和财务 (finance)
INSERT INTO `sys_permission` (`perm_code`, `perm_name`, `module`) VALUES
  ('outbound_price_template.view', '出库价格与地区模板 · 查看', 'outbound_price_template'),
  ('outbound_price_template.manage', '出库价格与地区模板 · 维护', 'outbound_price_template')
ON DUPLICATE KEY UPDATE `perm_name` = VALUES(`perm_name`), `module` = VALUES(`module`);

INSERT IGNORE INTO `sys_role_permission` (`role_code`, `perm_code`) VALUES
  ('admin', 'outbound_price_template.view'),
  ('admin', 'outbound_price_template.manage'),
  ('finance', 'outbound_price_template.view'),
  ('finance', 'outbound_price_template.manage');
