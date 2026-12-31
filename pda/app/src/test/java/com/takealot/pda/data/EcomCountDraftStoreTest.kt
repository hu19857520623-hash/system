package com.takealot.pda.data

import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class EcomCountDraftStoreTest {
    private class MemoryPrefs : SharedPreferences {
        private val map = linkedMapOf<String, Any?>()
        override fun getAll(): MutableMap<String, *> = map.toMutableMap()
        override fun getString(key: String?, defValue: String?): String? = map[key] as? String ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = map[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = map[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = map[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = map[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = map.containsKey(key)
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            override fun putString(key: String?, value: String?) = apply { if (key != null) map[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = this
            override fun putInt(key: String?, value: Int) = apply { if (key != null) map[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) map[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) map[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) map[key] = value }
            override fun remove(key: String?) = apply { map.remove(key) }
            override fun clear() = apply { map.clear() }
            override fun commit(): Boolean = true
            override fun apply() {}
        }
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    }

    @Test
    fun savesRestoresMarksSyncedAndRemovesDraftAcrossRestart() {
        val prefs = MemoryPrefs()
        val store1 = EcomCountDraftStore(prefs)
        store1.saveDraft(
            LocalCountDraft(
                boxCode = "rvtkl0001-261231-0001-1",
                inboundNo = "RVTKL0001-261231-0001",
                sku = "ABC-001",
                warehouseCode = "WMS-JHB-01",
                countedQty = 68,
                lengthCm = "20",
                widthCm = "15",
                heightCm = "",
                currentStep = "height",
                operatorId = 7,
            )
        )

        // Simulate app restart with same backing storage
        val store2 = EcomCountDraftStore(prefs)
        val restored = store2.getDraft("RVTKL0001-261231-0001-1")
        assertNotNull(restored)
        assertEquals(68, restored!!.countedQty)
        assertEquals("20", restored.lengthCm)
        assertEquals("15", restored.widthCm)
        assertEquals("", restored.heightCm)
        assertEquals("height", restored.currentStep)
        assertEquals("pending", restored.syncState)

        store2.markDraftSynced("RVTKL0001-261231-0001-1", serverDraftVersion = 2, serverCartonVersion = 3)
        val synced = store2.getDraft("RVTKL0001-261231-0001-1")!!
        assertEquals("synced", synced.syncState)
        assertEquals(2, synced.baseDraftVersion)

        store2.removeDraft("RVTKL0001-261231-0001-1")
        assertNull(store2.getDraft("RVTKL0001-261231-0001-1"))
    }

    @Test
    fun scopesBoundPalletTaskByWarehouseAndOperator() {
        val prefs = MemoryPrefs()
        val store = EcomCountDraftStore(prefs)
        store.saveBoundPallet(BoundPalletTask(101, "RVTKL-261231-0001", "WMS-JHB-01", 7))
        assertEquals(101, store.getBoundPallet("WMS-JHB-01", 7)?.inboundId)
        assertNull(store.getBoundPallet("WMS-CPT-01", 7))
        assertNull(store.getBoundPallet("WMS-JHB-01", 8))
    }

    @Test
    fun persistsPendingPutawayForPowerLossRecovery() {
        val prefs = MemoryPrefs()
        val store = EcomCountDraftStore(prefs)
        store.savePendingPutaway(PendingEcomPutaway("req-1", "BX001", "A01-01", "WMS-JHB-01", "SKU-A", 2))
        val restored = EcomCountDraftStore(prefs).findPendingPutaway("bx001")
        assertNotNull(restored)
        assertEquals("req-1", restored!!.clientRequestId)
        assertEquals("A01-01", restored.locationCode)
        store.clearPendingPutaway("BX001")
        assertNull(store.findPendingPutaway("BX001"))
    }
}
