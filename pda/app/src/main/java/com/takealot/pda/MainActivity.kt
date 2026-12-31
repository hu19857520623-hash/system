package com.takealot.pda

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.takealot.pda.scan.ScanBroadcastReceiver
import com.takealot.pda.scan.ScanBus
import com.takealot.pda.ui.home.HomeScreen
import com.takealot.pda.ui.inbound.EcomCountScreen
import com.takealot.pda.ui.inbound.EcomPutawayScreen
import com.takealot.pda.ui.inbound.EcomReceiveScreen
import com.takealot.pda.ui.inbound.InboundScreen
import com.takealot.pda.ui.inbound.PalletPutawayScreen
import com.takealot.pda.ui.inbound.PalletReceiveScreen
import com.takealot.pda.ui.login.LoginScreen
import com.takealot.pda.ui.outbound.OutboundScreen
import com.takealot.pda.ui.settings.SettingsScreen
import com.takealot.pda.ui.stocktake.StocktakeScreen
import com.takealot.pda.ui.sync.SyncScreen
import com.takealot.pda.ui.theme.PdaBg
import com.takealot.pda.ui.theme.PdaTheme

class MainActivity : ComponentActivity() {
    private val scanReceiver = ScanBroadcastReceiver()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { PdaTheme { PdaRoot() } }
    }

    override fun onResume() {
        super.onResume()
        ScanBroadcastReceiver.register(this, scanReceiver)
        ScanBus.setReceiverActive(true)
    }

    override fun onPause() {
        ScanBus.setReceiverActive(false)
        runCatching { unregisterReceiver(scanReceiver) }
        super.onPause()
    }
}

@Composable
private fun PdaRoot() {
    val session = PdaApp.instance.session
    val authTick by session.authTick.collectAsState()
    var loggedIn by remember { mutableStateOf(session.isLoggedIn) }
    LaunchedEffect(authTick) { loggedIn = session.isLoggedIn }
    Box(Modifier.fillMaxSize().background(PdaBg).systemBarsPadding()) {
        if (!loggedIn) LoginScreen(onLoggedIn = { loggedIn = true })
        else PdaNav(onLogout = { loggedIn = false })
    }
}

@Composable
private fun PdaNav(onLogout: () -> Unit) {
    val nav = rememberNavController()
    NavHost(navController = nav, startDestination = "home") {
        composable("home") {
            HomeScreen(
                onInbound = { nav.navigate("inbound/$it") },
                onOutbound = { nav.navigate("outbound/$it") },
                onStocktake = { nav.navigate("stocktake") },
                onSettings = { nav.navigate("settings") },
                onSync = { nav.navigate("sync") },
            )
        }
        composable("inbound/{mode}", arguments = listOf(navArgument("mode") { type = NavType.StringType })) {
            when (val mode = it.arguments?.getString("mode") ?: "ecom_receive") {
                "pallet_receive" -> PalletReceiveScreen(onBack = { nav.popBackStack() })
                "pallet_putaway" -> PalletPutawayScreen(onBack = { nav.popBackStack() })
                "ecom_receive" -> EcomReceiveScreen(onBack = { nav.popBackStack() })
                "ecom_count" -> EcomCountScreen(onBack = { nav.popBackStack() })
                "ecom_putaway" -> EcomPutawayScreen(onBack = { nav.popBackStack() })
                else -> InboundScreen(modeKey = mode, onBack = { nav.popBackStack() })
            }
        }
        composable("outbound/{mode}", arguments = listOf(navArgument("mode") { type = NavType.StringType })) {
            OutboundScreen(modeKey = it.arguments?.getString("mode") ?: "pick", onBack = { nav.popBackStack() })
        }
        composable("stocktake") {
            StocktakeScreen(onBack = { nav.popBackStack() })
        }
        composable("settings") {
            SettingsScreen(onBack = { nav.popBackStack() }, onLogout = { nav.popBackStack(); onLogout() })
        }
        composable("sync") {
            SyncScreen(onBack = { nav.popBackStack() })
        }
    }
}
