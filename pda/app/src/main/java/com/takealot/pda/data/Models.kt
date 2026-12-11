package com.takealot.pda.data

data class AuthUser(
    val id: Int = 0,
    val username: String? = "",
    val realName: String? = "",
    val roleCode: String? = "",
    val roleName: String? = "",
    val roleSide: String? = "",
    val workstation: String? = "",
    val permissions: List<String>? = emptyList(),
) {
    val permSet: List<String> get() = permissions.orEmpty()
    val name: String get() = realName.orEmpty().ifBlank { username.orEmpty() }

    fun canUsePda(): Boolean {
        val side = roleSide.orEmpty().lowercase()
        if (side == "office") return false
        if (side == "warehouse" || side == "system") return true
        val code = roleCode.orEmpty()
        return code == "admin" ||
            code == "warehouse" ||
            code == "warehouse_manager" ||
            code == "inbound_clerk" ||
            code == "outbound_clerk" ||
            code == "returns_clerk" ||
            code == "warehouse_reviewer"
    }
}

data class Warehouse(
    val id: Int = 0,
    val warehouseCode: String? = "",
    val warehouseName: String? = "",
    val warehouseType: String? = "",
) {
    val code: String get() = warehouseCode.orEmpty()
    val title: String get() = warehouseName.orEmpty().ifBlank { code }
}

data class PageResult<T>(
    val items: List<T>? = emptyList(),
    val total: Int = 0,
    val page: Int = 1,
    val pageSize: Int = 20,
)

data class InboundOrder(
    val id: Int = 0,
    val omsCustomerCode: String? = "",
    val inboundNo: String? = "",
    val warehouseCode: String? = "",
    val warehouseNo: String? = "",
    val trackingNo: String? = "",
    val status: String? = "",
    val displayStatus: String? = "",
    val receivedCartonCount: Int? = null,
    val items: List<InboundItem>? = emptyList(),
    val cartons: List<InboundCarton>? = emptyList(),
    val receivingVersion: String? = null,
    val measurementVersion: String? = null,
    val cartonConfirmation: InboundCartonConfirmation? = null,
) {
    val cartonBlockMessage: String?
        get() = when {
            cartonConfirmation?.ready == false -> cartonConfirmation.message.orEmpty().ifBlank { "请先确认实收箱数，再继续清点" }
            (receivedCartonCount ?: 0) <= 0 -> "请先确认实收箱数，再继续清点"
            else -> null
        }
    val itemList get() = items.orEmpty()
    val cartonList get() = cartons.orEmpty()
    val no get() = inboundNo.orEmpty()
    val statusKey get() = status.orEmpty()
    val statusText get() = inboundStatusLabel(displayStatus.orEmpty().ifBlank { statusKey })
}

data class InboundCartonConfirmation(val ready: Boolean, val message: String?)

data class InboundItem(
    val id: Int = 0,
    val sku: String? = "",
    val barcode: String? = "",
    val platformBarcode: String? = "",
    val productName: String? = "",
    val expectedQty: Int = 0,
    val actualQty: Int? = null,
    val putawayQty: Int? = null,
    val qcStatus: String? = null,
    val qcRemark: String? = null,
    val diffQty: Int? = null,
    val lengthCm: Double? = null,
    val widthCm: Double? = null,
    val heightCm: Double? = null,
    val weightKg: Double? = null,
    val dimensionsSource: String? = null,
) {
    val skuCode get() = sku.orEmpty()
    val remainingPutaway get() = ((actualQty ?: expectedQty) - (putawayQty ?: 0)).coerceAtLeast(0)
    val bound990 get() = boundTakealotBarcode(platformBarcode, barcode)
    fun matchesScan(code: String, customerCode: String? = null) = scanMatchesProduct(code, skuCode, barcode, platformBarcode, customerCode = customerCode)
    fun hasMeasuredDims(): Boolean {
        val treatAsMeasured = dimensionsSource == "measured" || dimensionsSource == null
        return treatAsMeasured && (lengthCm ?: 0.0) > 0 && (widthCm ?: 0.0) > 0 && (heightCm ?: 0.0) > 0
    }
}

data class InboundCarton(val id: Int = 0, val boxCode: String? = "", val status: String? = "")

data class ArrivalScanResult(
    val alreadyScanned: Boolean = false,
    val message: String? = "",
    val order: InboundOrder? = null,
)

data class ScanActionResult(
    val message: String? = "",
    val sku: String? = "",
    val increment: Int = 0,
    val receivedCartonCount: Int? = null,
    val expectedQty: Int = 0,
    val actualQty: Int = 0,
    val remaining: Int = 0,
    val itemId: Int = 0,
    val order: InboundOrder? = null,
    val item: InboundItem? = null,
    val carton: InboundCarton? = null,
    val duplicate: Boolean = false,
)

data class OutboundOrder(
    val id: Int = 0,
    val outboundNo: String? = "",
    val warehouseCode: String? = "",
    val status: String? = "",
    val pickerId: Int? = null,
    val pickerName: String? = "",
    val pickerWorkstation: String? = "",
    val customerCode: String? = "",
    val customerName: String? = "",
    val skuSummary: String? = "",
    val totalQty: Int = 0,
    val omsPreDeduct: Any? = null,
    val isProblem: Boolean = false,
    val problemType: String? = null,
    val problemRemark: String? = null,
    val items: List<OutboundItem>? = emptyList(),
    val reviewedAt: String? = null,
    val relabelConfirmedAt: String? = null,
    val attachments: List<OutboundLabelAttachment>? = null,
) {
    val itemList get() = items.orEmpty()
    val no get() = outboundNo.orEmpty()
    val statusKey get() = status.orEmpty()
}

