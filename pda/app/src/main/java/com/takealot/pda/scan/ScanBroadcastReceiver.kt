package com.takealot.pda.scan

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build

class ScanBroadcastReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
        val extras = intent?.extras ?: return
        for (key in BARCODE_EXTRA_KEYS) {
            val v = extras.getString(key)
            if (!v.isNullOrBlank()) {
                ScanBus.emit(v, intent.action.orEmpty(), key)
                return
            }
        }
    }

    companion object {
        private val BARCODE_EXTRA_KEYS = arrayOf(
            "barcode_string", "barcode", "scannerdata", "data", "value",
            "SCAN_BARCODE1", "scan_data", "decode_data", "SCAN_BARCODE",
            "com.symbol.datawedge.data_string",
        )
        private val SCAN_ACTIONS = arrayOf(
            "android.intent.action.SCANRESULT",
            "com.android.server.scannerservice.broadcast",
            "android.intent.ACTION_DECODE_DATA",
            "nlscan.action.SCANNER_RESULT",
            "com.honeywell.decode.intent.action.EDIT_DATA",
            "com.symbol.datawedge.api.RESULT_ACTION",
            "scanner.action.BARCODE",
            "com.urovo.sdk.scanner.action.BARCODE",
        )

        fun intentFilter(): IntentFilter {
            val filter = IntentFilter()
            for (action in SCAN_ACTIONS) filter.addAction(action)
            return filter
        }

        fun register(context: Context, receiver: ScanBroadcastReceiver) {
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(receiver, intentFilter(), Context.RECEIVER_EXPORTED)
            } else {
                @Suppress("DEPRECATION")
                context.registerReceiver(receiver, intentFilter())
            }
        }
    }
}
