package xyz.stars362777.xingdoupeng

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.net.URLEncoder

object MihomoApi {
    private fun baseUrl() = "http://${StarsSync.LOCAL_CTRL_ADDR}"

    private fun openLocal(path: String, method: String = "GET", timeoutMs: Int = 6000): HttpURLConnection {
        return (URL("${baseUrl()}$path").openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            setRequestProperty("Authorization", "Bearer ${StarsSync.ctrlSecret}")
        }
    }

    fun getVersion(): String? {
        return runCatching {
            val c = openLocal("/version", "GET", 1500)
            if (c.responseCode != 200) return null
            val body = c.inputStream.bufferedReader().use { it.readText() }
            c.disconnect()
            JSONObject(body).optString("version", "mihomo")
        }.getOrNull()
    }

    fun reloadConfig(configPath: String) {
        val c = openLocal("/configs?force=true", "PUT", 8000)
        c.doOutput = true
        c.setRequestProperty("Content-Type", "application/json")
        val body = JSONObject().put("path", configPath).put("payload", "").toString()
        c.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        val code = c.responseCode
        val errText = if (code !in 200..299) {
            runCatching { (c.errorStream ?: c.inputStream).bufferedReader().use { it.readText() } }.getOrDefault("")
        } else ""
        c.disconnect()
        if (code !in 200..299) {
            throw IllegalStateException("HTTP $code ${errText.take(120)}".trim())
        }
    }

    fun getNodes(): JSONObject {
        val c = openLocal("/proxies", "GET", 5000)
        val code = c.responseCode
        val raw = (if (code in 200..299) c.inputStream else c.errorStream).bufferedReader().use { it.readText() }
        c.disconnect()
        if (code != 200) throw IllegalStateException("获取节点失败 (HTTP $code)")

        val proxies = JSONObject(raw).getJSONObject("proxies")
        var bestName = ""
        var bestObj: JSONObject? = null
        var bestLen = 0
        val keys = proxies.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            val obj = proxies.optJSONObject(k) ?: continue
            if (obj.optString("type") == "Selector" && k != "GLOBAL") {
                val len = obj.optJSONArray("all")?.length() ?: 0
                if (len > bestLen) {
                    bestLen = len
                    bestName = k
                    bestObj = obj
                }
            }
        }
        val groupObj = bestObj ?: throw IllegalStateException("没有可手动切换的策略组")
        val now = groupObj.optString("now", "")
        val all = groupObj.optJSONArray("all") ?: JSONArray()
        val nodesArr = JSONArray()

        for (i in 0 until all.length()) {
            val name = all.optString(i)
            val detail = proxies.optJSONObject(name)
            val history = detail?.optJSONArray("history")
            var delay: Long? = null
            if (history != null && history.length() > 0) {
                val d = history.optJSONObject(history.length() - 1)?.optLong("delay", 0L) ?: 0L
                if (d > 0) delay = d
            }
            nodesArr.put(JSONObject().apply {
                put("name", name)
                put("delay", delay ?: JSONObject.NULL)
                put("node_type", detail?.optString("type", "").orEmpty())
            })
        }

        return JSONObject().apply {
            put("group", bestName)
            put("now", now)
            put("nodes", nodesArr)
        }
    }

    fun selectNode(group: String, node: String) {
        val enc = URLEncoder.encode(group, "UTF-8").replace("+", "%20")
        val c = openLocal("/proxies/$enc", "PUT", 5000)
        c.doOutput = true
        c.setRequestProperty("Content-Type", "application/json")
        c.outputStream.use { it.write(JSONObject().put("name", node).toString().toByteArray(Charsets.UTF_8)) }
        val code = c.responseCode
        c.disconnect()
        if (code !in 200..299) throw IllegalStateException("切换节点失败 (HTTP $code)")
    }

    fun testGroupDelay(group: String): JSONObject {
        val enc = URLEncoder.encode(group, "UTF-8").replace("+", "%20")
        val c = openLocal(
            "/group/$enc/delay?timeout=4500&url=http%3A%2F%2Fwww.gstatic.com%2Fgenerate_204",
            "GET",
            12_000
        )
        val code = c.responseCode
        val raw = (if (code in 200..299) c.inputStream else c.errorStream).bufferedReader().use { it.readText() }
        c.disconnect()
        if (code != 200) throw IllegalStateException("测速失败 (HTTP $code)")
        return JSONObject(raw)
    }

    /** 阻塞式订阅 GET /traffic 流，每秒回调一次上传/下载字节数，供后台协程调用 */
    fun streamTraffic(isActive: () -> Boolean, onSample: (up: Long, down: Long) -> Unit) {
        var conn: HttpURLConnection? = null
        try {
            conn = openLocal("/traffic", "GET", 0).apply {
                connectTimeout = 5000
                readTimeout = 0
            }
            if (conn.responseCode != 200) return
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                while (isActive()) {
                    val line = reader.readLine() ?: break
                    val trimmed = line.trim()
                    if (trimmed.startsWith("{")) {
                        runCatching {
                            val obj = JSONObject(trimmed)
                            onSample(obj.optLong("up", 0L), obj.optLong("down", 0L))
                        }
                    }
                }
            }
        } catch (_: Exception) {
        } finally {
            runCatching { conn?.disconnect() }
        }
    }
}
