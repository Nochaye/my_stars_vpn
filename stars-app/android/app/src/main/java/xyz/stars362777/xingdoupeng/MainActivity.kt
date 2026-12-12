package xyz.stars362777.xingdoupeng

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.VpnService
import android.os.Bundle
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicReference

class MainActivity : AppCompatActivity() {

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pendingVpnStart = AtomicReference<CompletableDeferred<Boolean>?>(null)
    private val pendingConnectDeferred = AtomicReference<CompletableDeferred<String>?>(null)

    private val vpnPermLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
            pendingVpnStart.getAndSet(null)?.complete(res.resultCode == RESULT_OK)
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.allowFileAccessFromFileURLs = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.cacheMode = WebSettings.LOAD_NO_CACHE
            overScrollMode = WebView.OVER_SCROLL_NEVER
            setBackgroundColor(Color.parseColor("#212121"))
            addJavascriptInterface(AndroidBridge(), "StarsAndroid")
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(cm: ConsoleMessage): Boolean {
                    Log.d("StarsWeb", "[${cm.messageLevel()}] ${cm.message()} (${cm.sourceId()}:${cm.lineNumber()})")
                    return true
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    return false
                }
            }
        }

        // 外层容器负责吸收 Android 15 全面屏状态栏与底部手势条安全区，彻底避免顶栏和电量/时间重叠
        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#212121"))
            addView(
                webView,
                FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT
                )
            )
        }
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        setContentView(rootContainer)
        applySystemBars(dark = StarsSync.loadPrefsJson(this, StarsVpnService.isRunning).optBoolean("dark_mode", true))

        StarsVpnService.onStateChanged = { running, err ->
            if (running) {
                pendingConnectDeferred.getAndSet(null)?.complete("mihomo")
            } else if (err != null) {
                pendingConnectDeferred.getAndSet(null)?.completeExceptionally(IllegalStateException(err))
            }
            emitToJs("stars://state", running.toString())
        }
        StarsVpnService.onTrafficSample = { up, down ->
            val obj = JSONObject().put("up", up).put("down", down)
            emitToJs("stars://traffic", obj.toString())
        }

        // 加载与 Windows 100% 相同的共享卡通界面
        webView.loadUrl("file:///android_asset/ui/index.html")
        startBackgroundGuard()
    }

    private fun applySystemBars(dark: Boolean) {
        runOnUiThread {
            val bg = Color.parseColor(if (dark) "#212121" else "#e8e8e8")
            rootContainer.setBackgroundColor(bg)
            webView.setBackgroundColor(bg)
            window.statusBarColor = bg
            window.navigationBarColor = bg
            val ctrl = WindowInsetsControllerCompat(window, window.decorView)
            ctrl.isAppearanceLightStatusBars = !dark
            ctrl.isAppearanceLightNavigationBars = !dark
        }
    }

    private fun resolveJs(id: Int, ok: Boolean, jsonValue: String) {
        val escaped = JSONObject.quote(jsonValue)
        runOnUiThread {
            webView.evaluateJavascript("window.__starsResolve && window.__starsResolve($id, $ok, $escaped);", null)
        }
    }

    private fun emitToJs(event: String, jsonValue: String) {
        val ev = JSONObject.quote(event)
        val payload = JSONObject.quote(jsonValue)
        runOnUiThread {
            webView.evaluateJavascript("window.__starsEmit && window.__starsEmit($ev, $payload);", null)
        }
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun invoke(id: Int, cmd: String, argsJson: String) {
            scope.launch {
                try {
                    val args = JSONObject(argsJson)
                    val resultJson: String = when (cmd) {
                        "get_bootstrap" -> StarsSync.loadPrefsJson(this@MainActivity, StarsVpnService.isRunning).toString()

                        "activate" -> {
                            val code = args.optString("inviteCode", "")
                            val secret = if (args.isNull("manualSecret")) null else args.optString("manualSecret", "")
                            val out = StarsSync.activate(this@MainActivity, code, secret)
                            JSONObject()
                                .put("version", out.version)
                                .put("proxy_count", out.proxyCount)
                                .put("label", out.label)
                                .toString()
                        }

                        "sync_config" -> {
                            try {
                                val out = StarsSync.syncConfig(this@MainActivity) { cfgPath ->
                                    if (StarsVpnService.isRunning) {
                                        MihomoApi.reloadConfig(cfgPath)
                                    }
                                }
                                JSONObject()
                                    .put("version", out.version)
                                    .put("proxy_count", out.proxyCount)
                                    .put("label", out.label)
                                    .toString()
                            } catch (e: SecurityException) {
                                val msg = e.message?.removePrefix("REVOKED:") ?: "邀请码已失效"
                                handleRevoked(msg)
                                throw IllegalStateException(msg)
                            }
                        }

                        "connect" -> {
                            if (!StarsSync.configFile(this@MainActivity).isFile) {
                                throw IllegalStateException("尚未同步配置文件")
                            }
                            val prep: Intent? = VpnService.prepare(this@MainActivity)
                            if (prep != null) {
                                val waitPerm = CompletableDeferred<Boolean>()
                                pendingVpnStart.set(waitPerm)
                                runOnUiThread { vpnPermLauncher.launch(prep) }
                                if (!waitPerm.await()) throw IllegalStateException("你取消了系统 VPN 授权")
                            }
                            val waitConn = CompletableDeferred<String>()
                            pendingConnectDeferred.getAndSet(waitConn)?.cancel()
                            Log.i("StarsApp", "Requesting StarsVpnService.start()")
                            StarsVpnService.start(this@MainActivity)
                            val ver = try {
                                // [P1-5 修复] UI 超时不短于服务端启动上限，若仍超时则主动通知 Service 取消，防后台残留
                                withTimeout(65_000L) { waitConn.await() }
                            } catch (te: Exception) {
                                pendingConnectDeferred.compareAndSet(waitConn, null)
                                if (!StarsVpnService.isRunning) {
                                    StarsVpnService.stop(this@MainActivity)
                                }
                                throw IllegalStateException(te.message ?: "连接超时，请重试")
                            }
                            JSONObject.quote(ver)
                        }

                        "disconnect" -> {
                            StarsVpnService.stop(this@MainActivity)
                            "null"
                        }

                        "get_nodes" -> {
                            if (StarsVpnService.isRunning) {
                                MihomoApi.getNodes().toString()
                            } else {
                                StarsSync.parseNodesFromYaml(this@MainActivity).toString()
                            }
                        }

                        "select_node" -> {
                            val group = args.getString("group")
                            val node = args.getString("node")
                            StarsSync.saveSelectedNode(this@MainActivity, group, node)
                            if (StarsVpnService.isRunning) {
                                MihomoApi.selectNode(group, node)
                            }
                            "null"
                        }

                        "test_group_delay" -> {
                            if (!StarsVpnService.isRunning) {
                                throw IllegalStateException("请先点击圆圈开启连接，即可一键测速")
                            }
                            MihomoApi.testGroupDelay(args.getString("group")).toString()
                        }

                        "save_ui_prefs" -> {
                            val dark = args.optBoolean("darkMode", true)
                            val sound = args.optBoolean("soundEnabled", true)
                            StarsSync.saveUiPrefs(this@MainActivity, dark, sound)
                            applySystemBars(dark)
                            "null"
                        }

                        "logout" -> {
                            handleRevoked("已注销当前邀请码")
                            "null"
                        }

                        else -> throw IllegalArgumentException("未知命令: $cmd")
                    }
                    resolveJs(id, true, resultJson)
                } catch (e: Exception) {
                    Log.e("StarsApp", "invoke($cmd) failed: ${e.message}", e)
                    resolveJs(id, false, JSONObject.quote(e.message ?: "操作失败"))
                }
            }
        }
    }

    private fun handleRevoked(reason: String) {
        StarsVpnService.stop(this)
        StarsSync.wipeLocal(this)
        emitToJs("stars://state", "false")
        emitToJs("stars://revoked", JSONObject.quote(reason))
    }

    /** 后台 20 分钟自动巡检云端版本号与封禁状态 */
    private fun startBackgroundGuard() {
        scope.launch {
            while (isActive) {
                delay(20 * 60 * 1000L)
                val code = StarsSync.getInviteCode(this@MainActivity)
                if (code.isEmpty()) continue
                when (val chk = StarsSync.checkInvite(code)) {
                    is StarsSync.CheckResult.Revoked -> handleRevoked(chk.message)
                    is StarsSync.CheckResult.Valid -> {
                        if (chk.ready && chk.version > StarsSync.getVersion(this@MainActivity)) {
                            runCatching {
                                val out = StarsSync.syncConfig(this@MainActivity) { cfgPath ->
                                    if (StarsVpnService.isRunning) {
                                        MihomoApi.reloadConfig(cfgPath)
                                    }
                                }
                                emitToJs("stars://updated", out.version.toString())
                            }
                        }
                    }
                    else -> {}
                }
            }
        }
    }

    override fun onDestroy() {
        StarsVpnService.onStateChanged = null
        StarsVpnService.onTrafficSample = null
        scope.cancel()
        super.onDestroy()
    }
}
