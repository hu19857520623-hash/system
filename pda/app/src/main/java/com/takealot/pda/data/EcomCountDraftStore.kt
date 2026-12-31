package com.takealot.pda.data

import android.content.Context
import android.content.SharedPreferences
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.util.UUID

data class LocalCountDraft(
    val boxCode: String,
    val inboundNo: String = "",
    val sku: String = "",
    val warehouseCode: String = "",
    val countedQty: Int? = null,
    val lengthCm: String = "",
    val widthCm: String = "",
    val heightCm: String = "",
    val remeasure: Boolean = false,
    val currentStep: String = "qty",
    val operatorId: Int = 0,
    val deviceId: String = "",
    val baseCartonVersion: Int = 1,
    val baseDraftVersion: Int = 0,
    val savedAtMs: Long = System.currentTimeMillis(),
    val syncState: String = "pending", // pending | synced | conflict
    val conflictMessage: String = "",
)

data class BoundPalletTask(
    val inboundId: Int,
    val inboundNo: String,
    val warehouseCode: String,
    val operatorId: Int,
    val boundAtMs: Long = System.currentTimeMillis(),
)

data class PendingEcomPutaway(
    val clientRequestId: String,
    val boxCode: String,
    val locationCode: String,
    val warehouseCode: String,
    val sku: String,
    val expectedVersion: Int,
    val createdAtMs: Long = System.currentTimeMillis(),
)

/**
 * 电商清点本地断点续作存储、离线待同步队列、货盘绑定任务缓存及上架断电恢复记录。
 * 加密保存在 EncryptedSharedPreferences，应用重启或断电不丢失。
 */
class EcomCountDraftStore internal constructor(private val prefs: SharedPreferences) {
    constructor(context: Context) : this(
        SecurePrefs.open(
            context = context,
            encryptedName = "pda_ecom_inbound_store_secure",
            legacyPlaintextName = "pda_ecom_inbound_store",
        )
    )

    private val gson = Gson()
    private val draftListType = object : TypeToken<List<LocalCountDraft>>() {}.type
    private val putawayListType = object : TypeToken<List<PendingEcomPutaway>>() {}.type

    val deviceId: String
        get() {
            val existing = prefs.getString(KEY_DEVICE_ID, null)
            if (!existing.isNullOrBlank()) return existing
            val created = "pda-${UUID.randomUUID().toString().take(12)}"
            prefs.edit().putString(KEY_DEVICE_ID, created).apply()
            return created
        }

    private val _drafts = MutableStateFlow(loadDrafts())
    val drafts: StateFlow<List<LocalCountDraft>> = _drafts

    private val _pendingPutaways = MutableStateFlow(loadPendingPutaways())
    val pendingPutaways: StateFlow<List<PendingEcomPutaway>> = _pendingPutaways

    @Synchronized
    fun getDraft(boxCode: String): LocalCountDraft? {
        val code = boxCode.trim().uppercase()
        return _drafts.value.find { it.boxCode.equals(code, ignoreCase = true) }
    }

    @Synchronized
    fun saveDraft(draft: LocalCountDraft) {
        val normalized = draft.copy(
            boxCode = draft.boxCode.trim().uppercase(),
            savedAtMs = System.currentTimeMillis(),
        )
        val next = _drafts.value.filterNot { it.boxCode.equals(normalized.boxCode, ignoreCase = true) } + normalized
        _drafts.value = next
        prefs.edit().putString(KEY_DRAFTS, gson.toJson(next)).apply()
    }

    @Synchronized
    fun markDraftSynced(boxCode: String, serverDraftVersion: Int, serverCartonVersion: Int) {
        val code = boxCode.trim().uppercase()
        val next = _drafts.value.map {
            if (it.boxCode.equals(code, ignoreCase = true)) {
                it.copy(
                    baseDraftVersion = serverDraftVersion,
                    baseCartonVersion = serverCartonVersion,
                    syncState = "synced",
                    conflictMessage = "",
                )
            } else it
        }
        _drafts.value = next
        prefs.edit().putString(KEY_DRAFTS, gson.toJson(next)).apply()
    }

    @Synchronized
    fun markDraftConflict(boxCode: String, message: String) {
        val code = boxCode.trim().uppercase()
        val next = _drafts.value.map {
            if (it.boxCode.equals(code, ignoreCase = true)) {
                it.copy(syncState = "conflict", conflictMessage = message)
            } else it
        }
        _drafts.value = next
        prefs.edit().putString(KEY_DRAFTS, gson.toJson(next)).apply()
    }

    @Synchronized
    fun removeDraft(boxCode: String) {
        val code = boxCode.trim().uppercase()
        val next = _drafts.value.filterNot { it.boxCode.equals(code, ignoreCase = true) }
        _drafts.value = next
        prefs.edit().putString(KEY_DRAFTS, gson.toJson(next)).apply()
    }

