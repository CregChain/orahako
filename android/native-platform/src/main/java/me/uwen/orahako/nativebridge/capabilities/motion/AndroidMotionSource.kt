package me.uwen.orahako.nativebridge.capabilities.motion

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import java.util.EnumMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android motion sensor access backed by [SensorManager].
 *
 * Sampling periods stay strictly above Android 12's 200 Hz high-rate boundary
 * (`>= 16 ms`) so reading motion sensors requires no runtime permission.
 */
internal class AndroidMotionSource(context: Context) : MotionSource {

    private val sensorManager: SensorManager? =
        context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager

    private fun androidSensorType(type: MotionSensorType): Int = when (type) {
        MotionSensorType.GYROSCOPE -> Sensor.TYPE_GYROSCOPE
        MotionSensorType.ACCELEROMETER -> Sensor.TYPE_ACCELEROMETER
        MotionSensorType.GAME_ROTATION_VECTOR -> Sensor.TYPE_GAME_ROTATION_VECTOR
    }

    private fun defaultSensor(type: MotionSensorType): Sensor? =
        sensorManager?.getDefaultSensor(androidSensorType(type))

    override fun capabilities(): MotionHardwareCapabilities = MotionHardwareCapabilities(
        hasGyroscope = defaultSensor(MotionSensorType.GYROSCOPE) != null,
        hasAccelerometer = defaultSensor(MotionSensorType.ACCELEROMETER) != null,
        hasGameRotationVector = defaultSensor(MotionSensorType.GAME_ROTATION_VECTOR) != null,
    )

    override fun start(
        sensors: List<MotionSensorType>,
        intervalMs: Long,
        onSample: (MotionSample) -> Unit,
    ): MotionStream? {
        val manager = sensorManager ?: return null
        if (sensors.isEmpty()) return null

        val stopped = AtomicBoolean(false)
        // Allow small hardware delivery jitter without overshooting the requested rate.
        val minGapNs = (intervalMs * 900_000L).coerceAtLeast(0L)
        val lastTimestampBySensor = EnumMap<MotionSensorType, Long>(MotionSensorType::class.java)
        val quaternion = FloatArray(4)
        val rotationMatrix = FloatArray(9)
        val orientation = FloatArray(3)

        val listener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                if (stopped.get()) return
                val channel = when (event.sensor.type) {
                    Sensor.TYPE_GYROSCOPE -> MotionSensorType.GYROSCOPE
                    Sensor.TYPE_ACCELEROMETER -> MotionSensorType.ACCELEROMETER
                    Sensor.TYPE_GAME_ROTATION_VECTOR -> MotionSensorType.GAME_ROTATION_VECTOR
                    else -> return
                }
                val sensorTimestampNs = event.timestamp
                val previousNs = lastTimestampBySensor[channel]
                if (previousNs != null && sensorTimestampNs - previousNs < minGapNs) {
                    return
                }
                val timestampMs = sensorTimestampNs / 1_000_000L
                val sample = when (channel) {
                    MotionSensorType.GYROSCOPE -> {
                        if (event.values.size < 3) return
                        MotionSample.Gyroscope(
                            x = event.values[0].toDouble(),
                            y = event.values[1].toDouble(),
                            z = event.values[2].toDouble(),
                            timestampMs = timestampMs,
                        )
                    }
                    MotionSensorType.ACCELEROMETER -> {
                        if (event.values.size < 3) return
                        MotionSample.Accelerometer(
                            x = event.values[0].toDouble(),
                            y = event.values[1].toDouble(),
                            z = event.values[2].toDouble(),
                            timestampMs = timestampMs,
                        )
                    }
                    MotionSensorType.GAME_ROTATION_VECTOR -> {
                        if (event.values.size < 3) return
                        SensorManager.getQuaternionFromVector(quaternion, event.values)
                        SensorManager.getRotationMatrixFromVector(rotationMatrix, event.values)
                        SensorManager.getOrientation(rotationMatrix, orientation)
                        MotionSample.GameRotationVector(
                            x = quaternion[1].toDouble(),
                            y = quaternion[2].toDouble(),
                            z = quaternion[3].toDouble(),
                            w = quaternion[0].toDouble(),
                            azimuth = orientation[0].toDouble(),
                            pitch = orientation[1].toDouble(),
                            roll = orientation[2].toDouble(),
                            timestampMs = timestampMs,
                        )
                    }
                }
                lastTimestampBySensor[channel] = sensorTimestampNs
                onSample(sample)
            }

            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
        }

        val samplingPeriodUs = (intervalMs * 1_000L)
            .coerceIn(HARD_MIN_SAMPLING_PERIOD_US.toLong(), Int.MAX_VALUE.toLong())
            .toInt()

        val activeSensors = ArrayList<MotionSensorType>(sensors.size)
        for (sensorType in sensors) {
            val hardwareSensor = defaultSensor(sensorType) ?: continue
            val registered = try {
                manager.registerListener(listener, hardwareSensor, samplingPeriodUs)
            } catch (_: Exception) {
                false
            }
            if (registered) {
                activeSensors.add(sensorType)
            }
        }

        if (activeSensors.isEmpty()) {
            try {
                manager.unregisterListener(listener)
            } catch (_: Exception) {
                // Nothing was registered.
            }
            return null
        }

        return object : MotionStream {
            override val activeSensors: List<MotionSensorType> = activeSensors.toList()

            override fun stop() {
                if (!stopped.compareAndSet(false, true)) return
                try {
                    manager.unregisterListener(listener)
                } catch (_: Exception) {
                    // Sensor service already detached; nothing left to release.
                }
            }
        }
    }

    companion object {
        // Strictly above Android 12's 200 Hz (5000 us) HIGH_SAMPLING_RATE_SENSORS boundary.
        private const val HARD_MIN_SAMPLING_PERIOD_US = 16_000
    }
}
