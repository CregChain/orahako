package me.uwen.orahako.nativebridge.capabilities.gyroscope

import android.app.Activity
import android.content.Context
import me.uwen.orahako.nativebridge.NativeCapabilityHost
import me.uwen.orahako.nativebridge.NativeCapabilityRegistry
import me.uwen.orahako.nativebridge.NativeInvokeResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GyroscopeCapabilityTest {

    private data class EmittedEvent(
        val capabilityId: String,
        val event: String,
        val data: Map<String, Any?>,
    )

    private class FakeHost : NativeCapabilityHost {
        val events = mutableListOf<EmittedEvent>()

        override val context: Context
            get() = error("gyroscope tests must not read the Android context")
        override val activity: Activity?
            get() = null

        override fun hasPermission(permission: String): Boolean =
            error("gyroscope must not request runtime permissions")

        override fun requestPermissions(
            permissions: Array<String>,
            onResult: (Boolean) -> Unit,
        ) = error("gyroscope must not request runtime permissions")

        override fun runOnUiThread(action: () -> Unit) = action()

        override fun evaluateJavascript(script: String) = Unit

        override fun setServerBasePath(path: String?) = Unit

        override fun emit(capabilityId: String, event: String, data: Map<String, Any?>) {
            events += EmittedEvent(capabilityId, event, data)
        }
    }

    private class FakeStream(
        val intervalMs: Long,
        private val onReading: (GyroscopeReading) -> Unit,
    ) : GyroscopeStream {
        var stopped = 0

        fun deliver(reading: GyroscopeReading) = onReading(reading)

        override fun stop() {
            stopped += 1
        }
    }

    private class FakeSource(
        private val sensorInfo: GyroscopeInfo = GyroscopeInfo(
            available = true,
            name = "BMI260 Gyroscope",
            vendor = "Bosch",
            maxRange = 34.9,
            resolution = 0.001,
            minDelayUs = 2500,
            maxDelayUs = 200000,
        ),
        private val failStart: Boolean = false,
    ) : GyroscopeSource {
        val streams = mutableListOf<FakeStream>()

        override fun info(): GyroscopeInfo = sensorInfo

        override fun start(
            intervalMs: Long,
            onReading: (GyroscopeReading) -> Unit,
        ): GyroscopeStream? {
            if (failStart || !sensorInfo.available) return null
            return FakeStream(intervalMs, onReading).also { streams += it }
        }
    }

    private class RecordingResult : NativeInvokeResult {
        var value: Any? = null
        var failure: String? = null
        var settles = 0

        override fun resolve(value: Any?) {
            settles += 1
            this.value = value
        }

        override fun reject(message: String, cause: Throwable?) {
            settles += 1
            failure = message
        }
    }

    private fun invoke(
        registry: NativeCapabilityRegistry,
        method: String,
        payload: Map<String, Any?> = emptyMap(),
    ): RecordingResult {
        val result = RecordingResult()
        registry.invoke(GyroscopeCapability.ID, method, payload, result)
        return result
    }

    @Test
    fun registryDescribesGyroscopeCapabilityMethodsAndConfig() {
        val host = FakeHost()
        val capability = GyroscopeCapability(
            host,
            mapOf("defaultIntervalMs" to 20, "minIntervalMs" to 16, "maxIntervalMs" to 1000),
        ) { FakeSource() }
        val registry = NativeCapabilityRegistry(listOf(capability))

        val descriptor = registry.describe().single()
        assertEquals("native.gyroscope", descriptor.id)
        assertEquals(1, descriptor.version)
        assertEquals(listOf("getCapabilities", "start", "stop"), descriptor.methods)
        assertEquals(emptyList<String>(), descriptor.dependencies)
        assertEquals(20, descriptor.config["defaultIntervalMs"])
    }

    @Test
    fun getCapabilitiesReportsHardwareMetadataAndUnavailableDevices() {
        val availableRegistry = NativeCapabilityRegistry(
            listOf(GyroscopeCapability(FakeHost(), emptyMap()) { FakeSource() }),
        )
        val available = invoke(availableRegistry, GyroscopeCapability.METHOD_GET_CAPABILITIES)
        assertNull(available.failure)
        assertEquals(
            mapOf(
                "available" to true,
                "name" to "BMI260 Gyroscope",
                "vendor" to "Bosch",
                "maxRange" to 34.9,
                "resolution" to 0.001,
                "minDelayUs" to 2500,
                "maxDelayUs" to 200000,
            ),
            available.value,
        )

        val missingRegistry = NativeCapabilityRegistry(
            listOf(
                GyroscopeCapability(FakeHost(), emptyMap()) {
                    FakeSource(GyroscopeInfo(available = false))
                },
            ),
        )
        val missing = invoke(missingRegistry, GyroscopeCapability.METHOD_GET_CAPABILITIES)
        assertNull(missing.failure)
        assertEquals(mapOf("available" to false), missing.value)
    }

    @Test
    fun startStreamsReadingsWhileLeasedAndStopsCleanlyOnRelease() {
        val host = FakeHost()
        val source = FakeSource()
        val registry = NativeCapabilityRegistry(
            listOf(
                GyroscopeCapability(
                    host,
                    mapOf("defaultIntervalMs" to 25, "minIntervalMs" to 16, "maxIntervalMs" to 500),
                ) { source },
            ),
        )

        val lease = registry.acquire(GyroscopeCapability.ID)
        val started = invoke(registry, GyroscopeCapability.METHOD_START)
        assertNull(started.failure)
        assertEquals(mapOf("active" to true, "intervalMs" to 25L), started.value)
        assertEquals(1, source.streams.size)
        assertEquals(25L, source.streams[0].intervalMs)

        source.streams[0].deliver(GyroscopeReading(0.5, -1.25, 3.75, 1_700_000_000_000L))
        assertEquals(1, host.events.size)
        assertEquals(
            EmittedEvent(
                capabilityId = "native.gyroscope",
                event = "reading",
                data = mapOf(
                    "x" to 0.5,
                    "y" to -1.25,
                    "z" to 3.75,
                    "timestamp" to 1_700_000_000_000L,
                ),
            ),
            host.events[0],
        )

        // Updating interval stops the previous stream and ignores stale callbacks from it.
        val updated = invoke(registry, GyroscopeCapability.METHOD_START, mapOf("intervalMs" to 5))
        assertNull(updated.failure)
        assertEquals(mapOf("active" to true, "intervalMs" to 16L), updated.value)
        assertEquals(2, source.streams.size)
        assertEquals(1, source.streams[0].stopped)
        assertEquals(16L, source.streams[1].intervalMs)

        source.streams[0].deliver(GyroscopeReading(9.0, 9.0, 9.0, 1_700_000_000_010L))
        assertEquals(1, host.events.size)

        source.streams[1].deliver(GyroscopeReading(1.0, 2.0, 3.0, 1_700_000_000_020L))
        assertEquals(2, host.events.size)

        // Releasing the last lease stops the active sensor and blocks late events.
        assertTrue(registry.release(lease.token))
        assertEquals(1, source.streams[1].stopped)
        source.streams[1].deliver(GyroscopeReading(4.0, 5.0, 6.0, 1_700_000_000_030L))
        assertEquals(2, host.events.size)
    }

    @Test
    fun stopIsIdempotentAndInvalidOrUnavailableStartRejects() {
        val host = FakeHost()
        val source = FakeSource()
        val registry = NativeCapabilityRegistry(
            listOf(GyroscopeCapability(host, emptyMap()) { source }),
        )

        val lease = registry.acquire(GyroscopeCapability.ID)
        val invalid = invoke(registry, GyroscopeCapability.METHOD_START, mapOf("intervalMs" to -10))
        assertEquals(
            "Native capability invocation failed: intervalMs must be a positive number",
            invalid.failure,
        )

        val nonNumeric = invoke(
            registry,
            GyroscopeCapability.METHOD_START,
            mapOf("intervalMs" to "fast"),
        )
        assertEquals(
            "Native capability invocation failed: intervalMs must be a positive number",
            nonNumeric.failure,
        )

        val clampedMax = invoke(
            registry,
            GyroscopeCapability.METHOD_START,
            mapOf("intervalMs" to 5_000),
        )
        assertEquals(mapOf("active" to true, "intervalMs" to 1_000L), clampedMax.value)

        val firstStop = invoke(registry, GyroscopeCapability.METHOD_STOP)
        val secondStop = invoke(registry, GyroscopeCapability.METHOD_STOP)
        assertEquals(mapOf("active" to false), firstStop.value)
        assertEquals(mapOf("active" to false), secondStop.value)
        assertEquals(1, source.streams.single().stopped)
        registry.release(lease.token)

        val unavailableRegistry = NativeCapabilityRegistry(
            listOf(
                GyroscopeCapability(FakeHost(), emptyMap()) {
                    FakeSource(GyroscopeInfo(available = false))
                },
            ),
        )
        val unavailableStart = invoke(unavailableRegistry, GyroscopeCapability.METHOD_START)
        assertEquals("Gyroscope sensor is unavailable", unavailableStart.failure)
    }
}
