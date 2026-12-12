package xyz.stars362777.xingdoupeng

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import starscore.SocketProtector
import starscore.Starscore

class StarsVpnService : VpnService() {

    companion object {
        const val ACTION_START = "xyz.stars362777.xingdoupeng.START"
        const val ACTION_STOP = "xyz.stars362777.xingdoupeng.STOP"
        private const val CHANNEL_ID = "stars_vpn_channel"
        private const val NOTIF_ID = 1001

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var onStateChanged: ((Boolean, String?) -> Unit)? = null

        @Volatile
        var onTrafficSample: ((Long, Long) -> Unit)? = null

        fun start(ctx: Context) {
            val intent = Intent(ctx, StarsVpnService::class.java).setAction(ACTION_START)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(intent)
            } else {
                ctx.startService(intent)
            }
        }

        fun stop(ctx: Context) {
            val intent = Intent(ctx, StarsVpnService::class.java).setAction(ACTION_STOP)
            ctx.startService(intent)
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    // [P1-5 修复] 用 Mutex + activeOpJob 严格串行化 START/STOP，彻底杜绝并发操作 vpnInterface 导致 fd 泄漏与状态错乱
    private val opMutex = Mutex()
    private val jobLock = Any()
    private var activeOpJob: Job? = null
    private var vpnInterface: ParcelFileDescriptor? = null
    private var trafficJob: Job? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                synchronized(jobLock) {
                    activeOpJob?.cancel()
                    activeOpJob = scope.launch {
                        opMutex.withLock {
                            stopVpnInternal(notify = true)
                            stopSelf()
                        }
                    }
                }
            }
            ACTION_START -> {
                startForegroundCompat()
                synchronized(jobLock) {
                    activeOpJob?.cancel()
                    activeOpJob = scope.launch {
                        opMutex.withLock {
                            startVpnInternal()
                        }
                    }
                }
            }
        }
        return START_NOT_STICKY
    }

    private suspend fun startVpnInternal() {
        try {
            stopCoreOnly()
            StarsSync.ensureGeoFiles(this)
            StarsSync.refreshConfigSecret(this)

            val cfgFile = StarsSync.configFile(this)
            if (!cfgFile.isFile) {
                notifyState(false, "找不到配置文件，请先同步配置")
                stopSelf()
                return
            }

            // 建立 Android 双栈虚拟网卡（IPv4 + IPv6 全接管防泄漏，同时排除本 App 自身防回环）
            val builder = Builder()
                .setSession("星斗篷减速器")
                .setMtu(9000)
                .addAddress("172.19.0.1", 30)
                .addRoute("0.0.0.0", 0)
                .addDnsServer("172.19.0.2")
                // [P1-4 修复] 接管全部 IPv6 流量进 TUN，杜绝双栈移动网络下 IPv6 绕过代理暴露真实 IP
                .addAddress("fdfe:dcba:9876::1", 126)
                .addRoute("::", 0)
                .addDnsServer("fdfe:dcba:9876::2")
            runCatching { builder.addDisallowedApplication(packageName) }

            Log.i("StarsApp", "Establishing dual-stack VpnService TUN interface...")
            val pfd = builder.establish()
                ?: throw IllegalStateException("建立虚拟网卡失败，请重新授权 VPN 权限")
            vpnInterface = pfd
            Log.i("StarsApp", "TUN established fd=${pfd.fd}, starting Starscore...")

            val protector = SocketProtector { fd -> protect(fd) }
            Starscore.start(
                StarsSync.runtimeDir(this).absolutePath,
                cfgFile.absolutePath,
                pfd.fd,
                protector
            )
            Log.i("StarsApp", "Starscore.start returned OK, polling local API...")

            // 轮询等待本地控制口 127.0.0.1:19090 就绪（最多约 30 秒，短于 UI 65 秒总超时）
            var ready = false
            repeat(150) {
                if (MihomoApi.getVersion() != null) {
                    ready = true
                    return@repeat
                }
                delay(200)
            }
            if (!ready) throw IllegalStateException("mihomo 控制口启动超时")

            // 如果用户在连接前预选过节点，立刻自动切过去
            val (prefGroup, prefNode) = StarsSync.getSelectedNode(this)
            if (prefGroup.isNotEmpty() && prefNode.isNotEmpty()) {
                runCatching { MihomoApi.selectNode(prefGroup, prefNode) }
            }

            isRunning = true
            Log.i("StarsApp", "VPN connected and ready (IPv4+IPv6 protected)!")
            notifyState(true, null)

            trafficJob = scope.launch {
                MihomoApi.streamTraffic({ isActive && isRunning }) { up, down ->
                    onTrafficSample?.invoke(up, down)
                }
            }
        } catch (ce: CancellationException) {
            Log.i("StarsApp", "startVpnInternal cancelled, cleaning up TUN resources")
            stopVpnInternal(notify = false)
            throw ce
        } catch (e: Exception) {
            Log.e("StarsApp", "startVpnInternal failed: ${e.message}", e)
            stopVpnInternal(notify = false)
            notifyState(false, e.message ?: "启动失败")
            stopSelf()
        }
    }

    private fun stopCoreOnly() {
        trafficJob?.cancel()
        trafficJob = null
        runCatching { Starscore.stop() }
        runCatching { vpnInterface?.close() }
        vpnInterface = null
    }

    private fun stopVpnInternal(notify: Boolean = true) {
        val was = isRunning
        isRunning = false
        stopCoreOnly()
        if (notify && was) notifyState(false, null)
    }

    private fun notifyState(running: Boolean, err: String?) {
        onStateChanged?.invoke(running, err)
    }

    private fun startForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, "星斗篷加速服务", NotificationManager.IMPORTANCE_LOW)
                )
            }
        }
        val pi = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notif: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("星斗篷减速器")
            .setContentText("星光守护中 · 点击返回控制面板")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    override fun onRevoke() {
        synchronized(jobLock) { activeOpJob?.cancel() }
        stopVpnInternal(notify = true)
        super.onRevoke()
    }

    override fun onDestroy() {
        synchronized(jobLock) { activeOpJob?.cancel() }
        stopVpnInternal(notify = true)
        scope.cancel()
        super.onDestroy()
    }
}
