package xyz.stars362777.xingdoupeng

import android.content.Context
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import org.yaml.snakeyaml.DumperOptions
import org.yaml.snakeyaml.Yaml
import starscore.Starscore
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

object StarsSync {
    const val SERVER_URL = "https://connect.362777.xyz"
    const val LOCAL_CTRL_ADDR = "127.0.0.1:19090"

    private const val PREF_NAME = "stars_prefs"

    private val ALLOWED_YAML_KEYS = setOf(
        "proxies",
        "proxy-groups",
        "rules",
        "rule-providers",
        "proxy-providers",
        "dns",
        "sniffer",
        "geodata-mode",
        "geox-url"
    )

    // 每次进程启动生成一个随机本地控制口密钥
    val ctrlSecret: String = ByteArray(12).apply { SecureRandom().nextBytes(this) }
        .joinToString("") { "%02x".format(it) }

    fun runtimeDir(ctx: Context): File = File(ctx.filesDir, "runtime").apply { mkdirs() }
    fun configFile(ctx: Context): File = File(runtimeDir(ctx), "config.yaml")

    fun embeddedSecret(): String = BuildConfig.STARS_PAYLOAD_SECRET.trim()

    fun resolveSecret(ctx: Context, manual: String? = null): String? {
        val emb = embeddedSecret()
        if (emb.isNotEmpty()) return emb
        val m = manual?.trim().orEmpty()
        if (m.isNotEmpty()) return m
        val saved = prefs(ctx).getString("manual_secret", "").orEmpty().trim()
        return saved.ifEmpty { null }
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    fun loadPrefsJson(ctx: Context, connected: Boolean): JSONObject {
        val p = prefs(ctx)
        val code = p.getString("invite_code", "").orEmpty()
        val cfgExists = configFile(ctx).isFile
        return JSONObject().apply {
            put("activated", code.isNotEmpty() && cfgExists)
            put("needs_manual_secret", embeddedSecret().isEmpty())
            put("connected", connected)
            put("invite_code", code)
            put("label", p.getString("label", "").orEmpty())
            put("version", p.getLong("version", 0L))
            put("proxy_count", p.getInt("proxy_count", 0))
            put("dark_mode", p.getBoolean("dark_mode", true))
            put("sound_enabled", p.getBoolean("sound_enabled", true))
        }
    }

    fun saveUiPrefs(ctx: Context, darkMode: Boolean, soundEnabled: Boolean) {
        prefs(ctx).edit()
            .putBoolean("dark_mode", darkMode)
            .putBoolean("sound_enabled", soundEnabled)
            .apply()
    }

    fun saveSelectedNode(ctx: Context, group: String, node: String) {
        prefs(ctx).edit()
            .putString("selected_group", group)
            .putString("selected_node", node)
            .apply()
    }

    fun getSelectedNode(ctx: Context): Pair<String, String> {
        val p = prefs(ctx)
        return p.getString("selected_group", "").orEmpty() to p.getString("selected_node", "").orEmpty()
    }

    fun getInviteCode(ctx: Context): String = prefs(ctx).getString("invite_code", "").orEmpty()
    fun getVersion(ctx: Context): Long = prefs(ctx).getLong("version", 0L)
    fun getLabel(ctx: Context): String = prefs(ctx).getString("label", "").orEmpty()

    fun wipeLocal(ctx: Context) {
        configFile(ctx).delete()
        File(runtimeDir(ctx), "config.yaml.bak").delete()
        prefs(ctx).edit()
            .remove("invite_code")
            .remove("label")
            .remove("version")
            .remove("proxy_count")
            .apply()
    }

    /** 首次运行把 APK assets/geo 里的 GeoSite.dat 和 geoip.metadb 释放到运行目录，实现 0.3s 秒连 */
    fun ensureGeoFiles(ctx: Context) {
        val dir = runtimeDir(ctx)
        for (name in listOf("GeoSite.dat", "geoip.metadb")) {
            val dst = File(dir, name)
            if (dst.isFile && dst.length() > 1024) continue
            runCatching {
                val tmp = File(dir, "$name.tmp")
                ctx.assets.open("geo/$name").use { input ->
                    tmp.outputStream().use { output -> input.copyTo(output) }
                }
                if (!tmp.renameTo(dst)) {
                    tmp.copyTo(dst, overwrite = true)
                    tmp.delete()
                }
            }
        }
    }

    sealed class CheckResult {
        data class Valid(val label: String, val version: Long, val ready: Boolean) : CheckResult()
        data class Revoked(val message: String) : CheckResult()
        data class Error(val message: String) : CheckResult()
    }

    fun checkInvite(inviteCode: String): CheckResult {
        return try {
            val (code, body) = postJson("$SERVER_URL/api/client/check", JSONObject().put("inviteCode", inviteCode.trim()))
            val json = JSONObject(body)
            if (code == 401 || code == 403) {
                return CheckResult.Revoked(json.optString("error", "邀请码无效或已被管理员停用"))
            }
            if (!json.optBoolean("ok", false)) {
                return CheckResult.Error(json.optString("error", "检查失败 (HTTP $code)"))
            }
            CheckResult.Valid(
                label = json.optString("label", ""),
                version = json.optLong("version", 0L),
                ready = json.optBoolean("ready", false)
            )
        } catch (e: Exception) {
            CheckResult.Error("无法连接服务器: ${e.message}")
        }
    }

    data class SyncOutcome(val version: Long, val proxyCount: Int, val label: String)

    fun activate(ctx: Context, inviteCode: String, manualSecret: String?): SyncOutcome {
        val code = inviteCode.trim()
        if (code.isEmpty()) throw IllegalArgumentException("请输入邀请码")
        val secret = resolveSecret(ctx, manualSecret)
            ?: throw IllegalArgumentException("当前为开发未内置密钥版本，请填写服务端 PAYLOAD_SECRET")

        val label = when (val chk = checkInvite(code)) {
            is CheckResult.Valid -> {
                if (!chk.ready) throw IllegalStateException("管理员尚未在后台配置上游节点")
                chk.label
            }
            is CheckResult.Revoked -> throw IllegalStateException(chk.message)
            is CheckResult.Error -> throw IllegalStateException(chk.message)
        }

        val outcome = fetchValidateAndApply(ctx, code, secret, label, onReloadIfRunning = null)
        val ed = prefs(ctx).edit()
            .putString("invite_code", code)
            .putString("label", label)
            .putLong("version", outcome.version)
            .putInt("proxy_count", outcome.proxyCount)
        if (!manualSecret.isNullOrBlank()) {
            ed.putString("manual_secret", manualSecret.trim())
        }
        ed.apply()
        return outcome
    }

    /**
     * [P2-4 修复] 同步配置并在运行中时执行热重载；
     * 只有校验与热重载全部成功后，才会更新本地 version，失败自动回滚保留旧配置！
     */
    fun syncConfig(ctx: Context, onReloadIfRunning: ((String) -> Unit)? = null): SyncOutcome {
        val code = getInviteCode(ctx)
        if (code.isEmpty()) throw IllegalStateException("尚未激活邀请码")
        val secret = resolveSecret(ctx) ?: throw IllegalStateException("缺少解密密钥 STARS_PAYLOAD_SECRET")
        val label = getLabel(ctx)
        val outcome = fetchValidateAndApply(ctx, code, secret, label, onReloadIfRunning)
        prefs(ctx).edit()
            .putLong("version", outcome.version)
            .putInt("proxy_count", outcome.proxyCount)
            .apply()
        return outcome
    }

    private fun fetchValidateAndApply(
        ctx: Context,
        inviteCode: String,
        secret: String,
        label: String,
        onReloadIfRunning: ((String) -> Unit)?
    ): SyncOutcome {
        val (status, body) = postJson("$SERVER_URL/api/client/config", JSONObject().put("inviteCode", inviteCode))
        val json = JSONObject(body)
        if (status == 401 || status == 403) {
            throw SecurityException("REVOKED:${json.optString("error", "邀请码已被管理员停用")}")
        }
        if (!json.optBoolean("ok", false)) {
            throw IllegalStateException(json.optString("error", "拉取配置失败 (HTTP $status)"))
        }

        val payload = json.getJSONObject("payload")
        val plain = decryptPayload(secret, payload.getString("alg"), payload.getString("iv"), payload.getString("ciphertext"))
        val bundle = JSONObject(plain)
        val rawYaml = bundle.getString("yaml")
        val patched = patchMihomoYaml(rawYaml)

        ensureGeoFiles(ctx)
        val dir = runtimeDir(ctx)
        val cfgFile = configFile(ctx)
        val tmpFile = File(dir, "config.yaml.tmp")
        val bakFile = File(dir, "config.yaml.bak")

        tmpFile.writeText(patched, Charsets.UTF_8)

        // 先用 Go 内核静态校验临时配置，校验不过直接删掉，绝不覆盖现有可用配置
        try {
            Starscore.validateConfig(dir.absolutePath, tmpFile.absolutePath)
        } catch (e: Exception) {
            tmpFile.delete()
            throw IllegalStateException("新配置未通过内核校验：${e.message}")
        }

        val hadOld = cfgFile.isFile
        if (hadOld) {
            runCatching { cfgFile.copyTo(bakFile, overwrite = true) }
        }

        if (!tmpFile.renameTo(cfgFile)) {
            try {
                tmpFile.copyTo(cfgFile, overwrite = true)
            } finally {
                tmpFile.delete()
            }
        }

        // 若 VPN 正在运行，尝试热重载；热重载失败立刻从 .bak 回滚旧配置并抛错
        if (onReloadIfRunning != null) {
            try {
                onReloadIfRunning(cfgFile.absolutePath)
            } catch (e: Exception) {
                if (hadOld && bakFile.isFile) {
                    runCatching { bakFile.copyTo(cfgFile, overwrite = true) }
                }
                bakFile.delete()
                throw IllegalStateException("热重载新配置失败，已保留旧配置：${e.message}")
            }
        }

        bakFile.delete()

        return SyncOutcome(
            version = json.optLong("version", 0L),
            proxyCount = json.optInt("proxyCount", 0),
            label = label
        )
    }

    /** 原子刷新已存在 config.yaml 中的控制口 secret，使其与本次进程生成的 ctrlSecret 一致 */
    fun refreshConfigSecret(ctx: Context) {
        val f = configFile(ctx)
        if (!f.isFile) return
        val lines = f.readLines(Charsets.UTF_8)
        var replaced = false
        val out = lines.map { line ->
            if (line.startsWith("secret:")) {
                replaced = true
                "secret: \"$ctrlSecret\""
            } else line
        }.toMutableList()
        if (!replaced) out.add(0, "secret: \"$ctrlSecret\"")
        val tmp = File(runtimeDir(ctx), "config.secret.tmp")
        tmp.writeText(out.joinToString("\n") + "\n", Charsets.UTF_8)
        if (!tmp.renameTo(f)) {
            tmp.copyTo(f, overwrite = true)
            tmp.delete()
        }
    }

    private fun decryptPayload(secret: String, alg: String, ivB64: String, cipherB64: String): String {
        if (alg != "AES-256-GCM") throw IllegalArgumentException("不支持的算法: $alg")
        val keyBytes = MessageDigest.getInstance("SHA-256").digest(secret.toByteArray(Charsets.UTF_8))
        val iv = Base64.decode(ivB64.trim(), Base64.DEFAULT)
        if (iv.size != 12) throw IllegalArgumentException("无效的 IV 长度: ${iv.size}")
        val ciphertext = Base64.decode(cipherB64.trim(), Base64.DEFAULT)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
        val plain = try {
            cipher.doFinal(ciphertext)
        } catch (e: Exception) {
            throw IllegalStateException("AES-256-GCM 解密失败（请检查 PAYLOAD_SECRET 密钥是否正确）")
        }
        return String(plain, Charsets.UTF_8)
    }

    /**
     * [P2-2 & P2-3 & P1-4 修复] 用 SnakeYAML 真正解析上游 YAML 并按白名单重建：
     * - 剥离 BOM、listeners、external-controller-tls、tun、dns.listen
     * - 彻底不开启本地 mixed-port（设 0），防止同机其他 App 蹭流量或探测代理
     * - 强制 ipv6: false（配合 VpnService 接管 ::/0，既杜绝 IPv6 泄漏又不卡顿）
     */
    @Suppress("UNCHECKED_CAST")
    private fun patchMihomoYaml(rawYaml: String): String {
        val cleaned = rawYaml.removePrefix("\uFEFF")
        val loaded = Yaml().load<Any?>(cleaned)
        val srcMap = loaded as? Map<String, Any?>
            ?: throw IllegalStateException("上游 YAML 顶层不是有效的键值映射")

        val safe = LinkedHashMap<String, Any?>()
        safe["mixed-port"] = 0
        safe["bind-address"] = "127.0.0.1"
        safe["allow-lan"] = false
        safe["ipv6"] = false
        safe["mode"] = "rule"
        safe["log-level"] = "warning"
        safe["external-controller"] = LOCAL_CTRL_ADDR
        safe["secret"] = ctrlSecret

        for ((k, v) in srcMap) {
            if (!ALLOWED_YAML_KEYS.contains(k)) continue
            if (k == "dns" && v is Map<*, *>) {
                val safeDns = LinkedHashMap<Any?, Any?>()
                for ((dk, dv) in v) {
                    if (dk?.toString() == "listen") continue
                    safeDns[dk] = dv
                }
                safe["dns"] = safeDns
                continue
            }
            safe[k] = v
        }

        val opts = DumperOptions().apply {
            defaultFlowStyle = DumperOptions.FlowStyle.BLOCK
            isPrettyFlow = true
            width = 4096
            isAllowUnicode = true
        }
        val dumped = Yaml(opts).dump(safe)
        return "# XingDouPeng Android sanitized runtime config\n$dumped"
    }

    /** 离线解析本地 config.yaml 的主 select 策略组与节点列表，未开启 VPN 时也能随时浏览和预选 */
    @Suppress("UNCHECKED_CAST")
    fun parseNodesFromYaml(ctx: Context): JSONObject {
        val f = configFile(ctx)
        if (!f.isFile) throw IllegalStateException("尚未同步配置文件")
        val doc = Yaml().load<Map<String, Any?>>(f.readText(Charsets.UTF_8))
            ?: throw IllegalStateException("YAML 配置为空")
        val groups = doc["proxy-groups"] as? List<Map<String, Any?>>
            ?: throw IllegalStateException("未找到 proxy-groups")

        var bestName = ""
        var bestList: List<String> = emptyList()
        for (g in groups) {
            val type = (g["type"] as? String).orEmpty()
            val name = (g["name"] as? String).orEmpty()
            if (type.equals("select", ignoreCase = true) && name.isNotEmpty() && name != "GLOBAL") {
                val list = (g["proxies"] as? List<*>)?.mapNotNull { it?.toString() }.orEmpty()
                if (list.size > bestList.size) {
                    bestName = name
                    bestList = list
                }
            }
        }
        if (bestList.isEmpty()) throw IllegalStateException("没有可手动选择的策略组")

        val (prefGroup, prefNode) = getSelectedNode(ctx)
        val now = if ((prefGroup.isEmpty() || prefGroup == bestName) && bestList.contains(prefNode)) {
            prefNode
        } else {
            bestList.first()
        }

        val nodesArr = JSONArray()
        for (n in bestList) {
            nodesArr.put(JSONObject().apply {
                put("name", n)
                put("delay", JSONObject.NULL)
                put("node_type", "")
            })
        }
        return JSONObject().apply {
            put("group", bestName)
            put("now", now)
            put("nodes", nodesArr)
        }
    }

    private fun postJson(urlStr: String, payload: JSONObject): Pair<Int, String> {
        val conn = (URL(urlStr).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 15_000
            readTimeout = 20_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
        }
        conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
        val body = stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        conn.disconnect()
        return status to body
    }
}
