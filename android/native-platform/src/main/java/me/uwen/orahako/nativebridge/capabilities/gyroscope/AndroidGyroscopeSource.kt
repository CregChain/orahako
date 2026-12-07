package me.uwen.orahako.nativebridge.capabilities.gyroscope

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android gyroscope access backed by [SensorManager] (`Sensor.TYPE_GYROSCOPE`).
 *
 * Sampling periods stay strictly above Android 12's 200 Hz high-rate boundary
 * (`>= 10 ms`) so reading angular velocity requires no runtime permission.
 */
internal class AndroidGyroscopeSource(context: Context) : GyroscopeSource {

    private val sensorManager: SensorManager? =
        context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager

    private fun defaultSensor(): Sensor? =
        sensorManager?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)

    override fun info(): GyroscopeInfo {
        val sensor = defaultSensor() ?: return GyroscopeInfo(available = false)
        return GyroscopeInfo(
            available = true,
            name = sensor.name,
            vendor = sensor.vendor,
            maxRange = sensor.maximumRange.toDouble(),
            resolution = sensor.resolution.toDouble(),
            minDelayUs = sensor.minDelay,
            maxDelayUs = sensor.maxDelay,
        )
    }

    override fun start(intervalMs: Long, onReading: (GyroscopeReading) -> Unit): GyroscopeStream? {
        val manager = sensorManager ?: return null
        val sensor = defaultSensor() ?: return null
        val stopped = AtomicBoolean(false)
        // Allow slight hardware delivery jitter without halving the effective rate.
        val minGapNs = (intervalMs * 850_000L).coerceAtLeast(0L)
        var lastSensorTimestampNs = Long.MIN_VALUE

        val listener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                if (stopped.get() || event.values.size < 3) return
                val sensorTimestampNs = event.timestamp
                if (
                    lastSensorTimestampNs != Long.MIN_VALUE &&
                    sensorTimestampNs - lastSensorTimestampNs < minGapNs
                ) {
                    return
                }
                lastSensorTimestampNs = sensorTimestampNs
                onReading(
                    GyroscopeReading(
                        x = event.values[0].toDouble(),
                        y = event.values[1].toDouble(),
                        z = event.values[2].toDouble(),
                        timestampMillis = System.currentTimeMillis(),
                    ),
                )
            }

            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
        }

        val samplingPeriodUs = (intervalMs * 1_000L)
            .coerceIn(1_000L, Int.MAX_VALUE.toLong())
            .toInt()
        val registered = try {
            manager.registerListener(listener, sensor, samplingPeriodUs)
        } catch (_: Exception) {
            false
        }
        if (!registered) return null

        return object : GyroscopeStream {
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
}
