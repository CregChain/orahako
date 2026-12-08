package me.uwen.orahako.nativebridge.capabilities.motion

import me.uwen.orahako.nativebridge.NativeCapability
import me.uwen.orahako.nativebridge.NativeCapabilityBinding
import me.uwen.orahako.nativebridge.NativeCapabilityHost
import me.uwen.orahako.nativebridge.NativeInvokeResult
import me.uwen.orahako.nativebridge.NativeLifecycleAwareBinding

/**
 * Permission-free Android motion sensor streaming capability (`native.motion@1`).
 *
 * Supports gyroscope (`TYPE_GYROSCOPE`), accelerometer (`TYPE_ACCELEROMETER`),
 * and fused orientation (`TYPE_GAME_ROTATION_VECTOR`). Sampling stays strictly
 * below Android 12's 200 Hz permission boundary and automatically pauses while
 * the host Activity is in the background.
 */
class MotionCapability internal constructor(
    private val host: NativeCapabilityHost,
    override val config: Map<String, Any?>,
    private val sourceFactory: () -> MotionSource,
) : NativeCapability {

    constructor(host: NativeCapabilityHost, config: Map<String, Any?>) : this(
        host,
        config,
        { AndroidMotionSource(host.context) },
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
        private val source: MotionSource,
    ) : NativeCapabilityBinding, NativeLifecycleAwareBinding {

        private val lock = Any()
        private var activeStream: MotionStream? = null
        private var activeToken: Long = 0L
        private var released: Boolean = false
        private var paused: Boolean = false
        private var desiredActive: Boolean = false
        private var desiredSensors: List<MotionSensorType> = emptyList()
        private var desiredIntervalMs: Long = defaultIntervalMs

        override fun invoke(
            method: String,
            payload: Map<String, Any?>,
            result: NativeInvokeResult,
        ) {
            when (method) {
                METHOD_GET_CAPABILITIES -> {
                    val hardware = source.capabilities()
                    result.resolve(
                        mapOf(
                            "hasGyroscope" to hardware.hasGyroscope,
                            "hasAccelerometer" to hardware.hasAccelerometer,
                            "hasGameRotationVector" to hardware.hasGameRotationVector,
                            "minIntervalMs" to minIntervalMs,
                            "maxIntervalMs" to maxIntervalMs,
                            "defaultIntervalMs" to defaultIntervalMs,
                        ),
                    )
                }
                METHOD_START -> start(payload, result)
                METHOD_STOP -> stop(result)
            }
        }

        override fun onPause() {
            val stream = synchronized(lock) {
                if (released || paused) return
                paused = true
                activeToken += 1L
                activeStream.also { activeStream = null }
            }
            stream?.stop()
        }

        override fun onResume() {
            val sensors: List<MotionSensorType>
            val intervalMs: Long
            val token: Long
            synchronized(lock) {
                if (released || !paused) return
                paused = false
                if (!desiredActive || desiredSensors.isEmpty()) return
                sensors = desiredSensors
                intervalMs = desiredIntervalMs
                activeToken += 1L
                token = activeToken
            }
            startHardwareStream(sensors, intervalMs, token)
        }

        override fun release() {
            val stream = synchronized(lock) {
                released = true
                desiredActive = false
                desiredSensors = emptyList()
                activeToken += 1L
                activeStream.also { activeStream = null }
            }
            stream?.stop()
        }

        private fun start(payload: Map<String, Any?>, result: NativeInvokeResult) {
            val requestedSensors = parseSensors(payload)
            val intervalMs = parseIntervalMs(payload).coerceIn(minIntervalMs, maxIntervalMs)

            val previousStream: MotionStream?
            val token: Long
            val isPaused: Boolean
            synchronized(lock) {
                if (released) {
                    result.reject("Motion binding has been released")
                    return
                }
                previousStream = activeStream
                activeStream = null
                desiredActive = true
                desiredSensors = requestedSensors
                desiredIntervalMs = intervalMs
                activeToken += 1L
                token = activeToken
                isPaused = paused
            }
            previousStream?.stop()

            if (isPaused) {
                val hardware = source.capabilities()
                val available = requestedSensors.filter { hardware.supports(it) }
                if (available.isEmpty()) {
                    synchronized(lock) {
                        if (activeToken == token) {
                            desiredActive = false
                            desiredSensors = emptyList()
                        }
                    }
                    result.reject("Requested motion sensors are unavailable")
                    return
                }
                result.resolve(
                    mapOf(
                        "active" to false,
                        "paused" to true,
                        "intervalMs" to intervalMs,
                        "sensors" to available.map { it.wireName },
                    ),
                )
                return
            }

            val started = startHardwareStream(requestedSensors, intervalMs, token)
            if (started == null) {
                val superseded = synchronized(lock) { released || paused || activeToken != token }
                if (superseded) {
                    result.reject("Motion start was superseded, paused, or released")
                } else {
                    synchronized(lock) {
                        if (activeToken == token) {
                            desiredActive = false
                            desiredSensors = emptyList()
                        }
                    }
                    result.reject("Requested motion sensors are unavailable")
                }
                return
            }

            result.resolve(
                mapOf(
                    "active" to true,
                    "paused" to false,
                    "intervalMs" to intervalMs,
                    "sensors" to started.activeSensors.map { it.wireName },
                ),
            )
        }

        private fun startHardwareStream(
            sensors: List<MotionSensorType>,
            intervalMs: Long,
            token: Long,
        ): MotionStream? {
            val started = source.start(sensors, intervalMs) { sample ->
                val shouldEmit = synchronized(lock) { !released && !paused && activeToken == token }
                if (shouldEmit) {
                    host.emit(ID, EVENT_SAMPLE, sample.toSampleJson())
                }
            } ?: return null

            val stopImmediately = synchronized(lock) {
                if (released || paused || activeToken != token) {
                    true
                } else {
                    activeStream = started
                    false
                }
            }
            if (stopImmediately) {
                started.stop()
                return null
            }
            return started
        }

        private fun stop(result: NativeInvokeResult) {
            val stream = synchronized(lock) {
                desiredActive = false
                desiredSensors = emptyList()
                activeToken += 1L
                activeStream.also { activeStream = null }
            }
            stream?.stop()
            result.resolve(mapOf("active" to false))
        }

        private fun parseSensors(payload: Map<String, Any?>): List<MotionSensorType> {
            val raw = payload["sensors"] ?: return listOf(MotionSensorType.GYROSCOPE)
            val items = raw as? List<*>
                ?: throw IllegalArgumentException("sensors must be a non-empty list of sensor names")
            if (items.isEmpty()) {
                throw IllegalArgumentException("sensors must be a non-empty list of sensor names")
            }
            val parsed = LinkedHashSet<MotionSensorType>(items.size)
            for (item in items) {
                val name = item as? String
                    ?: throw IllegalArgumentException("Unknown motion sensor: $item")
                val sensor = MotionSensorType.fromWireName(name)
                    ?: throw IllegalArgumentException("Unknown motion sensor: $name")
                parsed.add(sensor)
            }
            return parsed.toList()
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
        const val ID = "native.motion"
        const val VERSION = 1
        const val METHOD_GET_CAPABILITIES = "getCapabilities"
        const val METHOD_START = "start"
        const val METHOD_STOP = "stop"
        const val EVENT_SAMPLE = "sample"

        private const val HARD_MIN_INTERVAL_MS = 16L
        private const val HARD_MAX_INTERVAL_MS = 10_000L
        private const val DEFAULT_MIN_INTERVAL_MS = 16L
        private const val DEFAULT_MAX_INTERVAL_MS = 1_000L
        private const val DEFAULT_INTERVAL_MS = 20L
    }
}
