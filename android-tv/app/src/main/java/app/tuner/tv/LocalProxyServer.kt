package app.tuner.tv

import android.net.Uri
import android.webkit.WebResourceResponse
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Minimal loopback-only HTTP CORS proxy running inside the Android TV app so streams
 * connect directly from the TV's home IP instead of going through Cloudflare's proxy.
 */
class LocalProxyServer {
    private companion object {
        val UAS = listOf(
            "VLC/3.0.20 LibVLC/3.0.20",
            "okhttp/4.12.0",
            "IPTVSmartersPro",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36",
        )
        // 401 is left out: for Xtream it means login or connection limit, and retrying uses up connections.
        val REFUSED = setOf(403, 406, 451)
        val REDIRECTS = setOf(301, 302, 303, 307, 308)
        val HLS_URL_RE = Regex("\\.m3u8(\\?|$)", RegexOption.IGNORE_CASE)
        val URI_ATTR_RE = Regex("URI=\"([^\"]+)\"")
        const val MAX_HEADER_BYTES = 64 * 1024
        const val MAX_HLS_BYTES = 2 * 1024 * 1024
        const val MAX_UA_CACHE = 200
        const val MAX_REDIRECTS = 6
        const val CONNECT_TIMEOUT_MS = 15_000
        const val READ_TIMEOUT_MS = 25_000
        const val COPY_BUFFER_BYTES = 32 * 1024
    }

    private val running = AtomicBoolean(false)
    private val uaByHost = ConcurrentHashMap<String, String>()
    private val activeSockets = ConcurrentHashMap.newKeySet<Socket>()
    private val activeConns = ConcurrentHashMap.newKeySet<HttpURLConnection>()
    private var serverSocket: ServerSocket? = null
    private var executor: ExecutorService? = null
    private var acceptThread: Thread? = null

    @Volatile
    private var port: Int = 0

    val localPort: Int
        get() = port

    val baseUrl: String
        get() = if (port > 0) "http://127.0.0.1:$port" else ""

    fun start() {
        if (!running.compareAndSet(false, true)) return
        val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val pool = ThreadPoolExecutor(
            4,
            24,
            30L,
            TimeUnit.SECONDS,
            LinkedBlockingQueue(128),
        ) { r ->
            Thread(r, "tuner-proxy-worker").apply { isDaemon = true }
        }
        pool.allowCoreThreadTimeOut(true)
        serverSocket = socket
        executor = pool
        port = socket.localPort
        acceptThread = Thread({
            while (running.get()) {
                try {
                    val client = socket.accept()
                    try {
                        pool.execute { handleClient(client) }
                    } catch (_: RejectedExecutionException) {
                        try { client.close() } catch (_: IOException) {}
                    }
                } catch (_: IOException) {
                    if (!running.get()) break
                }
            }
        }, "tuner-proxy-accept").apply {
            isDaemon = true
            start()
        }
    }

    fun closeActive() {
        for (c in activeConns) {
            try { c.disconnect() } catch (_: Exception) {}
        }
        activeConns.clear()
        for (s in activeSockets) {
            try { s.close() } catch (_: IOException) {}
        }
        activeSockets.clear()
    }

    fun stop() {
        if (!running.compareAndSet(true, false)) return
        try { serverSocket?.close() } catch (_: IOException) {}
        serverSocket = null
        port = 0
        closeActive()
        executor?.shutdownNow()
        executor = null
        acceptThread = null
    }

