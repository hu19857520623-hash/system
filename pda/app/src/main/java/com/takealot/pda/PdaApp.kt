package com.takealot.pda

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import com.takealot.pda.data.EcomCountDraftStore
import com.takealot.pda.data.ErpClient
import com.takealot.pda.data.LanguageStore
import com.takealot.pda.data.PdaWorkJournal
import com.takealot.pda.data.SessionStore

class PdaApp : Application() {
    lateinit var session: SessionStore
        private set
    lateinit var api: ErpClient
        private set
    lateinit var workJournal: PdaWorkJournal
        private set
    lateinit var language: LanguageStore
        private set
    lateinit var ecomStore: EcomCountDraftStore
        private set

    override fun onCreate() {
        super.onCreate()
        instance = this
        session = SessionStore(this)
        workJournal = PdaWorkJournal(this, session)
        api = ErpClient(session, workJournal, isNetworkOnline = ::checkNetworkOnline)
        language = LanguageStore(this)
        ecomStore = EcomCountDraftStore(this)
    }

    private fun checkNetworkOnline(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    companion object {
        lateinit var instance: PdaApp
            private set
    }
}