data class OutboundItem(
    val id: Int = 0,
    val sku: String? = "",
    val barcode: String? = "",
    val platformBarcode: String? = "",
    val productName: String? = "",
    val qty: Int = 0,
    val pickedQty: Int = 0,
    val locationCode: String? = "",
    val needsRelabel: Boolean = true,
    val newBarcode: String? = null,
    val relabelScannedAt: String? = null,
)

data class OutboundLabelAttachment(
    val fileType: String? = null,
    val sku: String? = null,
    val platformBarcode: String? = null,
    val unitIndex: Int? = null,
    val labelRole: String? = null,
)

data class PickSuggestionLine(
    val id: Int = 0,
    val sku: String? = "",
    val barcode: String? = "",
    val platformBarcode: String? = "",
    val productName: String? = "",
    val qty: Int = 0,
    val pickedQty: Int = 0,
    val locationCode: String? = "",
    val suggestions: List<PickLocationSuggestion>? = emptyList(),
    val uncovered: Int = 0,
)

data class PickLocationSuggestion(
    val locationCode: String? = "",
    val pickQty: Int = 0,
    val available: Int = 0,
)

data class PickSuggestions(
    val outboundNo: String? = "",
    val warehouseCode: String? = "",
    val items: List<PickSuggestionLine>? = emptyList(),
) {
    val itemList get() = items.orEmpty()
}

data class LocalPickLine(
    val id: Int,
    val sku: String,
    val productName: String,
    val qty: Int,
    var locationCode: String,
    var scannedQty: Int = 0,
    val taskKey: String = "$id@$locationCode",
    val barcode: String = "",
    val platformBarcode: String = "",
    val customerCode: String? = null,
    val reviewBarcodes: List<String> = emptyList(),
) {
    val done get() = scannedQty >= qty
    val bound990 get() = boundTakealotBarcode(*reviewBarcodes.toTypedArray(), platformBarcode, barcode)
    fun matchesScan(code: String) =
        scanMatchesProduct(code, sku, barcode, platformBarcode, customerCode = customerCode) ||
            reviewBarcodes.any { it.equals(code.trim(), ignoreCase = true) }
}

fun boundTakealotBarcode(vararg aliases: String?): String {
    val codes = aliases.asSequence()
        .flatMap { it.orEmpty().split(',', '|', ';') }
        .map { it.trim() }
        .filter { it.isNotEmpty() }
    return codes.firstOrNull { it.startsWith("990") }.orEmpty()
}

class ErpException(message: String, val code: Int = -1, val retriable: Boolean = false) : RuntimeException(message)

data class StocktakePlan(
    val id: Int = 0,
    val stocktakeNo: String? = "",
    val warehouseCode: String? = "",
    val mode: String? = "",
    val status: String? = "",
    val blindCount: Boolean = true,
    val lineCount: Int = 0,
    val remark: String? = "",
    val scopeLabel: String? = "",
    val lines: List<StocktakeLine>? = emptyList(),
) {
    val no get() = stocktakeNo.orEmpty()
    val statusKey get() = status.orEmpty()
    val lineList get() = lines.orEmpty()
    val pendingCount get() = lineList.count { it.isOpen }
}

data class StocktakeLine(
    val id: Int = 0,
    val sku: String? = "",
    val locationCode: String? = "",
    val bookQty: Int? = null,
    val firstQty: Int? = null,
    val secondQty: Int? = null,
    val status: String? = "",
    val firstCountedBy: Int? = null,
    val secondCountedBy: Int? = null,
) {
    val skuCode get() = sku.orEmpty()
    val loc get() = locationCode.orEmpty()
    val statusKey get() = status.orEmpty()
    val isOpen get() = statusKey == "pending" || statusKey == "recount"
    val countedQty get() = secondQty ?: firstQty
    fun matchesScan(code: String) = scanMatchesProduct(code, skuCode)
}

fun inboundStatusLabel(status: String) = when (status) {
    "oms_draft" -> "OMS草稿"
    "pending_receipt", "pending_push", "push_failed", "pushed" -> "在途"
    "arrived" -> "已到仓"
    "receiving" -> "收货中"
    "pending_putaway" -> "待上架"
    "completed", "confirmed" -> "已入库"
    "exception" -> "异常"
    "cancelled" -> "已取消"
    else -> displayUnmappedStatus(status)
}

fun stocktakeStatusLabel(status: String) = when (status) {
    "counting" -> "盘点中"
    "pending_approval" -> "待审批"
    "completed" -> "已完成"
    "pending" -> "待盘"
    "recount" -> "待复盘"
    "matched" -> "已盘"
    "variance" -> "有差异"
    "cancelled" -> "已取消"
    else -> displayUnmappedStatus(status)
}

fun outboundStatusLabel(status: String) = when (status) {
    "draft" -> "草稿"
    "pending_pick" -> "待拣货"
    "picking" -> "拣货中"
    "picked" -> "已拣货"
    "reviewing" -> "复核中"
    "pending_relabel" -> "待换标"
    "packed" -> "待发运"
    "shipped" -> "已发运"
    "delivered" -> "已送达"
    "partial_delivered" -> "部分签收"
    "delivery_failed" -> "派送失败"
    "exception" -> "异常"
    "cancelled" -> "已取消"
    "completed" -> "已完成"
    else -> displayUnmappedStatus(status)
}

private fun displayUnmappedStatus(status: String): String = when {
    status.isBlank() -> "—"
    status.any { it in '\u4e00'..'\u9fff' } -> status
    else -> "未知状态"
}