    /**
     * Handles /proxy and /proxy/health requests intercepted by WebViewClient.shouldInterceptRequest
     * on the app's own HTTPS origin (used when Chrome blocks fetches to http://127.0.0.1:<port>).
     */
    fun intercept(uri: Uri, method: String, requestHeaders: Map<String, String>): WebResourceResponse {
        val kind = "android-tv-intercept"
        fun resp(
            status: Int,
            msg: String,
            mime: String,
            encoding: String?,
            extra: Map<String, String>,
            stream: InputStream,
        ): WebResourceResponse {
            val headers = corsHeaders(kind)
            for ((k, v) in extra) headers[k] = v
            return WebResourceResponse(mime, encoding, status, msg, headers, stream)
        }
        fun textResp(status: Int, msg: String, body: String, extra: Map<String, String> = emptyMap()): WebResourceResponse {
            val bytes = body.toByteArray(Charsets.UTF_8)
            val headers = LinkedHashMap<String, String>(extra)
            headers["Content-Type"] = "text/plain; charset=utf-8"
            headers["Content-Length"] = bytes.size.toString()
            return resp(status, msg, "text/plain", "utf-8", headers, ByteArrayInputStream(bytes))
        }

        if (method.equals("OPTIONS", ignoreCase = true)) {
            return resp(204, "No Content", "text/plain", "utf-8", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }
        val path = uri.path ?: "/"
        if (path == "/proxy/health") return textResp(200, "OK", "ok")
        if (path != "/proxy") return textResp(404, "Not Found", "Not found")

        val targetStr = uri.getQueryParameter("url")
        val targetUrl = try {
            if (targetStr.isNullOrBlank()) null else URL(targetStr)
        } catch (_: Exception) {
            null
        } ?: return textResp(400, "Bad Request", "Bad url")
        if (targetUrl.protocol != "http" && targetUrl.protocol != "https") {
            return textResp(400, "Bad Request", "Only http(s) URLs")
        }

        val rangeHeader = requestHeaders.entries.firstOrNull { it.key.equals("range", ignoreCase = true) }?.value
        val result = try {
            openUpstream(targetUrl, rangeHeader, if (method.equals("HEAD", ignoreCase = true)) "HEAD" else "GET")
        } catch (err: Exception) {
            return textResp(
                502,
                "Bad Gateway",
                "Upstream error: ${err.message ?: err.javaClass.simpleName}",
                mapOf("x-proxy-error" to "upstream-unreachable"),
            )
        }

        val upstream = result.conn
        activeConns.add(upstream)
        val finalUrl = result.finalUrl
        val status = result.status
        val contentType = upstream.contentType ?: ""
        val contentLength = upstream.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
        val contentRange = upstream.getHeaderField("Content-Range")
        val acceptRanges = upstream.getHeaderField("Accept-Ranges")
        val statusMsg = reasonPhrase(upstream.responseMessage, status)

        val extra = linkedMapOf(
            "Cache-Control" to "no-store",
            "x-final-url" to finalUrl,
            "x-proxy-upstream" to status.toString(),
        )
        if (!contentRange.isNullOrEmpty()) extra["Content-Range"] = contentRange
        if (!acceptRanges.isNullOrEmpty()) extra["Accept-Ranges"] = acceptRanges

        val isHead = method.equals("HEAD", ignoreCase = true)
        if (isHead) {
            val (mime, enc) = parseMimeAndEncoding(contentType)
            if (contentType.isNotEmpty()) extra["Content-Type"] = contentType
            if (contentLength >= 0L) extra["Content-Length"] = contentLength.toString()
            activeConns.remove(upstream)
            try { upstream.disconnect() } catch (_: Exception) {}
            return resp(status, statusMsg, mime, enc, extra, ByteArrayInputStream(ByteArray(0)))
        }

        val looksHls = contentType.contains("mpegurl", ignoreCase = true) || HLS_URL_RE.containsMatchIn(finalUrl)
        if (status in 200..299 && looksHls && contentLength <= MAX_HLS_BYTES) {
            return try {
                val limited = readUpTo(upstream.inputStream, MAX_HLS_BYTES)
                if (limited.overflow) {
                    val (mime, enc) = parseMimeAndEncoding(contentType)
                    if (contentType.isNotEmpty()) extra["Content-Type"] = contentType
                    if (contentLength >= 0L) extra["Content-Length"] = contentLength.toString()
                    val combined = java.io.SequenceInputStream(ByteArrayInputStream(limited.bytes), BufferedInputStream(upstream.inputStream, 64 * 1024))
                    val wrapped = object : FilterInputStream(combined) {
                        override fun close() {
                            activeConns.remove(upstream)
                            try { upstream.disconnect() } catch (_: Exception) {}
                            try { super.close() } catch (_: IOException) {}
                        }
                    }
                    return resp(status, statusMsg, mime, enc, extra, wrapped)
                }
                activeConns.remove(upstream)
                upstream.disconnect()
                val text = String(limited.bytes, Charsets.UTF_8)
                if (text.contains("#EXT-X-")) {
                    val bytes = rewriteHls(text, finalUrl, "/proxy").toByteArray(Charsets.UTF_8)
                    extra["Content-Type"] = "application/vnd.apple.mpegurl"
                    extra["Content-Length"] = bytes.size.toString()
                    resp(status, statusMsg, "application/vnd.apple.mpegurl", "utf-8", extra, ByteArrayInputStream(bytes))
                } else {
                    val (mime, enc) = parseMimeAndEncoding(contentType.ifEmpty { "text/plain; charset=utf-8" })
                    extra["Content-Type"] = contentType.ifEmpty { "text/plain; charset=utf-8" }
                    extra["Content-Length"] = limited.bytes.size.toString()
                    resp(status, statusMsg, mime, enc ?: "utf-8", extra, ByteArrayInputStream(limited.bytes))
                }
            } catch (err: Exception) {
                activeConns.remove(upstream)
                try { upstream.disconnect() } catch (_: Exception) {}
                textResp(502, "Bad Gateway", "Upstream error: ${err.message ?: err.javaClass.simpleName}", mapOf("x-proxy-error" to "upstream-unreachable"))
            }
        }

        val (mime, enc) = parseMimeAndEncoding(contentType)
        if (contentType.isNotEmpty()) extra["Content-Type"] = contentType
        if (contentLength >= 0L) extra["Content-Length"] = contentLength.toString()
        val rawStream: InputStream? = if (status < 400) {
            try { upstream.inputStream } catch (_: IOException) { null }
        } else {
            upstream.errorStream
        }
        if (rawStream == null) {
            activeConns.remove(upstream)
            try { upstream.disconnect() } catch (_: Exception) {}
            extra["Content-Length"] = "0"
            return resp(status, statusMsg, mime, enc, extra, ByteArrayInputStream(ByteArray(0)))
        }
        val wrapped = object : FilterInputStream(BufferedInputStream(rawStream, 64 * 1024)) {
            override fun close() {
                activeConns.remove(upstream)
                try { upstream.disconnect() } catch (_: Exception) {}
                try { super.close() } catch (_: IOException) {}
            }
        }
        return resp(status, statusMsg, mime, enc, extra, wrapped)
    }

    private data class ReadResult(val bytes: ByteArray, val overflow: Boolean)

    private fun readUpTo(stream: InputStream, maxBytes: Int): ReadResult {
        val baos = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        while (true) {
            val n = stream.read(buf)
            if (n < 0) break
            if (n > 0) {
                baos.write(buf, 0, n)
                if (baos.size() > maxBytes) return ReadResult(baos.toByteArray(), true)
            }
        }
        return ReadResult(baos.toByteArray(), false)
    }

    private fun openUpstream(targetUrl: URL, rangeHeader: String?, method: String = "GET"): UpstreamResult {
        val hostKey = targetUrl.authority ?: targetUrl.host
        val knownUa = uaByHost[hostKey]
        val order = if (knownUa != null) listOf(knownUa) + UAS.filter { it != knownUa } else UAS
        var lastErr: Exception? = null
        for (i in order.indices) {
            val ua = order[i]
            val attempt = try {
                openFollowingRedirects(targetUrl, ua, rangeHeader, method)
            } catch (err: Exception) {
                lastErr = err
                throw err
            }
            if (attempt.status !in REFUSED || i == order.lastIndex) {
                if (attempt.status !in REFUSED) {
                    if (uaByHost.size > MAX_UA_CACHE) uaByHost.clear()
                    uaByHost[hostKey] = ua
                }
                return attempt
            }
            try { attempt.conn.disconnect() } catch (_: Exception) {}
        }
        throw lastErr ?: IOException("Upstream error")
    }

    private fun parseMimeAndEncoding(contentType: String): Pair<String, String?> {
        if (contentType.isBlank()) return "application/octet-stream" to null
        val parts = contentType.split(';')
        val mime = parts[0].trim().ifEmpty { "application/octet-stream" }
        val charset = parts.drop(1)
            .map { it.trim() }
            .firstOrNull { it.startsWith("charset=", ignoreCase = true) }
            ?.substringAfter('=')
            ?.trim()
            ?.trim('"')
            ?.ifEmpty { null }
        return mime to charset
    }

    private fun handleClient(client: Socket) {
        var conn: HttpURLConnection? = null
        activeSockets.add(client)
        try {
            client.soTimeout = READ_TIMEOUT_MS
            client.tcpNoDelay = true
            val input = BufferedInputStream(client.getInputStream(), 8192)
            val out = BufferedOutputStream(client.getOutputStream(), 64 * 1024)

            val head = readHeaders(input) ?: return
            val lines = head.split("\r\n")
            if (lines.isEmpty()) return
            val parts = lines[0].split(" ")
            if (parts.size < 2) {
                sendText(out, 400, "Bad Request", "Bad request")
                return
            }
            val method = parts[0].uppercase(Locale.US)
            val requestTarget = parts[1]
            var rangeHeader: String? = null
            for (i in 1 until lines.size) {
                val line = lines[i]
                val colon = line.indexOf(':')
                if (colon > 0 && line.substring(0, colon).trim().equals("range", ignoreCase = true)) {
                    rangeHeader = line.substring(colon + 1).trim()
                }
            }

            if (method == "OPTIONS") {
                sendEmpty(out, 204, "No Content")
                return
            }

            val parsedUri = Uri.parse("http://localhost$requestTarget")
            val path = parsedUri.path ?: "/"

            if (path == "/proxy/health") {
                sendText(out, 200, "OK", "ok")
                return
            }
            if (path != "/proxy") {
                sendText(out, 404, "Not Found", "Not found")
                return
            }

            val targetStr = parsedUri.getQueryParameter("url")
            val targetUrl = try {
                if (targetStr.isNullOrBlank()) null else URL(targetStr)
            } catch (_: Exception) {
                null
            }
            if (targetUrl == null) {
                sendText(out, 400, "Bad Request", "Bad url")
                return
            }
            if (targetUrl.protocol != "http" && targetUrl.protocol != "https") {
                sendText(out, 400, "Bad Request", "Only http(s) URLs")
                return
            }

            val isHead = method == "HEAD"
            val result = try {
                openUpstream(targetUrl, rangeHeader, if (isHead) "HEAD" else "GET")
            } catch (err: Exception) {
                sendText(
                    out,
                    502,
                    "Bad Gateway",
                    "Upstream error: ${err.message ?: err.javaClass.simpleName}",
                    mapOf("x-proxy-error" to "upstream-unreachable"),
                )
                return
            }
            conn = result.conn
            activeConns.add(conn)
            val finalUrl = result.finalUrl
            val status = result.status

            val upstream = conn
            val contentType = upstream.contentType ?: ""
            val contentLength = upstream.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
            val contentRange = upstream.getHeaderField("Content-Range")
            val acceptRanges = upstream.getHeaderField("Accept-Ranges")
            val statusMsg = reasonPhrase(upstream.responseMessage, status)

            val extra = linkedMapOf(
                "Cache-Control" to "no-store",
                "x-final-url" to finalUrl,
                "x-proxy-upstream" to status.toString(),
            )
            if (!contentRange.isNullOrEmpty()) extra["Content-Range"] = contentRange
            if (!acceptRanges.isNullOrEmpty()) extra["Accept-Ranges"] = acceptRanges

            if (isHead) {
                if (contentType.isNotEmpty()) extra["Content-Type"] = contentType
                if (contentLength >= 0L) extra["Content-Length"] = contentLength.toString()
                writeResponseHead(out, status, statusMsg, extra)
                out.flush()
                return
            }

            val looksHls = contentType.contains("mpegurl", ignoreCase = true) || HLS_URL_RE.containsMatchIn(finalUrl)
            if (status in 200..299 && looksHls && contentLength <= MAX_HLS_BYTES) {
                val limited = readUpTo(upstream.inputStream, MAX_HLS_BYTES)
                if (!limited.overflow) {
                    val text = String(limited.bytes, Charsets.UTF_8)
                    if (text.contains("#EXT-X-")) {
                        val rewritten = rewriteHls(text, finalUrl, "$baseUrl/proxy")
                        extra["Content-Type"] = "application/vnd.apple.mpegurl"
                        sendBytes(out, status, statusMsg, rewritten.toByteArray(Charsets.UTF_8), extra)
                    } else {
                        extra["Content-Type"] = if (contentType.isNotEmpty()) contentType else "text/plain; charset=utf-8"
                        sendBytes(out, status, statusMsg, limited.bytes, extra)
                    }
                    return
                }
                if (contentType.isNotEmpty()) extra["Content-Type"] = contentType
                extra["Transfer-Encoding"] = "chunked"
                writeResponseHead(out, status, statusMsg, extra)
                out.write("${limited.bytes.size.toString(16)}\r\n".toByteArray(Charsets.US_ASCII))
                out.write(limited.bytes)
                out.write("\r\n".toByteArray(Charsets.US_ASCII))
                out.flush()
                val buf = ByteArray(COPY_BUFFER_BYTES)
                BufferedInputStream(upstream.inputStream, 64 * 1024).use { src ->
                    while (true) {
                        val n = src.read(buf)
                        if (n < 0) break
                        if (n > 0) {
                            out.write("${n.toString(16)}\r\n".toByteArray(Charsets.US_ASCII))
                            out.write(buf, 0, n)
                            out.write("\r\n".toByteArray(Charsets.US_ASCII))
                            out.flush()
                        }
                    }
                }
                out.write("0\r\n\r\n".toByteArray(Charsets.US_ASCII))
                out.flush()
                return
            }

            if (contentType.isNotEmpty()) extra["Content-Type"] = contentType
            val bodyStream: InputStream? = if (status < 400) {
                try { upstream.inputStream } catch (_: IOException) { null }
            } else {
                upstream.errorStream
            }

            if (bodyStream == null) {
                extra["Content-Length"] = "0"
                writeResponseHead(out, status, statusMsg, extra)
                out.flush()
                return
            }

            val buf = ByteArray(COPY_BUFFER_BYTES)
            if (contentLength >= 0L) {
                extra["Content-Length"] = contentLength.toString()
                writeResponseHead(out, status, statusMsg, extra)
                out.flush()
                BufferedInputStream(bodyStream, 64 * 1024).use { src ->
                    while (true) {
                        val n = src.read(buf)
                        if (n < 0) break
                        if (n > 0) {
                            out.write(buf, 0, n)
                            out.flush()
                        }
                    }
                }
            } else {
                extra["Transfer-Encoding"] = "chunked"
                writeResponseHead(out, status, statusMsg, extra)
                out.flush()
                BufferedInputStream(bodyStream, 64 * 1024).use { src ->
                    while (true) {
                        val n = src.read(buf)
                        if (n < 0) break
                        if (n > 0) {
                            out.write("${n.toString(16)}\r\n".toByteArray(Charsets.US_ASCII))
                            out.write(buf, 0, n)
                            out.write("\r\n".toByteArray(Charsets.US_ASCII))
                            out.flush()
                        }
                    }
                }
                out.write("0\r\n\r\n".toByteArray(Charsets.US_ASCII))
                out.flush()
            }
        } catch (_: Exception) {
            // Client closed or upstream dropped mid-stream; cleanup runs in finally.
        } finally {
            conn?.let { activeConns.remove(it); try { it.disconnect() } catch (_: Exception) {} }
            activeSockets.remove(client)
            try { client.close() } catch (_: IOException) {}
        }
    }

    private data class UpstreamResult(val conn: HttpURLConnection, val finalUrl: String, val status: Int)

    private fun openFollowingRedirects(start: URL, ua: String, rangeHeader: String?, method: String = "GET"): UpstreamResult {
        var current = start
        for (hop in 0 until MAX_REDIRECTS) {
            val c = (current.openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                requestMethod = method
                setRequestProperty("Accept", "*/*")
                setRequestProperty("User-Agent", ua)
                setRequestProperty("Connection", "close")
                if (!rangeHeader.isNullOrEmpty()) setRequestProperty("Range", rangeHeader)
            }
            try {
                val status = c.responseCode
                val location = c.getHeaderField("Location")
                if (status in REDIRECTS && !location.isNullOrBlank()) {
                    c.disconnect()
                    val next = URL(current, location)
                    if (next.protocol != "http" && next.protocol != "https") {
                        throw IOException("Unsupported redirect protocol: ${next.protocol}")
                    }
                    current = next
                    continue
                }
                return UpstreamResult(c, current.toString(), status)
            } catch (err: Exception) {
                c.disconnect()
                throw err
            }
        }
        throw IOException("too many redirects")
    }

    private fun rewriteHls(text: String, base: String, proxyBase: String): String {
        val baseUrlObj = URL(base)
        fun wrap(rawUri: String): String {
            val resolved = try { URL(baseUrlObj, rawUri).toString() } catch (_: Exception) { rawUri }
            val encoded = URLEncoder.encode(resolved, "UTF-8").replace("+", "%20")
            return "$proxyBase?url=$encoded"
        }
        return text.split(Regex("\\r?\\n")).joinToString("\n") { line ->
            val t = line.trim()
            if (t.isEmpty()) line
            else if (t.startsWith("#")) URI_ATTR_RE.replace(line) { m -> "URI=\"${wrap(m.groupValues[1])}\"" }
            else wrap(t)
        }
    }

    private fun readHeaders(input: InputStream): String? {
        val baos = ByteArrayOutputStream()
        var state = 0
        while (baos.size() < MAX_HEADER_BYTES) {
            val b = input.read()
            if (b < 0) return null
            baos.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> return baos.toString("ISO-8859-1")
                b == '\r'.code -> 1
                else -> 0
            }
        }
        return null
    }

