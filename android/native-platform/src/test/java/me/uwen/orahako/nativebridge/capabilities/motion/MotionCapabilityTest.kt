package me.uwen.orahako.nativebridge.capabilities.motion

import android.app.Activity
import android.content.Context
import me.uwen.orahako.nativebridge.NativeCapabilityHost
import me.uwen.orahako.nativebridge.NativeCapabilityRegistry
import me.uwen.orahako.nativebridge.NativeInvokeResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MotionCapabilityTest {

    private data class EmittedEvent(
        val capabilityId: String,
        val event: String,
        val data: Map<String, Any?>,
    )

    private class FakeHost : NativeCapabilityHost {
        val events = mutableListOf<EmittedEvent>()

        override val context: Context
            get() = error("motion tests must not read the Android context")
        override val activity: Activity?
            get() = null

        override fun hasPermission(permission: String): Boolean =
            error("motion capability must not request runtime permissions")

        override fun requestPermissions(
            permissions: Array<String>,
            onResult: (Boolean) -> Unit,
        ) = error("motion capability must not request runtime permissions")

        override fun runOnUiThread(action: () -> Unit) = action()

        override fun evaluateJavascript(script: String) = Unit

        override fun setServerBasePath(path: String?) = Unit

        override fun emit(capabilityId: String, event: String, data: Map<String, Any?>) {
            events += EmittedEvent(capabilityId, event, data)
        }
    }

    private class FakeStream(
        override val activeSensors: List<MotionSensorType>,
        val intervalMs: Long,
        private val onSample: (MotionSample) -> Unit,
    ) : MotionStream {
        var stopped = 0

        fun deliver(sample: MotionSample) = onSample(sample)

        override fun stop() {
            stopped += 1
        }
    }

    private class FakeSource(
        private val hardware: MotionHardwareCapabilities = MotionHardwareCapabilities(
            hasGyroscope = true,
            hasAccelerometer = true,
            hasGameRotationVector = true,
        ),
        private val failStart: Boolean = false,
    ) : MotionSource {
        val streams = mutableListOf<FakeStream>()

        override fun capabilities(): MotionHardwareCapabilities = hardware

        override fun start(
            sensors: List<MotionSensorType>,
            intervalMs: Long,
            onSample: (MotionSample) -> Unit,
        ): MotionStream? {
            if (failStart) return null
            val supported = sensors.filter { hardware.supports(it) }
            if (supported.isEmpty()) return null
            return FakeStream(supported, intervalMs, onSample).also { streams += it }
        }
    }

    private class RecordingResult : NativeInvokeResult {
        var value: Any? = null
        var failure: String? = null

        override fun resolve(value: Any?) {
            this.value = value
        }

        override fun reject(message: String, cause: Throwable?) {
            failure = message
        }
    }

    private fun invoke(
        registry: NativeCapabilityRegistry,
        method: String,
        payload: Map<String, Any?> = emptyMap(),
    ): RecordingResult {
        val result = RecordingResult()
        registry.invoke(MotionCapability.ID, method, payload, result)
        return result
    }

    @Test
    fun getCapabilitiesReportsHardwareSupportAndIntervalBounds() {
        val registry = NativeCapabilityRegistry(
            listOf(
                MotionCapability(
                    FakeHost(),
                    mapOf("defaultIntervalMs" to 25, "minIntervalMs" to 16, "maxIntervalMs" to 500),
                ) {
                    FakeSource(
                        MotionHardwareCapabilities(
                            hasGyroscope = true,
                            hasAccelerometer = true,
                            hasGameRotationVector = false,
                        ),
                    )
                },
            ),
        )

        val result = invoke(registry, MotionCapability.METHOD_GET_CAPABILITIES)
        assertNull(result.failure)
        assertEquals(
            mapOf(
                "hasGyroscope" to true,
                "hasAccelerometer" to true,
                "hasGameRotationVector" to false,
                "minIntervalMs" to 16L,
                "maxIntervalMs" to 500L,
                "defaultIntervalMs" to 25L,
            ),
            result.value,
        )
    }

    @Test
    fun streamsMultiSensorSamplesClampsIntervalAndStopsOnRelease() {
        val host = FakeHost()
        val source = FakeSource()
        val registry = NativeCapabilityRegistry(
            listOf(
                MotionCapability(
                    host,
                    mapOf("defaultIntervalMs" to 25, "minIntervalMs" to 16, "maxIntervalMs" to 500),
                ) { source },
            ),
        )

        val lease = registry.acquire(MotionCapability.ID)
        val started = invoke(
            registry,
            MotionCapability.METHOD_START,
            mapOf(
                "sensors" to listOf("gyroscope", "gameRotationVector"),
                "intervalMs" to 5,
            ),
        )
        assertNull(started.failure)
        assertEquals(
            mapOf(
                "active" to true,
                "paused" to false,
                "intervalMs" to 16L,
                "sensors" to listOf("gyroscope", "gameRotationVector"),
            ),
            started.value,
        )
        assertEquals(1, source.streams.size)
        assertEquals(16L, source.streams[0].intervalMs)

        source.streams[0].deliver(MotionSample.Gyroscope(0.1, -0.2, 0.3, 100L))
        source.streams[0].deliver(
            MotionSample.GameRotationVector(
                x = 0.0,
                y = 0.1,
                z = 0.0,
                w = 0.995,
                azimuth = 0.0,
                pitch = 0.2,
                roll = -0.1,
                timestampMs = 116L,
            ),
        )

        assertEquals(2, host.events.size)
        assertEquals(
            EmittedEvent(
                capabilityId = "native.motion",
                event = "sample",
                data = mapOf(
                    "sensor" to "gyroscope",
                    "x" to 0.1,
                    "y" to -0.2,
                    "z" to 0.3,
                    "timestamp" to 100L,
                ),
            ),
            host.events[0],
        )
        assertEquals("gameRotationVector", host.events[1].data["sensor"])
        assertEquals(0.2, host.events[1].data["pitch"])
        assertEquals(-0.1, host.events[1].data["roll"])

        // Reconfiguring replaces the previous stream and ignores stale callbacks from it.
        val updated = invoke(
            registry,
            MotionCapability.METHOD_START,
            mapOf("sensors" to listOf("accelerometer"), "intervalMs" to 100),
        )
        assertNull(updated.failure)
        assertEquals(2, source.streams.size)
        assertEquals(1, source.streams[0].stopped)

        source.streams[0].deliver(MotionSample.Gyroscope(9.0, 9.0, 9.0, 120L))
        assertEquals(2, host.events.size)

        source.streams[1].deliver(MotionSample.Accelerometer(0.0, 9.8, 0.1, 200L))
        assertEquals(3, host.events.size)
        assertEquals("accelerometer", host.events[2].data["sensor"])

        assertTrue(registry.release(lease.token))
        assertEquals(1, source.streams[1].stopped)
        source.streams[1].deliver(MotionSample.Accelerometer(1.0, 2.0, 3.0, 300L))
        assertEquals(3, host.events.size)
    }

    @Test
    fun hostPauseUnregistersSensorAndResumeRestoresDesiredStream() {
        val host = FakeHost()
        val source = FakeSource()
        val registry = NativeCapabilityRegistry(
            listOf(MotionCapability(host, emptyMap()) { source }),
        )

        val lease = registry.acquire(MotionCapability.ID)
        val started = invoke(
            registry,
            MotionCapability.METHOD_START,
            mapOf("sensors" to listOf("gameRotationVector"), "intervalMs" to 33),
        )
        assertNull(started.failure)
        assertEquals(1, source.streams.size)

        // App moves to background -> sensor must unregister immediately and ignore late samples.
        registry.onPause()
        assertEquals(1, source.streams[0].stopped)
        source.streams[0].deliver(
            MotionSample.GameRotationVector(0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 500L),
        )
        assertEquals(0, host.events.size)

        // Starting while paused records desired state without touching hardware until resume.
        val pausedStart = invoke(
            registry,
            MotionCapability.METHOD_START,
            mapOf("sensors" to listOf("gyroscope"), "intervalMs" to 20),
        )
        assertNull(pausedStart.failure)
        assertEquals(
            mapOf(
                "active" to false,
                "paused" to true,
                "intervalMs" to 20L,
                "sensors" to listOf("gyroscope"),
            ),
            pausedStart.value,
        )
        assertEquals(1, source.streams.size)

        // App returns to foreground -> resumes with the latest desired sensors and interval.
        registry.onResume()
        assertEquals(2, source.streams.size)
        assertEquals(listOf(MotionSensorType.GYROSCOPE), source.streams[1].activeSensors)
        assertEquals(20L, source.streams[1].intervalMs)

        source.streams[1].deliver(MotionSample.Gyroscope(0.5, 0.0, 0.0, 600L))
        assertEquals(1, host.events.size)

        // Stopping clears desired state so a subsequent pause/resume cycle stays stopped.
        invoke(registry, MotionCapability.METHOD_STOP)
        assertEquals(1, source.streams[1].stopped)
        registry.onPause()
        registry.onResume()
        assertEquals(2, source.streams.size)

        registry.release(lease.token)
    }

    @Test
    fun rejectsInvalidArgumentsAndUnavailableSensors() {
        val source = FakeSource()
        val registry = NativeCapabilityRegistry(
            listOf(MotionCapability(FakeHost(), emptyMap()) { source }),
        )
        val lease = registry.acquire(MotionCapability.ID)

        val unknownSensor = invoke(
            registry,
            MotionCapability.METHOD_START,
            mapOf("sensors" to listOf("magnetometer")),
        )
        assertEquals(
            "Native capability invocation failed: Unknown motion sensor: magnetometer",
            unknownSensor.failure,
        )

        val emptySensors = invoke(
            registry,
            MotionCapability.METHOD_START,
            mapOf("sensors" to emptyList<String>()),
        )
        assertEquals(
            "Native capability invocation failed: sensors must be a non-empty list of sensor names",
            emptySensors.failure,
        )

        val badInterval = invoke(
            registry,
            MotionCapability.METHOD_START,
            mapOf("sensors" to listOf("gyroscope"), "intervalMs" to -10),
        )
        assertEquals(
            "Native capability invocation failed: intervalMs must be a positive number",
            badInterval.failure,
        )
        registry.release(lease.token)

        val unavailableRegistry = NativeCapabilityRegistry(
            listOf(
                MotionCapability(FakeHost(), emptyMap()) {
                    FakeSource(
                        MotionHardwareCapabilities(
                            hasGyroscope = false,
                            hasAccelerometer = false,
                            hasGameRotationVector = false,
                        ),
                    )
                },
            ),
        )
        val unavailable = invoke(
            unavailableRegistry,
            MotionCapability.METHOD_START,
            mapOf("sensors" to listOf("gyroscope")),
        )
        assertEquals("Requested motion sensors are unavailable", unavailable.failure)
    }
}