    fun pendingDraftsFor(warehouseCode: String, operatorId: Int): List<LocalCountDraft> =
        _drafts.value.filter {
            it.syncState == "pending" &&
                (warehouseCode.isBlank() || it.warehouseCode.equals(warehouseCode, ignoreCase = true)) &&
                (operatorId <= 0 || it.operatorId == operatorId)
        }

    @Synchronized
    fun saveBoundPallet(task: BoundPalletTask) {
        prefs.edit().putString(KEY_BOUND_PALLET, gson.toJson(task)).apply()
    }

    @Synchronized
    fun getBoundPallet(warehouseCode: String, operatorId: Int): BoundPalletTask? {
        val raw = prefs.getString(KEY_BOUND_PALLET, null) ?: return null
        val parsed = runCatching { gson.fromJson(raw, BoundPalletTask::class.java) }.getOrNull() ?: return null
        if (warehouseCode.isNotBlank() && !parsed.warehouseCode.equals(warehouseCode, ignoreCase = true)) return null
        if (operatorId > 0 && parsed.operatorId > 0 && parsed.operatorId != operatorId) return null
        return parsed
    }

    @Synchronized
    fun clearBoundPallet() {
        prefs.edit().remove(KEY_BOUND_PALLET).apply()
    }

    @Synchronized
    fun savePendingPutaway(item: PendingEcomPutaway) {
        val next = _pendingPutaways.value.filterNot { it.boxCode.equals(item.boxCode, ignoreCase = true) } + item
        _pendingPutaways.value = next
        prefs.edit().putString(KEY_PENDING_PUTAWAYS, gson.toJson(next)).apply()
    }

    @Synchronized
    fun findPendingPutaway(boxCode: String): PendingEcomPutaway? =
        _pendingPutaways.value.find { it.boxCode.equals(boxCode.trim(), ignoreCase = true) }

    @Synchronized
    fun clearPendingPutaway(boxCode: String) {
        val next = _pendingPutaways.value.filterNot { it.boxCode.equals(boxCode.trim(), ignoreCase = true) }
        _pendingPutaways.value = next
        prefs.edit().putString(KEY_PENDING_PUTAWAYS, gson.toJson(next)).apply()
    }

    /** 联网后自动同步离线清点草稿，遇到服务端已提交/版本冲突时标记冲突而不覆盖新数据。 */
    suspend fun syncPendingDrafts(api: ErpClient, warehouseCode: String, operatorId: Int): Pair<Int, Int> {
        val pending = pendingDraftsFor(warehouseCode, operatorId)
        var syncedCount = 0
        var conflictCount = 0
        for (draft in pending) {
            try {
                val res = api.ecomSaveCountDraft(
                    boxCode = draft.boxCode,
                    warehouseCode = draft.warehouseCode.ifBlank { warehouseCode },
                    countedQty = draft.countedQty,
                    lengthCm = draft.lengthCm.toDoubleOrNull()?.takeIf { it > 0 },
                    widthCm = draft.widthCm.toDoubleOrNull()?.takeIf { it > 0 },
                    heightCm = draft.heightCm.toDoubleOrNull()?.takeIf { it > 0 },
                    remeasure = draft.remeasure,
                    currentStep = draft.currentStep,
                    deviceId = draft.deviceId.ifBlank { deviceId },
                    expectedCartonVersion = draft.baseCartonVersion,
                    expectedDraftVersion = draft.baseDraftVersion,
                )
                markDraftSynced(draft.boxCode, res.draftVersion, res.cartonVersion)
                syncedCount++
            } catch (e: ErpException) {
                if (e.code == 409) {
                    markDraftConflict(draft.boxCode, e.message ?: "服务端已有更新进度，请核对")
                    conflictCount++
                }
            } catch (_: Exception) {
                // 网络仍不可用，保留 pending 状态等待下次联网自动同步
            }
        }
        return syncedCount to conflictCount
    }

    private fun loadDrafts(): List<LocalCountDraft> =
        runCatching {
            val raw = prefs.getString(KEY_DRAFTS, null) ?: return emptyList()
            gson.fromJson<List<LocalCountDraft>>(raw, draftListType) ?: emptyList()
        }.getOrDefault(emptyList())

    private fun loadPendingPutaways(): List<PendingEcomPutaway> =
        runCatching {
            val raw = prefs.getString(KEY_PENDING_PUTAWAYS, null) ?: return emptyList()
            gson.fromJson<List<PendingEcomPutaway>>(raw, putawayListType) ?: emptyList()
        }.getOrDefault(emptyList())

    companion object {
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_DRAFTS = "ecom_count_drafts"
        private const val KEY_BOUND_PALLET = "bound_pallet_task"
        private const val KEY_PENDING_PUTAWAYS = "pending_ecom_putaways"
    }
}
