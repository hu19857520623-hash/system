package com.takealot.pda.data

fun List<LocalPickLine>.sortedPickTasks(): List<LocalPickLine> =
    sortedWith(compareBy({ it.locationCode.uppercase() }, { it.sku }, { it.taskKey }))

fun List<LocalPickLine>.currentPickTask(): LocalPickLine? =
    sortedPickTasks().firstOrNull { !it.done && !it.taskKey.endsWith("@SHORT") }

fun pickSkuProgress(lines: List<LocalPickLine>): Pair<Int, Int> {
    val groups = lines.filter { !it.taskKey.endsWith("@SHORT") }.groupBy { it.sku }
    val done = groups.count { (_, rows) -> rows.all { it.done } }
    return done to groups.size
}

fun pickPieceProgress(lines: List<LocalPickLine>): Pair<Int, Int> {
    val rows = lines.filter { !it.taskKey.endsWith("@SHORT") }
    return rows.sumOf { it.scannedQty.coerceAtMost(it.qty) } to rows.sumOf { it.qty }
}

/** Only a scanned physical location authorizes picking; the highlighted row does not. */
fun List<LocalPickLine>.pickTaskAtLocation(location: String?, code: String): LocalPickLine? {
    val verifiedLocation = location?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    requireUniqueScanSku(filter { it.matchesScan(code) }.map { it.sku })
    return firstOrNull {
        !it.done && !it.taskKey.endsWith("@SHORT") &&
            it.locationCode.trim().equals(verifiedLocation, ignoreCase = true) && it.matchesScan(code)
    }
}

internal fun OutboundOrder.reviewLines(): List<LocalPickLine> {
    val relabelConfirmed = !relabelConfirmedAt.isNullOrBlank()
    val unitLabels = if (relabelConfirmed) {
        attachments.orEmpty().filter {
            it.fileType == "skuLabel" && (it.unitIndex ?: 0) > 0 && it.labelRole != "sourceDocument"
        }.groupBy { it.sku.orEmpty().trim().uppercase() }
    } else emptyMap()

    return itemList.map { item ->
        val sku = item.sku.orEmpty()
        val reviewBarcodes = if (relabelConfirmed && item.needsRelabel) {
            val orderLabels = unitLabels[sku.trim().uppercase()].orEmpty().map { it.platformBarcode }
            val scannedLabel = item.newBarcode.takeUnless { item.relabelScannedAt.isNullOrBlank() }
            (listOf(scannedLabel) + orderLabels).mapNotNull { it?.trim()?.takeIf(String::isNotEmpty) }.distinct()
        } else emptyList()
        LocalPickLine(
            id = item.id,
            sku = sku,
            productName = item.productName.orEmpty(),
            qty = if (item.pickedQty > 0) item.pickedQty else item.qty,
            locationCode = item.locationCode.orEmpty(),
            taskKey = "review@${item.id}",
            barcode = item.barcode.orEmpty(),
            platformBarcode = item.platformBarcode.orEmpty(),
            customerCode = customerCode,
            reviewBarcodes = reviewBarcodes,
        )
    }
}
