package com.takealot.pda.data

data class EcomDimensionInfo(
    val state: String = "missing", // complete | partial | missing
    val hasHistory: Boolean = false,
    val lockedByDefault: Boolean = false,
    val lengthCm: Double? = null,
    val widthCm: Double? = null,
    val heightCm: Double? = null,
    val measuredAt: String? = null,
)

data class EcomCountDraftData(
    val countedQty: Int? = null,
    val lengthCm: Double? = null,
    val widthCm: Double? = null,
    val heightCm: Double? = null,
    val remeasure: Boolean = false,
    val currentStep: String = "qty",
    val operatorId: Int = 0,
    val operatorName: String? = null,
    val deviceId: String? = null,
    val draftVersion: Int = 0,
    val updatedAt: String? = null,
)

data class EcomReceiveBoxResult(
    val cartonId: Int = 0,
    val boxCode: String = "",
    val inboundId: Int = 0,
    val inboundNo: String = "",
    val customerCode: String? = null,
    val warehouseCode: String = "",
    val sku: String = "",
    val forecastQty: Int = 0,
    val workStatus: String = "",
    val version: Int = 1,
    val duplicate: Boolean = false,
    val message: String = "",
)

data class EcomScanCountResult(
    val lockConflict: Boolean = false,
    val lockedByName: String? = null,
    val lockedDeviceId: String? = null,
    val lockedAt: String? = null,
    val cartonId: Int = 0,
    val boxCode: String = "",
    val inboundId: Int = 0,
    val inboundNo: String = "",
    val customerCode: String? = null,
    val warehouseCode: String = "",
    val sku: String = "",
    val forecastQty: Int = 0,
    val workStatus: String = "",
    val version: Int = 1,
    val dimensionInfo: EcomDimensionInfo = EcomDimensionInfo(),
    val resumed: Boolean = false,
    val nextStep: String = "qty",
    val draft: EcomCountDraftData? = null,
    val message: String = "",
)

data class EcomSaveDraftResult(
    val ok: Boolean = true,
    val boxCode: String = "",
    val draftVersion: Int = 1,
    val cartonVersion: Int = 1,
    val savedAt: String? = null,
    val draft: EcomCountDraftData? = null,
)

data class EcomConfirmCountResult(
    val cartonId: Int = 0,
    val boxCode: String = "",
    val inboundId: Int = 0,
    val inboundNo: String = "",
    val sku: String = "",
    val forecastQty: Int = 0,
    val actualQty: Int = 0,
    val diffQty: Int = 0,
    val emptyBox: Boolean = false,
    val discrepancyRecorded: Boolean = false,
    val workStatus: String = "",
    val version: Int = 1,
    val duplicate: Boolean = false,
    val message: String = "",
)

data class EcomScanPutawayResult(
    val cartonId: Int = 0,
    val boxCode: String = "",
    val inboundId: Int = 0,
    val inboundNo: String = "",
    val customerCode: String? = null,
    val warehouseCode: String = "",
    val sku: String = "",
    val actualQty: Int = 0,
    val workStatus: String = "",
    val version: Int = 1,
    val message: String = "",
)

data class EcomPutawayBoxResult(
    val cartonId: Int = 0,
    val inventoryBoxId: Int = 0,
    val boxCode: String = "",
    val inboundId: Int = 0,
    val inboundNo: String = "",
    val customerCode: String? = null,
    val warehouseCode: String = "",
    val sku: String = "",
    val putawayQty: Int = 0,
    val remainingQty: Int = 0,
    val locationCode: String = "",
    val workStatus: String = "",
    val inventoryStatus: String = "",
    val duplicate: Boolean = false,
    val message: String = "",
)

data class EcomBoxStatusResult(
    val cartonId: Int = 0,
    val boxCode: String = "",
    val inboundId: Int = 0,
    val inboundNo: String = "",
    val customerCode: String? = null,
    val warehouseCode: String = "",
    val sku: String = "",
    val forecastQty: Int = 0,
    val actualQty: Int? = null,
    val putawayQty: Int = 0,
    val remainingQty: Int = 0,
    val workStatus: String = "",
    val workStatusLabel: String = "",
    val locationCode: String? = null,
    val version: Int = 1,
    val dimensionInfo: EcomDimensionInfo? = null,
    val draft: EcomCountDraftData? = null,
)

data class EcomReportExceptionResult(
    val exceptionId: Int = 0,
    val boxCode: String = "",
    val inboundNo: String = "",
    val sku: String? = null,
    val exceptionType: String = "",
    val exceptionTypeLabel: String = "",
    val blocking: Boolean = true,
    val workStatus: String = "",
    val message: String = "",
)

data class EcomVoidedBoxInfo(
    val boxCode: String = "",
    val inboundNo: String = "",
    val customerCode: String? = null,
    val warehouseCode: String = "",
    val sku: String = "",
    val forecastQty: Int = 0,
)

fun Throwable.asVoidedBoxInfo(): EcomVoidedBoxInfo? {
    val err = this as? ErpException ?: return null
    val obj = err.errorData ?: return null
    val isVoided = err.errorCode == "ORDER_VOIDED" ||
        (obj.get("voided")?.takeIf { it.isJsonPrimitive }?.asBoolean == true)
    if (!isVoided) return null
    fun str(key: String) = obj.get(key)?.takeIf { it.isJsonPrimitive }?.asString.orEmpty()
    return EcomVoidedBoxInfo(
        boxCode = str("boxCode"),
        inboundNo = str("inboundNo"),
        customerCode = str("customerCode").ifBlank { null },
        warehouseCode = str("warehouseCode"),
        sku = str("sku"),
        forecastQty = obj.get("forecastQty")?.takeIf { it.isJsonPrimitive }?.asInt ?: 0,
    )
}
