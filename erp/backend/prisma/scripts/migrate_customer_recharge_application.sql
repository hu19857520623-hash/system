CREATE TABLE IF NOT EXISTS customer_recharge_application (
  id BIGINT NOT NULL AUTO_INCREMENT,
  recharge_no VARCHAR(30) NOT NULL,
  customer_id BIGINT NOT NULL,
  amount DECIMAL(14,2) NOT NULL,
  payment_method_id VARCHAR(50) NOT NULL,
  bank_name VARCHAR(100) NOT NULL,
  account_name VARCHAR(100) NOT NULL,
  account_number VARCHAR(100) NOT NULL,
  bank_reference VARCHAR(100) NOT NULL,
  approved_reference VARCHAR(100) NULL,
  approved_proof_sha256 CHAR(64) NULL,
  proof_filename VARCHAR(150) NOT NULL,
  proof_mime VARCHAR(30) NOT NULL,
  proof_sha256 CHAR(64) NOT NULL,
  proof_data MEDIUMBLOB NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  review_note VARCHAR(300) NULL,
  reviewed_by BIGINT NULL,
  reviewed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_recharge_application_no (recharge_no),
  UNIQUE KEY uk_recharge_application_bank_ref (account_number, approved_reference),
  UNIQUE KEY uk_recharge_application_proof (approved_proof_sha256),
  KEY idx_recharge_application_status (status, id),
  KEY idx_recharge_application_customer (customer_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 写入/同步默认收款银行账户（农行福州桥北支行 · 黄天 · 6228480068617869976；若管理员后续在页面手动更新则不覆盖）
SET @has_oms_paymentmethod := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'oms_paymentmethod'
);
SET @pm_sql := IF(
  @has_oms_paymentmethod > 0,
  'INSERT INTO oms_paymentmethod (id, type, title, enabled, sortOrder, bankName, accountName, accountNumber, branch, swiftCode, qrCodeUrl, accountId, customText, updatedAt) VALUES (''pm-bank'', ''bank_transfer'', ''对公转账'', 1, 0, ''农行福州桥北支行'', ''黄天'', ''6228480068617869976'', '''', '''', NULL, NULL, ''请转账至上述银行账户，上传充值凭证并填写银行交易流水号，财务核实到账后入账。'', ''2026-12-08'') ON DUPLICATE KEY UPDATE enabled = 1, type = ''bank_transfer'', sortOrder = 0, bankName = IF(IFNULL(updatedAt, '''') < ''2026-12-08'' OR TRIM(IFNULL(bankName, '''')) = '''', VALUES(bankName), bankName), accountName = IF(IFNULL(updatedAt, '''') < ''2026-12-08'' OR TRIM(IFNULL(accountName, '''')) = '''', VALUES(accountName), accountName), accountNumber = IF(IFNULL(updatedAt, '''') < ''2026-12-08'' OR TRIM(IFNULL(accountNumber, '''')) = '''', VALUES(accountNumber), accountNumber), branch = IF(IFNULL(updatedAt, '''') < ''2026-12-08'', '''', branch), swiftCode = IF(IFNULL(updatedAt, '''') < ''2026-12-08'', '''', swiftCode), customText = IF(IFNULL(updatedAt, '''') < ''2026-12-08'' OR TRIM(IFNULL(customText, '''')) = '''', VALUES(customText), customText), updatedAt = IF(IFNULL(updatedAt, '''') < ''2026-12-08'' OR TRIM(IFNULL(accountNumber, '''')) = '''', VALUES(updatedAt), updatedAt)',
  'SELECT 1'
);
PREPARE pm_stmt FROM @pm_sql;
EXECUTE pm_stmt;
DEALLOCATE PREPARE pm_stmt;

-- 为已具备 billing:read 的现有客户账号补齐 billing:recharge 权限，便于在 OMS 左侧进入账户充值上传凭证
SET @has_oms_customeraccount := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'oms_customeraccount'
);
SET @perm_sql := IF(
  @has_oms_customeraccount > 0,
  'UPDATE oms_customeraccount SET permissions = JSON_ARRAY_APPEND(permissions, ''$'', ''billing:recharge'') WHERE status = ''active'' AND JSON_VALID(permissions) AND JSON_CONTAINS(permissions, ''"billing:read"'') AND NOT JSON_CONTAINS(permissions, ''"billing:recharge"'')',
  'SELECT 1'
);
PREPARE perm_stmt FROM @perm_sql;
EXECUTE perm_stmt;
DEALLOCATE PREPARE perm_stmt;
