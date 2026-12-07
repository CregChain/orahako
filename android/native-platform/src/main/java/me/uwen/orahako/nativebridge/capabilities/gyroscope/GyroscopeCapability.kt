package me.uwen.orahako.nativebridge.capabilities.gyroscope

import me.uwen.orahako.nativebridge.NativeCapability
import me.uwen.orahako.nativebridge.NativeCapabilityBinding
import me.uwen.orahako.nativebridge.NativeCapabilityHost
import me.uwen.orahako.nativebridge.NativeInvokeResult

/**
 * Permission-free Android gyroscope streaming capability (`native.gyroscope@1`).
 *
 * Callers hold a registry lease via `acquire` while streaming so sensor
 * registration is guaranteed to be released when the consumer unsubscribes or
 * the WebView bridge is destroyed.
 */
class GyroscopeCapability internal constructor(
    private val host: NativeCapabilityHost,
    override val config: Map<String, Any?>,
    private val sourceFactory: () -> GyroscopeSource,
) : NativeCapability {

    constructor(host: NativeCapabilityHost, config: Map<String, Any?>) : this(
        host,
        config,
        { AndroidGyroscopeSource(host.context) },
    )

    override val id: String = ID
    override val version: Int = VERSION
    override val methods: Set<String> = setOf(METHOD_GET_CAPABILITIES, METHOD_START, METHOD_STOP)

    private val minIntervalMs: Long = (config["minIntervalMs"] as? Number)
        ?.toLong()
        ?.coerceIn(HARD_MIN_INTERVAL_MS, HARD_MAX_INTERVAL_MS)
        ?: DEFAULT_MIN_INTERVAL_MS

    private val maxIntervalMs: Long = (config["maxIntervalMs"] as? Number)
        ?.toLong()
        ?.coerceIn(minIntervalMs, HARD_MAX_INTERVAL_MS)
        ?: DEFAULT_MAX_INTERVAL_MS.coerceAtLeast(minIntervalMs)

    private val defaultIntervalMs: Long = (config["defaultIntervalMs"] as? Number)
        ?.toLong()
        ?.coerceIn(minIntervalMs, maxIntervalMs)
        ?: DEFAULT_INTERVAL_MS.coerceIn(minIntervalMs, maxIntervalMs)

    override fun bind(): NativeCapabilityBinding = Binding(sourceFactory())

    private inner class Binding(
        private val source: GyroscopeSource,
    ) : NativeCapabilityBinding {

        private val lock = Any()
        private var activeStream: GyroscopeStream? = null
        private var activeToken: Long = 0L
        private var released: Boolean = false

        override fun invoke(
            method: String,
            payload: Map<String, Any?>,
            result: NativeInvokeResult,
        ) {
            when (method) {
                METHOD_GET_CAPABILITIES -> result.resolve(source.info().toCapabilitiesJson())
                METHOD_START -> start(payload, result)
                METHOD_STOP -> stop(result)
            }
        }

        override fun release() {
            val stream = synchronized(lock) {
                released = true
                activeToken += 1L
                activeStream.also { activeStream = null }
            }
            stream?.stop()
        }

        private fun start(payload: Map<String, Any?>, result: NativeInvokeResult) {
            val requestedInterval = parseIntervalMs(payload)
            val intervalMs = requestedInterval.coerceIn(minIntervalMs, maxIntervalMs)

            val previousStream: GyroscopeStream?
            val token: Long
            synchronized(lock) {
                if (released) {
                    result.reject("Gyroscope binding has been released")
                    return
                }
                previousStream = activeStream
                activeStream = null
                activeToken += 1L
                token = activeToken
            }
            previousStream?.stop()

            val started = source.start(intervalMs) { reading ->
                val shouldEmit = synchronized(lock) { !released && activeToken == token }
                if (shouldEmit) {
                    host.emit(ID, EVENT_READING, reading.toReadingJson())
                }
            }
            if (started == null) {
                result.reject("Gyroscope sensor is unavailable")
                return
            }

            val stopImmediately = synchronized(lock) {
                if (released || activeToken != token) {
                    true
                } else {
                    activeStream = started
                    false
                }
            }
            if (stopImmediately) {
                started.stop()
                result.reject("Gyroscope start was superseded or released")
                return
            }

            result.resolve(
                mapOf(
                    "active" to true,
                    "intervalMs" to intervalMs,
                ),
            )
        }

        private fun stop(result: NativeInvokeResult) {
            val stream = synchronized(lock) {
                activeToken += 1L
                activeStream.also { activeStream = null }
            }
            stream?.stop()
            result.resolve(mapOf("active" to false))
        }

        private fun parseIntervalMs(payload: Map<String, Any?>): Long {
            val raw = payload["intervalMs"] ?: return defaultIntervalMs
            val number = raw as? Number
                ?: throw IllegalArgumentException("intervalMs must be a positive number")
            val value = number.toDouble()
            if (!value.isFinite() || value <= 0.0) {
                throw IllegalArgumentException("intervalMs must be a positive number")
            }
            return value.toLong().coerceAtLeast(1L)
        }
    }

    companion object {
        const val ID = "native.gyroscope"
        const val VERSION = 1
        const val METHOD_GET_CAPABILITIES = "getCapabilities"
        const val METHOD_START = "start"
        const val METHOD_STOP = "stop"
        const val EVENT_READING = "reading"

        private const val HARD_MIN_INTERVAL_MS = 10L
        private const val HARD_MAX_INTERVAL_MS = 10_000L
        private const val DEFAULT_MIN_INTERVAL_MS = 16L
        private const val DEFAULT_MAX_INTERVAL_MS = 1_000L
        private const val DEFAULT_INTERVAL_MS = 20L
    }
}
