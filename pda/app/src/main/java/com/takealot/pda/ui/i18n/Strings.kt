package com.takealot.pda.ui.i18n

import com.takealot.pda.PdaApp

fun tr(key: String, vararg args: Any): String {
    val language = PdaApp.instance.language.language.code
    val value = (translations[language]?.get(key) ?: translations["zh"]?.get(key) ?: key)
    return if (args.isEmpty()) value else value.format(*args)
}

private val translations = mapOf(
    "zh" to mapOf(
        "catalog_inbound" to "货盘入库", "catalog_inbound_hint" to "绑定入库单 → 扫 SKU 累计实收 → 确认收货",
        "pallet_receive" to "货盘入库", "pallet_receive_hint" to "绑定入库单 → 扫 SKU 逐件/批量收货 → 确认收货",
        "pallet_putaway" to "货盘上架", "pallet_putaway_hint" to "扫 SKU → 输入数量 → 扫库位分批上架",
        "ecom_receive" to "电商收货", "ecom_receive_hint" to "扫外箱标自动收货，跨单连续扫描",
        "ecom_count" to "电商清点", "ecom_count_hint" to "扫外箱标 → 填实收与尺寸 → 单箱立即待上架",
        "ecom_putaway" to "电商上架", "ecom_putaway_hint" to "扫外箱标 → 扫库位自动整箱上架",
        "settings" to "设置", "language" to "语言", "greeting" to "你好，%s", "light_work" to "轻量仓库作业",
        "work_warehouse" to "作业仓库", "no_warehouse" to "未选择仓库", "resume" to "继续未完成作业",
        "inbound" to "入库", "outbound" to "出库", "arrival" to "电商入库", "arrival_hint" to "扫入库单号后自动确认箱数",
        "receive" to "确认箱数", "receive_hint" to "扫箱唛和 SKU", "qc" to "清点", "qc_hint" to "扫 SKU 或条码累加实收",
        "putaway" to "上架", "putaway_hint" to "扫 SKU 或条码再扫库位", "pick" to "拣货", "pick_hint" to "扫拣货单认领出库单，先扫库位再逐件扫描 SKU",
        "review" to "复核", "review_hint" to "逐件扫 SKU 或条码，录入外箱实测后提交", "ship" to "发运", "ship_hint" to "扫描已打包单并确认扣减库存与费用", "select_warehouse" to "请先选择作业仓", "no_permission" to "无权限",
        "stocktake" to "盘点", "stocktake_hint" to "扫盘点单，按库位清点",
        "scan_stocktake" to "扫盘点单号 / 库位 / SKU",
        "login" to "登录", "logging_in" to "登录中…", "server" to "服务器", "username" to "用户名", "password" to "密码",
        "pda_title" to "仓库 PDA", "pda_subtitle" to "入库到仓 / 收货清点 / 上架 / 出库拣货 / 盘点", "account" to "账号", "warehouse_code" to "仓库编码",
        "save" to "保存", "logout" to "退出账号", "back" to "返回", "server_hint" to "仅仓库职位可登录。运营、销售等办公账号请使用电脑端。",
        "scan_inbound" to "扫入库单号", "scan_carton" to "扫箱唛", "scan_carton_or_sku" to "扫箱唛或 SKU", "scan_sku" to "扫 SKU 或条码", "scan_sku_location" to "扫 SKU / 条码或库位", "scan_outbound" to "扫出库单号",
    ),
    "en" to mapOf(
        "catalog_inbound" to "Pallet inbound", "catalog_inbound_hint" to "Bind order → scan SKU → confirm receipt",
        "pallet_receive" to "Pallet inbound", "pallet_receive_hint" to "Bind order → scan SKU (single/batch) → confirm",
        "pallet_putaway" to "Pallet putaway", "pallet_putaway_hint" to "Scan SKU → enter qty → scan bin",
        "ecom_receive" to "E-com receive", "ecom_receive_hint" to "Scan box label to receive continuously",
        "ecom_count" to "E-com count", "ecom_count_hint" to "Scan box → count qty & dims → ready for putaway",
        "ecom_putaway" to "E-com putaway", "ecom_putaway_hint" to "Scan box → scan bin for full-box putaway",
        "settings" to "Settings", "language" to "Language", "greeting" to "Hello, %s", "light_work" to "Warehouse operations",
        "work_warehouse" to "Working warehouse", "no_warehouse" to "No warehouse selected", "resume" to "Resume unfinished work",
        "inbound" to "Inbound", "outbound" to "Outbound", "arrival" to "Arrival scan", "arrival_hint" to "Scan inbound no., then confirm cartons",
        "receive" to "Confirm cartons", "receive_hint" to "Scan box label and SKU", "qc" to "Count", "qc_hint" to "Scan SKU or barcode to count received qty",
        "putaway" to "Putaway", "putaway_hint" to "Scan SKU or barcode, then location", "pick" to "Pick", "pick_hint" to "Scan pick list to claim order, then scan location & each item",
        "review" to "Review", "review_hint" to "Scan each item and record actual carton measurements", "ship" to "Ship", "ship_hint" to "Scan a packed order and confirm shipment", "select_warehouse" to "Select a working warehouse first", "no_permission" to "No permission",
        "stocktake" to "Stocktake", "stocktake_hint" to "Scan plan, then count by location",
        "scan_stocktake" to "Scan plan / location / SKU",
        "login" to "Sign in", "logging_in" to "Signing in…", "server" to "Server", "username" to "Username", "password" to "Password",
        "pda_title" to "Warehouse PDA", "pda_subtitle" to "Arrival / receiving / putaway / picking", "account" to "Account", "warehouse_code" to "Warehouse code",
        "save" to "Save", "logout" to "Sign out", "back" to "Back", "server_hint" to "Warehouse roles only. Office accounts such as operations or sales should use the desktop app.",
        "scan_inbound" to "Scan inbound order no.", "scan_carton" to "Scan box label", "scan_carton_or_sku" to "Scan box label or SKU", "scan_sku" to "Scan SKU or barcode", "scan_sku_location" to "Scan SKU, barcode or location", "scan_outbound" to "Scan outbound order no.",
    ),
)