    private fun corsHeaders(kind: String = "android-tv"): LinkedHashMap<String, String> = linkedMapOf(
        "Access-Control-Allow-Origin" to "*",
        "Access-Control-Allow-Headers" to "range, content-type, authorization",
        "Access-Control-Allow-Methods" to "GET, PUT, POST, DELETE, OPTIONS",
        "Access-Control-Expose-Headers" to "content-length, content-range, content-type, x-final-url, x-proxy-kind, x-proxy-upstream, x-proxy-error",
        "Access-Control-Allow-Private-Network" to "true",
        "x-proxy-kind" to kind,
    )

    private fun writeResponseHead(out: BufferedOutputStream, status: Int, msg: String, extra: Map<String, String>) {
        val headers = corsHeaders()
        for ((k, v) in extra) headers[k] = v
        headers["Connection"] = "close"
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(msg).append("\r\n")
        for ((k, v) in headers) {
            val clean = v.replace("\r", "").replace("\n", "")
            sb.append(k).append(": ").append(clean).append("\r\n")
        }
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
    }

    private fun sendEmpty(out: BufferedOutputStream, status: Int, msg: String) {
        writeResponseHead(out, status, msg, emptyMap())
        out.flush()
    }

    private fun sendText(
        out: BufferedOutputStream,
        status: Int,
        msg: String,
        body: String,
        extra: Map<String, String> = emptyMap(),
    ) {
        val headers = linkedMapOf("Content-Type" to "text/plain; charset=utf-8")
        headers.putAll(extra)
        sendBytes(out, status, msg, body.toByteArray(Charsets.UTF_8), headers)
    }

    private fun sendBytes(
        out: BufferedOutputStream,
        status: Int,
        msg: String,
        bytes: ByteArray,
        extra: Map<String, String>,
    ) {
        val headers = LinkedHashMap<String, String>(extra)
        headers["Content-Length"] = bytes.size.toString()
        writeResponseHead(out, status, msg, headers)
        out.write(bytes)
        out.flush()
    }

    private fun reasonPhrase(raw: String?, status: Int): String {
        val clean = raw?.trim()?.replace("\r", "")?.replace("\n", "")
        if (!clean.isNullOrEmpty()) return clean
        return when (status) {
            200 -> "OK"
            204 -> "No Content"
            206 -> "Partial Content"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            502 -> "Bad Gateway"
            else -> "Status"
        }
    }
}
