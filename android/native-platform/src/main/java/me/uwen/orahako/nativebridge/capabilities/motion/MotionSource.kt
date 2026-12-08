package me.uwen.orahako.nativebridge.capabilities.motion

/**
 * Supported permission-free Android motion sensor channels exposed by `native.motion@1`.
 */
internal enum class MotionSensorType(val wireName: String) {
    GYROSCOPE("gyroscope"),
    ACCELEROMETER("accelerometer"),
    GAME_ROTATION_VECTOR("gameRotationVector");

    companion object {
        private val byWireName = entries.associateBy { it.wireName }

        fun fromWireName(name: String): MotionSensorType? = byWireName[name]
    }
}

/**
 * Hardware availability snapshot reported by Android's [android.hardware.SensorManager].
 */
internal data class MotionHardwareCapabilities(
    val hasGyroscope: Boolean,
    val hasAccelerometer: Boolean,
    val hasGameRotationVector: Boolean,
) {
    fun supports(sensor: MotionSensorType): Boolean = when (sensor) {
        MotionSensorType.GYROSCOPE -> hasGyroscope
        MotionSensorType.ACCELEROMETER -> hasAccelerometer
        MotionSensorType.GAME_ROTATION_VECTOR -> hasGameRotationVector
    }
}

/**
 * Normalized motion sensor sample with a monotonic millisecond timestamp.
 */
internal sealed class MotionSample {
    abstract val sensor: MotionSensorType
    abstract val timestampMs: Long

    data class Gyroscope(
        val x: Double,
        val y: Double,
        val z: Double,
        override val timestampMs: Long,
    ) : MotionSample() {
        override val sensor: MotionSensorType = MotionSensorType.GYROSCOPE
    }

    data class Accelerometer(
        val x: Double,
        val y: Double,
        val z: Double,
        override val timestampMs: Long,
    ) : MotionSample() {
        override val sensor: MotionSensorType = MotionSensorType.ACCELEROMETER
    }

    data class GameRotationVector(
        val x: Double,
        val y: Double,
        val z: Double,
        val w: Double,
        val azimuth: Double,
        val pitch: Double,
        val roll: Double,
        override val timestampMs: Long,
    ) : MotionSample() {
        override val sensor: MotionSensorType = MotionSensorType.GAME_ROTATION_VECTOR
    }
}

/** Active multi-sensor listener handle; [stop] is idempotent. */
internal interface MotionStream {
    val activeSensors: List<MotionSensorType>
    fun stop()
}

/**
 * Platform seam around Android [android.hardware.SensorManager].
 * Keeps Android framework calls out of local JVM unit tests.
 */
internal interface MotionSource {
    fun capabilities(): MotionHardwareCapabilities

    /**
     * Starts streaming readings for the requested [sensors] at roughly [intervalMs].
     * Returns null when none of the requested sensors are available or registration fails.
     */
    fun start(
        sensors: List<MotionSensorType>,
        intervalMs: Long,
        onSample: (MotionSample) -> Unit,
    ): MotionStream?
}

internal fun MotionSample.toSampleJson(): Map<String, Any?> = when (this) {
    is MotionSample.Gyroscope -> mapOf(
        "sensor" to sensor.wireName,
        "x" to x,
        "y" to y,
        "z" to z,
        "timestamp" to timestampMs,
    )
    is MotionSample.Accelerometer -> mapOf(
        "sensor" to sensor.wireName,
        "x" to x,
        "y" to y,
        "z" to z,
        "timestamp" to timestampMs,
    )
    is MotionSample.GameRotationVector -> mapOf(
        "sensor" to sensor.wireName,
        "x" to x,
        "y" to y,
        "z" to z,
        "w" to w,
        "azimuth" to azimuth,
        "pitch" to pitch,
        "roll" to roll,
        "timestamp" to timestampMs,
    )
}
