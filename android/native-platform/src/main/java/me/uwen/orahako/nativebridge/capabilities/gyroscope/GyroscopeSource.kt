package me.uwen.orahako.nativebridge.capabilities.gyroscope

/**
 * Hardware metadata reported by Android's default gyroscope sensor.
 */
internal data class GyroscopeInfo(
    val available: Boolean,
    val name: String? = null,
    val vendor: String? = null,
    val maxRange: Double? = null,
    val resolution: Double? = null,
    val minDelayUs: Int? = null,
    val maxDelayUs: Int? = null,
)

/**
 * Single angular velocity sample in radians per second around the device axes.
 */
internal data class GyroscopeReading(
    val x: Double,
    val y: Double,
    val z: Double,
    val timestampMillis: Long = System.currentTimeMillis(),
)

/** Active gyroscope listener handle; [stop] is idempotent. */
internal interface GyroscopeStream {
    fun stop()
}

/**
 * Platform seam around Android [android.hardware.SensorManager] for
 * `Sensor.TYPE_GYROSCOPE`. Keeps framework calls out of local JVM unit tests.
 */
internal interface GyroscopeSource {
    fun info(): GyroscopeInfo

    /**
     * Starts streaming angular velocity readings at roughly [intervalMs].
     * Returns null when the device lacks a gyroscope or registration fails.
     */
    fun start(intervalMs: Long, onReading: (GyroscopeReading) -> Unit): GyroscopeStream?
}

internal fun GyroscopeInfo.toCapabilitiesJson(): Map<String, Any?> = buildMap {
    put("available", available)
    if (name != null) put("name", name)
    if (vendor != null) put("vendor", vendor)
    if (maxRange != null) put("maxRange", maxRange)
    if (resolution != null) put("resolution", resolution)
    if (minDelayUs != null) put("minDelayUs", minDelayUs)
    if (maxDelayUs != null) put("maxDelayUs", maxDelayUs)
}

internal fun GyroscopeReading.toReadingJson(): Map<String, Any?> = mapOf(
    "x" to x,
    "y" to y,
    "z" to z,
    "timestamp" to timestampMillis,
)
