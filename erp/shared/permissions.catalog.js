"use strict";
/**
 * ERP 权限单源配置（SSOT）
 * 后端、Java auth-service、用户管理页均由此导出；改分组/标签后请跑 sync:java-permissions + sync:permissions
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.OFFICE_ROLE_CODES = exports.WAREHOUSE_STAFF_ROLE_CODES = exports.EXPORT_MODULE_PERM = exports.EXPORT_PERM_ROLES = exports.ALL_PERM_CODES = exports.LEAD_SELF_ASSIGN_ROLE_CODES = exports.LEAD_ASSIGNEE_ROLE_CODES = exports.ROLE_DEFINITIONS = exports.ROLE_SIDE_LABELS = exports.ROLE_CODE_TEMPLATE = exports.ROLE_PERM_TEMPLATES = exports.PERM_ALIASES = exports.DEPRECATED_PERM_CODES = exports.PERM_GROUPS = void 0;
exports.isExportPermission = isExportPermission;
exports.canAssignPermission = canAssignPermission;
exports.exportPermForModule = exportPermForModule;
exports.permLabel = permLabel;
exports.permModule = permModule;
exports.filterAssignablePerms = filterAssignablePerms;
exports.normalizePermCodes = normalizePermCodes;
exports.defaultPermsForRoleCode = defaultPermsForRoleCode;
exports.templatePermsForRoleName = templatePermsForRoleName;
exports.roleDefinition = roleDefinition;
exports.roleSide = roleSide;
exports.catalogRoleName = catalogRoleName;
exports.isKnownRoleCode = isKnownRoleCode;
exports.isWarehouseStaffRole = isWarehouseStaffRole;
exports.canUseWarehouseClient = canUseWarehouseClient;
exports.roleCodesBySide = roleCodesBySide;
/** 按业务模块分组的权限（用户管理勾选 UI + sys_permission 中文名） */
exports.PERM_GROUPS = [
    {
        label: '工作台',
        perms: [
            { id: 'dashboard.view', label: '工作台 · 访问' },
            { id: 'dashboard.kpi_inventory', label: '工作台 · 可用库存指标' },
            { id: 'dashboard.kpi_products', label: '工作台 · 商品 SKU 指标' },
            { id: 'dashboard.kpi_suppliers', label: '工作台 · 活跃供应商指标' },
            { id: 'dashboard.kpi_leads', label: '工作台 · 线索总数指标' },
            { id: 'dashboard.kpi_purchase', label: '工作台 · 待审 PO 指标' },
            { id: 'dashboard.kpi_audit', label: '工作台 · 待审选品指标' },
            { id: 'dashboard.kpi_sync', label: '工作台 · 同步失败指标' },
            { id: 'dashboard.trends_logistics', label: '工作台 · 中转仓收货趋势' },
            { id: 'dashboard.pipeline_domestic', label: '工作台 · 国内供应链看板' },
            { id: 'dashboard.pipeline_overseas', label: '工作台 · 海外仓作业看板' },
        ],
    },
    {
        label: '获客与销售',
        perms: [
            { id: 'leads_pool.view', label: '线索池 · 查看' },
            { id: 'leads_pool.create', label: '线索池 · 新建/导入' },
            { id: 'leads_pool.assign', label: '线索池 · 分配销售' },
            { id: 'leads_pool.view_all', label: '线索池 · 查看全部销售线索' },
            { id: 'leads_follow.view', label: '我的线索/待跟进 · 查看' },
            { id: 'leads_follow.edit', label: '我的线索/待跟进 · 写跟进/成交' },
            { id: 'leads_deals.view', label: '成交管理 · 查看' },
            { id: 'leads_deals.edit', label: '成交管理 · 编辑/上传资料' },
            { id: 'leads_reports.view', label: '获客报表 · 查看' },
            { id: 'leads_pool.export', label: '线索池 · 导出' },
            { id: 'leads_deals.export', label: '成交管理 · 导出' },
            { id: 'leads_reports.export', label: '获客报表 · 导出' },
        ],
    },
    {
        label: '商品与选品',
        perms: [
            { id: 'products.view', label: '商品主数据 · 查看' },
            { id: 'products.edit', label: '商品主数据 · 编辑' },
            { id: 'products.import', label: '商品主数据 · 导入' },
            { id: 'products.print_label', label: '商品主数据 · 打印 SKU 标签' },
            { id: 'products.export', label: '商品主数据 · 导出' },
            { id: 'sku_query.export', label: 'SKU 查询 · 导出' },
            { id: 'product_dev.view', label: '产品开发 · 查看' },
            { id: 'product_dev.create', label: '产品开发 · 新建' },
            { id: 'product_dev.edit', label: '产品开发 · 编辑' },
            { id: 'product_audit.view', label: '产品审核 · 查看' },
            { id: 'product_audit.approve', label: '产品审核 · 通过' },
            { id: 'product_audit.reject', label: '产品审核 · 驳回' },
            { id: 'product_audit.label', label: '产品审核 · 标签' },
            { id: 'product_audit.purchase_qty', label: '产品审核 · 采购数量' },
        ],
    },
    {
        label: '采购（国内）',
        perms: [
            { id: 'suppliers.view', label: '供应商 · 查看' },
            { id: 'suppliers.edit', label: '供应商 · 编辑' },
            { id: 'purchase.view', label: '采购订单 · 查看' },
            { id: 'purchase.create', label: '采购订单 · 创建' },
            { id: 'purchase.assign', label: '采购订单 · 需求分配' },
            { id: 'purchase.po_audit', label: '采购订单 · 主管审核/驳回' },
            { id: 'purchase.mark_paid', label: '采购订单 · 标记打款' },
            { id: 'purchase.export', label: '采购订单 · 导出' },
        ],
    },
    {
        label: '物流中转（国内）',
        perms: [
            { id: 'logistics_wh.view', label: '物流中转仓 · 查看' },
            { id: 'logistics_wh.receive', label: '物流中转仓 · 收货' },
            { id: 'logistics_wh.manage', label: '物流中转仓 · 管理' },
            { id: 'logistics_wh.export', label: '中转仓库存 · 导出' },
            { id: 'create_inbound.view', label: '发运海外仓 · 查看' },
            { id: 'create_inbound.create', label: '发运海外仓 · 创建' },
            { id: 'create_inbound.label', label: '发运海外仓 · 标签' },
            { id: 'mingrui.view', label: '明瑞物流 · 查看' },
            { id: 'mingrui.manage', label: '明瑞物流 · 下单/改单' },
        ],
    },
    {
        label: '海外仓储作业',
        perms: [
            { id: 'warehouse_location.view', label: '库位管理 · 查看' },
            { id: 'warehouse_location.edit', label: '库位管理 · 编辑' },
            { id: 'warehouse_location.batch_create', label: '库位管理 · 批量生成' },
            { id: 'inbound.view', label: '入库单 · 查看' },
            { id: 'inbound.arrival_scan', label: '入库 · 到仓扫描' },
            { id: 'inbound.receive', label: '入库 · 开始收货' },
            { id: 'inbound.qc', label: '入库 · 清点' },
            { id: 'inbound.putaway', label: '入库 · 上架' },
            { id: 'inbound.handle_exception', label: '入库 · 异常放行' },
            { id: 'inbound.confirm_diff', label: '入库单 · 确认差异' },
            { id: 'return.view', label: '退件 · 查看' },
            { id: 'return.receive', label: '退件 · 确认收货' },
            { id: 'return.process', label: '退件 · 处理完成' },
            { id: 'return.export', label: '退件 · 导出' },
            { id: 'outbound.view', label: '出库单 · 查看' },
            { id: 'outbound.create', label: '出库单 · 创建' },
            { id: 'outbound.relabel', label: '出库 · 换标确认' },
            { id: 'outbound.pick', label: '出库 · 拣货（网页）' },
            { id: 'outbound.pack', label: '出库 · 打包' },
            { id: 'outbound.ship', label: '出库 · 发运' },
            { id: 'outbound.export', label: '出库单 · 导出' },
            { id: 'anheng.view', label: '安衡测量仪 · 查看' },
            { id: 'anheng.test', label: '安衡测量仪 · 联调' },
            { id: 'work_order.view', label: '工单处理 · 查看' },
            { id: 'work_order.assign', label: '工单处理 · 领取/指派' },
            { id: 'work_order.process', label: '工单处理 · 处理/驳回/完成' },
        ],
    },
    {
        label: '库存与盘点',
        perms: [
            { id: 'inventory_query.view', label: '库存查询 · 查看' },
            { id: 'inventory_query.detail', label: '库存查询 · 详情' },
            { id: 'inventory_query.adjust', label: '库存查询 · 调整库位' },
            { id: 'inventory_query.reclaim_refund', label: '货盘持有 · 收回并按原购买单退款' },
            { id: 'inventory_query.export', label: '库存查询 · 导出' },
            { id: 'wms_reports.view', label: '作业报表 · 查看' },
            { id: 'wms_reports.export', label: '作业报表 · 导出' },
            { id: 'stocktake.view', label: '盘点 · 查看' },
            { id: 'stocktake.create', label: '盘点 · 创建' },
            { id: 'stocktake.count', label: '盘点 · 初盘/复盘（网页录入）' },
            { id: 'stocktake.approve', label: '盘点 · 审批调整' },
            { id: 'capacity.view', label: '容量预警 · 查看' },
            { id: 'capacity.manage', label: '容量预警 · 刷新' },
        ],
    },
    {
        label: '运营',
        perms: [
            { id: 'pricing.view', label: '货盘库存 · 查看' },
            { id: 'pricing.set', label: '货盘库存 · 定价' },
            { id: 'pricing.sync_oms', label: '货盘库存 · 同步 OMS' },
        ],
    },
    {
        label: '财务',
        perms: [
            { id: 'cost.view', label: '采购货款 · 查看' },
            { id: 'cost.export', label: '采购货款 · 导出' },
            { id: 'operating_ledger.view', label: '经营收支 · 查看' },
            { id: 'operating_ledger.manage', label: '经营收支 · 记账' },
            { id: 'operating_ledger.export', label: '经营收支 · 导出' },
            { id: 'billing.view', label: '仓库作业费用明细 · 查看' },
            { id: 'billing.generate', label: '仓库作业费用明细 · 生成' },
            { id: 'billing.manual', label: '仓库作业费用明细 · 手工入账' },
            { id: 'billing.export', label: '仓库作业费用明细 · 导出' },
            { id: 'inbound_fee.view', label: '入库计费 · 查看' },
            { id: 'inbound_fee.manage', label: '入库计费 · 配置' },
            { id: 'outbound_price_template.view', label: '出库价格与地区模板 · 查看' },
            { id: 'outbound_price_template.manage', label: '出库价格与地区模板 · 维护' },
            { id: 'work_order_fee_template.view', label: '工单收费模板 · 查看' },
            { id: 'work_order_fee_template.manage', label: '工单收费模板 · 维护' },
            { id: 'receivable_payable.view', label: '海运账单 · 查看' },
            { id: 'receivable_payable.manual', label: '海运账单 · 手工' },
            { id: 'receivable_payable.export', label: '海运账单 · 导出' },
            { id: 'budget_credit.view', label: '客户充值明细 · 查看' },
            { id: 'budget_credit.create', label: '客户充值明细 · 创建' },
            { id: 'budget_credit.export', label: '客户充值明细 · 导出' },
            { id: 'profit_analysis.view', label: '利润/采购分析 · 查看' },
            { id: 'reports.view', label: '经营报表 · 查看' },
        ],
    },
    {
        label: '同步与审计',
        perms: [
            { id: 'sync.view', label: '同步日志 · 查看' },
            { id: 'sync.retry', label: '同步日志 · 重试' },
            { id: 'sync.export', label: '同步日志 · 导出' },
            { id: 'operation_log.view', label: '操作日志 · 查看' },
            { id: 'flow_debug.export', label: '流程调试 · 导出' },
            { id: 'operation_log.view', label: '操作日志 · 查看' },
        ],
    },
    {
        label: '系统',
        perms: [
            { id: 'async_io.import', label: '异步任务 · 导入' },
            { id: 'async_io.export', label: '异步任务 · 导出' },
            { id: 'permissions.view', label: '用户管理 · 查看' },
            { id: 'permissions.manage', label: '用户管理 · 管理' },
            { id: 'announcement.manage', label: '系统公告 · 发布' },
        ],
    },
];
/** 已废弃权限码，读取/写入时自动剔除 */
exports.DEPRECATED_PERM_CODES = [
    'create_inbound.push',
    'mingrui.order',
    'pricing.freight_callback',
    'purchase.box_label',
    'store_monitor.view',
    'store_monitor.view_all',
    'store_monitor.assign',
    'store_monitor.manage',
];
/** 旧码 → 新码；值为 null 表示直接删除 */
exports.PERM_ALIASES = {
    'create_inbound.push': null,
    'mingrui.order': 'mingrui.manage',
    'pricing.freight_callback': null,
    'purchase.box_label': null,
    'store_monitor.view': null,
    'store_monitor.view_all': null,
    'store_monitor.assign': null,
    'store_monitor.manage': null,
};
/** 角色默认权限模板（按中文角色名） */
exports.ROLE_PERM_TEMPLATES = {
    系统管理员: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.kpi_products', 'dashboard.kpi_suppliers', 'dashboard.kpi_leads',
        'dashboard.kpi_purchase', 'dashboard.kpi_audit', 'dashboard.kpi_sync', 'dashboard.trends_logistics',
        'dashboard.pipeline_domestic', 'dashboard.pipeline_overseas',
        'leads_pool.view', 'leads_pool.create', 'leads_pool.assign', 'leads_pool.view_all', 'leads_follow.view', 'leads_follow.edit',
        'leads_deals.view', 'leads_deals.edit', 'leads_reports.view',
        'leads_pool.export', 'leads_deals.export', 'leads_reports.export',
        'products.view', 'products.edit', 'products.import', 'products.print_label', 'products.export', 'sku_query.export',
        'product_dev.view', 'product_dev.create', 'product_dev.edit',
        'product_audit.view', 'product_audit.approve', 'product_audit.reject', 'product_audit.label', 'product_audit.purchase_qty',
        'suppliers.view', 'suppliers.edit',
        'purchase.view', 'purchase.create', 'purchase.assign', 'purchase.po_audit', 'purchase.mark_paid', 'purchase.export',
        'logistics_wh.view', 'logistics_wh.receive', 'logistics_wh.manage', 'logistics_wh.export',
        'create_inbound.view', 'create_inbound.create', 'create_inbound.label',
        'mingrui.view', 'mingrui.manage',
        'warehouse_location.view', 'warehouse_location.edit', 'warehouse_location.batch_create',
        'inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.handle_exception', 'inbound.confirm_diff',
        'return.view', 'return.receive', 'return.process', 'return.export',
        'outbound.view', 'outbound.create', 'outbound.relabel', 'outbound.pick', 'outbound.pack', 'outbound.ship', 'outbound.export',
        'anheng.view', 'anheng.test',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.adjust', 'inventory_query.export', 'inventory_query.reclaim_refund',
        'stocktake.view', 'stocktake.create', 'stocktake.count', 'stocktake.approve',
        'capacity.view', 'capacity.manage', 'wms_reports.view', 'wms_reports.export',
        'inbound_fee.view', 'inbound_fee.manage',
        'outbound_price_template.view', 'outbound_price_template.manage',
        'work_order_fee_template.view', 'work_order_fee_template.manage',
        'pricing.view', 'pricing.set', 'pricing.sync_oms',
        'cost.view', 'cost.export', 'operating_ledger.view', 'operating_ledger.manage', 'operating_ledger.export',
        'billing.view', 'billing.generate', 'billing.manual', 'billing.export',
        'receivable_payable.view', 'receivable_payable.manual', 'receivable_payable.export',
        'budget_credit.view', 'budget_credit.create', 'budget_credit.export',
        'profit_analysis.view', 'reports.view',
        'sync.view', 'sync.retry', 'sync.export', 'operation_log.view', 'flow_debug.export',
        'async_io.import', 'async_io.export',
        'permissions.view', 'permissions.manage', 'announcement.manage',
    ],
    采购主管: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.kpi_products', 'dashboard.kpi_suppliers', 'dashboard.kpi_purchase',
        'dashboard.kpi_audit', 'dashboard.kpi_sync', 'dashboard.trends_logistics', 'dashboard.pipeline_domestic', 'dashboard.pipeline_overseas',
        'products.view', 'suppliers.view', 'suppliers.edit',
        'purchase.view', 'purchase.create', 'purchase.assign', 'purchase.po_audit', 'purchase.mark_paid', 'purchase.export', 'sku_query.export',
        'logistics_wh.view', 'logistics_wh.receive', 'logistics_wh.manage', 'logistics_wh.export',
        'create_inbound.view', 'create_inbound.create', 'create_inbound.label',
        'mingrui.view', 'mingrui.manage',
        'warehouse_location.view', 'warehouse_location.edit', 'warehouse_location.batch_create',
        'inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.handle_exception', 'inbound.confirm_diff',
        'return.view', 'return.receive', 'return.process',
        'anheng.view', 'anheng.test',
        'outbound.view', 'outbound.create', 'outbound.relabel', 'outbound.pick', 'outbound.pack', 'outbound.ship',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.adjust',
        'pricing.view',
        'cost.view', 'cost.export', 'sync.view', 'sync.retry', 'sync.export', 'operation_log.view',
        'profit_analysis.view',
        'async_io.import', 'async_io.export',
    ],
    采购: [
        'dashboard.view', 'dashboard.kpi_products', 'dashboard.kpi_suppliers', 'dashboard.kpi_purchase', 'dashboard.pipeline_domestic',
        'products.view', 'suppliers.view',
        'purchase.view', 'purchase.create', 'purchase.mark_paid', 'purchase.export', 'sku_query.export',
        'logistics_wh.view', 'logistics_wh.receive', 'logistics_wh.export',
        'create_inbound.view', 'create_inbound.create', 'create_inbound.label',
        'mingrui.view', 'mingrui.manage',
        'warehouse_location.view',
        'inbound.view', 'inventory_query.view', 'inventory_query.detail',
        'outbound.view', 'outbound.create',
        'pricing.view',
        'sync.view',
    ],
    销售: [
        'dashboard.view', 'dashboard.kpi_leads',
        'leads_pool.view', 'leads_pool.create',
        'leads_follow.view', 'leads_follow.edit',
        'leads_deals.view', 'leads_deals.edit',
        'leads_reports.view',
        'leads_pool.export', 'leads_deals.export', 'leads_reports.export',
    ],
    销售主管: [
        'dashboard.view', 'dashboard.kpi_leads',
        'leads_pool.view', 'leads_pool.create', 'leads_pool.assign', 'leads_pool.view_all',
        'leads_follow.view', 'leads_follow.edit',
        'leads_deals.view', 'leads_deals.edit',
        'leads_reports.view',
        'leads_pool.export', 'leads_deals.export', 'leads_reports.export',
        'operation_log.view', 'async_io.export',
    ],
    财务: [
        'dashboard.view', 'dashboard.kpi_purchase', 'dashboard.kpi_sync', 'dashboard.pipeline_domestic',
        'products.view',
        'pricing.view', 'inventory_query.view', 'inventory_query.detail', 'inventory_query.reclaim_refund',
        'purchase.view',
        'cost.view', 'cost.export', 'operating_ledger.view', 'operating_ledger.manage', 'operating_ledger.export',
        'billing.view', 'billing.generate', 'billing.manual', 'billing.export',
        'wms_reports.view',
        'inbound_fee.view', 'inbound_fee.manage',
        'outbound_price_template.view', 'outbound_price_template.manage',
        'work_order.view', 'work_order_fee_template.view', 'work_order_fee_template.manage',
        'receivable_payable.view', 'receivable_payable.manual', 'receivable_payable.export',
        'reports.view', 'profit_analysis.view',
        'budget_credit.view', 'budget_credit.create', 'budget_credit.export',
        'async_io.export',
    ],
    产品开发主管: [
        'dashboard.view', 'dashboard.kpi_products', 'dashboard.kpi_audit', 'dashboard.pipeline_domestic',
        'products.view', 'products.edit', 'products.import', 'products.print_label', 'products.export', 'sku_query.export',
        'product_dev.view', 'product_dev.create', 'product_dev.edit',
        'product_audit.view', 'product_audit.approve', 'product_audit.reject', 'product_audit.label', 'product_audit.purchase_qty',
        'pricing.view', 'pricing.set',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.adjust',
        'operation_log.view',
        'async_io.import', 'async_io.export',
    ],
    产品开发: [
        'dashboard.view', 'dashboard.kpi_products',
        'products.view',
        'product_dev.view', 'product_dev.create', 'product_dev.edit',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.adjust', 'sku_query.export',
    ],
    陪跑: [
        'dashboard.view', 'dashboard.kpi_products',
        'products.view',
        'pricing.view', 'pricing.set', 'pricing.sync_oms',
        'inventory_query.view',
    ],
    陪跑1: [
        'dashboard.view', 'dashboard.kpi_products',
        'products.view',
        'pricing.view', 'pricing.set', 'pricing.sync_oms',
        'inventory_query.view',
    ],
    陪跑2: [
        'dashboard.view', 'dashboard.kpi_products',
        'products.view',
        'pricing.view', 'pricing.set', 'pricing.sync_oms',
        'inventory_query.view',
    ],
    运营: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.kpi_products', 'dashboard.pipeline_overseas',
        'products.view',
        'pricing.view', 'pricing.set', 'pricing.sync_oms',
        'inventory_query.view', 'inventory_query.detail',
        'inbound.view', 'outbound.view',
    ],
    运营主管: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.kpi_products', 'dashboard.pipeline_overseas',
        'products.view',
        'pricing.view', 'pricing.set', 'pricing.sync_oms',
        'inventory_query.view', 'inventory_query.detail',
        'inbound.view', 'outbound.view',
        'operation_log.view', 'async_io.export',
    ],
    仓库: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.kpi_products', 'dashboard.kpi_sync',
        'dashboard.trends_logistics', 'dashboard.pipeline_overseas',
        'products.view', 'products.print_label',
        'logistics_wh.view', 'logistics_wh.receive', 'logistics_wh.manage',
        'create_inbound.view', 'create_inbound.create', 'create_inbound.label',
        'warehouse_location.view', 'warehouse_location.edit', 'warehouse_location.batch_create',
        'inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.confirm_diff',
        'return.view', 'return.receive', 'return.process', 'return.export',
        'anheng.view', 'anheng.test',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'outbound.view', 'outbound.create', 'outbound.relabel', 'outbound.pick', 'outbound.pack', 'outbound.ship', 'outbound.export',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.adjust', 'inventory_query.export',
        'stocktake.view', 'stocktake.create', 'stocktake.count', 'stocktake.approve',
        'capacity.view', 'capacity.manage', 'wms_reports.view', 'wms_reports.export',
        'sync.view', 'sync.retry', 'operation_log.view',
    ],
    仓库操作: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.kpi_products', 'dashboard.kpi_sync',
        'dashboard.trends_logistics', 'dashboard.pipeline_overseas',
        'products.view', 'products.print_label',
        'logistics_wh.view', 'logistics_wh.receive', 'logistics_wh.manage',
        'create_inbound.view', 'create_inbound.create', 'create_inbound.label',
        'warehouse_location.view', 'warehouse_location.edit', 'warehouse_location.batch_create',
        'inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.confirm_diff',
        'return.view', 'return.receive', 'return.process', 'return.export',
        'anheng.view', 'anheng.test',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'outbound.view', 'outbound.create', 'outbound.relabel', 'outbound.pick', 'outbound.pack', 'outbound.ship', 'outbound.export',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.adjust', 'inventory_query.export',
        'stocktake.view', 'stocktake.create', 'stocktake.count',
        'capacity.view', 'wms_reports.view', 'wms_reports.export',
        'sync.view',
    ],
    仓库主管: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.kpi_products', 'dashboard.kpi_sync',
        'dashboard.trends_logistics', 'dashboard.pipeline_overseas',
        'products.view', 'products.print_label',
        'logistics_wh.view', 'logistics_wh.receive', 'logistics_wh.manage', 'logistics_wh.export',
        'create_inbound.view', 'create_inbound.create', 'create_inbound.label',
        'warehouse_location.view', 'warehouse_location.edit', 'warehouse_location.batch_create',
        'inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.handle_exception', 'inbound.confirm_diff',
        'return.view', 'return.receive', 'return.process', 'return.export',
        'anheng.view', 'anheng.test',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'outbound.view', 'outbound.create', 'outbound.relabel', 'outbound.pick', 'outbound.pack', 'outbound.ship', 'outbound.export',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.adjust', 'inventory_query.export',
        'stocktake.view', 'stocktake.create', 'stocktake.count', 'stocktake.approve',
        'capacity.view', 'capacity.manage', 'wms_reports.view', 'wms_reports.export',
        'sync.view', 'sync.retry', 'sync.export', 'operation_log.view',
    ],
    入库员: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.pipeline_overseas',
        'products.view', 'products.print_label',
        'warehouse_location.view',
        'inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway',
        'anheng.view', 'anheng.test',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.export',
    ],
    出库员: [
        'dashboard.view', 'dashboard.kpi_inventory', 'dashboard.pipeline_overseas',
        'products.view',
        'outbound.view', 'outbound.relabel', 'outbound.pick', 'outbound.pack', 'outbound.ship', 'outbound.export',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'inventory_query.view', 'inventory_query.detail', 'inventory_query.export',
    ],
    退货员: [
        'dashboard.view', 'dashboard.kpi_inventory',
        'products.view',
        'warehouse_location.view',
        'return.view', 'return.receive', 'return.process', 'return.export',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'inbound.view',
        'inventory_query.view', 'inventory_query.detail',
    ],
    复核员: [
        'dashboard.view', 'dashboard.kpi_inventory',
        'products.view',
        'outbound.view', 'outbound.pack', 'outbound.export',
        'work_order.view', 'work_order.assign', 'work_order.process',
        'inventory_query.view',
    ],
};
/** 后端 roleCode → 权限模板名 */
exports.ROLE_CODE_TEMPLATE = {
    admin: '系统管理员',
    ops: '运营',
    ops_manager: '运营主管',
    purchaser: '采购',
    purchase_manager: '采购主管',
    finance: '财务',
    cs: '销售',
    sales_manager: '销售主管',
    coach: '陪跑',
    coach1: '陪跑1',
    coach2: '陪跑2',
    viewer: '产品开发',
    warehouse: '仓库操作',
    warehouse_manager: '仓库主管',
    inbound_clerk: '入库员',
    outbound_clerk: '出库员',
    returns_clerk: '退货员',
    warehouse_reviewer: '复核员',
    dev_manager: '产品开发主管',
};
exports.ROLE_SIDE_LABELS = {
    office: '办公职位',
    warehouse: '仓储职位',
    system: '系统',
};
/** 角色元数据（种子 / 管理页）。side=warehouse 表示仓内岗位，仍使用同一 ERP 网页，无独立 PDA/仓储端 App */
exports.ROLE_DEFINITIONS = [
    { roleCode: 'admin', roleName: '系统管理员', templateKey: '系统管理员', description: '拥有全部业务权限', side: 'system' },
    { roleCode: 'ops', roleName: '运营', templateKey: '运营', description: '货盘定价与日常运营', side: 'office' },
    { roleCode: 'ops_manager', roleName: '运营主管', templateKey: '运营主管', description: '运营协调与货盘管理', side: 'office' },
    { roleCode: 'purchaser', roleName: '采购', templateKey: '采购', description: '采购下单、发运与明瑞物流', side: 'office' },
    { roleCode: 'purchase_manager', roleName: '采购主管', templateKey: '采购主管', description: '采购分配、主管审核与国内物流协调', side: 'office' },
    { roleCode: 'warehouse_manager', roleName: '仓库主管', templateKey: '仓库主管', description: '仓内作业管理、盘点审批与异常处理', side: 'warehouse' },
    { roleCode: 'warehouse', roleName: '仓库操作', templateKey: '仓库操作', description: '收货、上架、出库与盘点', side: 'warehouse' },
    { roleCode: 'inbound_clerk', roleName: '入库员', templateKey: '入库员', description: '到仓扫描、收货清点与上架', side: 'warehouse' },
    { roleCode: 'outbound_clerk', roleName: '出库员', templateKey: '出库员', description: '出库拣货、打包与发运', side: 'warehouse' },
    { roleCode: 'returns_clerk', roleName: '退货员', templateKey: '退货员', description: '退件收货与处理', side: 'warehouse' },
    { roleCode: 'warehouse_reviewer', roleName: '复核员', templateKey: '复核员', description: '出库复核', side: 'warehouse' },
    { roleCode: 'finance', roleName: '财务', templateKey: '财务', description: '结算、充值与报表', side: 'office' },
    { roleCode: 'cs', roleName: '销售', templateKey: '销售', description: '线索跟进与成交', side: 'office' },
    { roleCode: 'sales_manager', roleName: '销售主管', templateKey: '销售主管', description: '线索分配、团队跟进与报表', side: 'office' },
    { roleCode: 'dev_manager', roleName: '产品开发主管', templateKey: '产品开发主管', description: '选品审核与定价', side: 'office' },
    { roleCode: 'viewer', roleName: '产品开发', templateKey: '产品开发', description: '选品提交', side: 'office' },
    { roleCode: 'coach', roleName: '陪跑', templateKey: '陪跑', description: '定价与 OMS 同步', side: 'office' },
    { roleCode: 'coach1', roleName: '陪跑1', templateKey: '陪跑1', description: '定价与 OMS 同步', side: 'office' },
    { roleCode: 'coach2', roleName: '陪跑2', templateKey: '陪跑2', description: '定价与 OMS 同步', side: 'office' },
];
/** 可被分配为线索归属人的销售角色 */
exports.LEAD_ASSIGNEE_ROLE_CODES = ['cs', 'sales_manager'];
/** 新建线索时强制归属当前登录人的销售角色（不含销售主管） */
exports.LEAD_SELF_ASSIGN_ROLE_CODES = ['cs'];
const PERM_LABEL_MAP = new Map(exports.PERM_GROUPS.flatMap((g) => g.perms.map((p) => [p.id, p.label])));
exports.ALL_PERM_CODES = exports.PERM_GROUPS.flatMap((g) => g.perms.map((p) => p.id));
/** 导出权限只能授予这些职位。系统管理员不在名单里，但始终可以授予。 */
exports.EXPORT_PERM_ROLES = {
    'leads_pool.export': ['cs', 'sales_manager'],
    'leads_deals.export': ['cs', 'sales_manager'],
    'leads_reports.export': ['cs', 'sales_manager'],
    'products.export': ['dev_manager'],
    'sku_query.export': ['viewer', 'dev_manager', 'purchaser', 'purchase_manager'],
    'purchase.export': ['purchaser', 'purchase_manager'],
    'logistics_wh.export': ['purchaser', 'purchase_manager', 'warehouse_manager'],
    'return.export': ['returns_clerk', 'warehouse', 'warehouse_manager'],
    'outbound.export': ['outbound_clerk', 'warehouse', 'warehouse_manager', 'warehouse_reviewer'],
    'inventory_query.export': ['warehouse', 'warehouse_manager', 'inbound_clerk', 'outbound_clerk'],
    'wms_reports.export': ['warehouse', 'warehouse_manager'],
    'cost.export': ['finance', 'purchase_manager'],
    'operating_ledger.export': ['finance'],
    'billing.export': ['finance'],
    'receivable_payable.export': ['finance'],
    'budget_credit.export': ['finance'],
    'sync.export': ['purchase_manager', 'warehouse_manager'],
    'flow_debug.export': [],
};
exports.EXPORT_MODULE_PERM = {
    '线索': 'leads_pool.export',
    '线索池': 'leads_pool.export',
    leads: 'leads_pool.export',
    '成交客户': 'leads_deals.export',
    leads_deals: 'leads_deals.export',
    '获客报表': 'leads_reports.export',
    leads_report: 'leads_reports.export',
    '商品主数据': 'products.export',
    products: 'products.export',
    'SKU查询': 'sku_query.export',
    sku_query: 'sku_query.export',
    '采购订单': 'purchase.export',
    purchase: 'purchase.export',
    '中转仓库存': 'logistics_wh.export',
    logistics_inventory: 'logistics_wh.export',
    '退件': 'return.export',
    returns: 'return.export',
    '出库单': 'outbound.export',
    outbound: 'outbound.export',
    '库存': 'inventory_query.export',
    inventory: 'inventory_query.export',
    '作业报表': 'wms_reports.export',
    wms_reports: 'wms_reports.export',
    '采购货款': 'cost.export',
    '成本台账': 'cost.export',
    cost: 'cost.export',
    '经营收支': 'operating_ledger.export',
    operating_ledger: 'operating_ledger.export',
    '客户结算': 'billing.export',
    '仓库作业费用明细': 'billing.export',
    billing: 'billing.export',
    '海运账单': 'receivable_payable.export',
    freight: 'receivable_payable.export',
    '客户充值': 'budget_credit.export',
    '客户充值明细': 'budget_credit.export',
    customers: 'budget_credit.export',
    '同步日志': 'sync.export',
    sync: 'sync.export',
    '流程调试': 'flow_debug.export',
    flow_debug: 'flow_debug.export',
};
function isExportPermission(permId) {
    return Object.prototype.hasOwnProperty.call(exports.EXPORT_PERM_ROLES, permId);
}
function canAssignPermission(roleCode, permId) {
    if (permId === 'inventory_query.reclaim_refund')
        return roleCode === 'admin' || roleCode === 'finance';
    const roles = exports.EXPORT_PERM_ROLES[permId];
    if (!roles)
        return true;
    if (roleCode === 'admin')
        return true;
    return roles.includes(roleCode);
}
function exportPermForModule(module) {
    const key = String(module || '').trim();
    return exports.EXPORT_MODULE_PERM[key] ?? null;
}
function permLabel(code) {
    return PERM_LABEL_MAP.get(code) || code;
}
function permModule(code) {
    return code.split('.')[0] || code;
}
/** 剔除废弃码、应用别名，并去掉当前职位不能授予的权限 */
function filterAssignablePerms(roleCode, codes) {
    return normalizePermCodes(codes).filter((code) => canAssignPermission(roleCode, code));
}
function normalizePermCodes(codes) {
    const valid = new Set(exports.ALL_PERM_CODES);
    const out = new Set();
    for (const raw of codes) {
        if (!raw)
            continue;
        if (exports.DEPRECATED_PERM_CODES.includes(raw))
            continue;
        const alias = exports.PERM_ALIASES[raw];
        if (alias === null)
            continue;
        const resolved = alias ?? raw;
        if (valid.has(resolved))
            out.add(resolved);
    }
    return [...out];
}
function defaultPermsForRoleCode(roleCode) {
    const key = exports.ROLE_CODE_TEMPLATE[roleCode];
    if (!key)
        return [];
    return normalizePermCodes(exports.ROLE_PERM_TEMPLATES[key] || []);
}
function templatePermsForRoleName(roleName) {
    const alias = {
        客服: '销售',
        运营主管: '运营主管',
        采购主管: '采购主管',
        采购员: '采购',
        访客: '产品开发',
        仓库管理员: '仓库操作',
        仓库: '仓库操作',
    };
    const key = alias[roleName] || roleName;
    return normalizePermCodes(exports.ROLE_PERM_TEMPLATES[key] || []);
}
const ROLE_BY_CODE = new Map(exports.ROLE_DEFINITIONS.map((r) => [r.roleCode, r]));
function roleDefinition(roleCode) {
    return ROLE_BY_CODE.get(roleCode);
}
/** 未知职位按办公处理，避免误标为仓内岗位 */
function roleSide(roleCode) {
    return ROLE_BY_CODE.get(roleCode)?.side ?? 'office';
}
function catalogRoleName(roleCode, fallback) {
    return ROLE_BY_CODE.get(roleCode)?.roleName || fallback || roleCode;
}
function isKnownRoleCode(roleCode) {
    return ROLE_BY_CODE.has(roleCode);
}
function isWarehouseStaffRole(roleCode) {
    return roleSide(roleCode) === 'warehouse';
}
/** 仓内岗位（拣货/收货等）+ 系统管理员；与办公端共用 ERP 登录，非独立客户端 */
function canUseWarehouseClient(roleCode) {
    const side = roleSide(roleCode);
    return side === 'warehouse' || side === 'system';
}
exports.WAREHOUSE_STAFF_ROLE_CODES = exports.ROLE_DEFINITIONS
    .filter((r) => r.side === 'warehouse')
    .map((r) => r.roleCode);
exports.OFFICE_ROLE_CODES = exports.ROLE_DEFINITIONS
    .filter((r) => r.side === 'office')
    .map((r) => r.roleCode);
function roleCodesBySide(side) {
    return exports.ROLE_DEFINITIONS.filter((r) => r.side === side).map((r) => r.roleCode);
}
//# sourceMappingURL=permissions.catalog.js.map