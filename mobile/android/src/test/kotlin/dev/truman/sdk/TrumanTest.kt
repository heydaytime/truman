package dev.truman.sdk

import org.junit.Assert.*
import org.junit.Test

class TrumanTest {
    private val batch = listOf(
        Invoice("a", "Acme", "42", 100uL),
        Invoice("b", " acme ", "42", 100uL),
        Invoice("c", "Acme", "42", 200uL),
    )

    @Test fun embeddedExecution() {
        TaskClient(TrumanTask.INVOICES).use { client ->
            val report = client.findDuplicates(batch)
            assertEquals("device", report.decision.target)
            assertEquals(listOf(Duplicate("a", "b")), report.value.duplicates)
            assertEquals(100uL, report.value.totalDuplicateCents)
            assertThrows(TrumanException::class.java) { client.findDuplicates(batch + batch) }
        }
    }

    @Test fun deviceUnavailableWithoutRemote() {
        TaskClient(TrumanTask.INVOICES, """{"device":{"available":false}}""").use {
            val error = assertThrows(TrumanException.Execution::class.java) { it.findDuplicates(batch) }
            assertEquals("no eligible target for auto", error.detail)
        }
    }

    @Test fun pinCannotOverridePolicy() {
        val config = """{"policy":{"allowed":["device"]},"remotes":[{"name":"edge","url":"https://example.invalid","token":"unused"}]}"""
        TaskClient(TrumanTask.INVOICES, config).use {
            val error = assertThrows(TrumanException.Execution::class.java) { it.findDuplicates(batch, "edge") }
            assertEquals("no eligible target for edge", error.detail)
            assertEquals("[]", it.diagnostics())
        }
    }

    @Test fun adaptiveSessionAndReset() {
        TaskClient(TrumanTask.INVOICES, """{"device":{"baseMs":500}}""").use { client ->
            val initial = client.decide(100u)
            repeat(6) { client.findDuplicates(batch) }
            assertFalse(client.diagnostics().contains("Acme"))
            assertTrue(client.decide(100u).estimatedMs < initial.estimatedMs)
            client.resetHistory()
            assertEquals("[]", client.diagnostics())
            assertEquals(initial, client.decide(100u))
        }
    }

    @Test fun routeAndJson() {
        TaskClient(TrumanTask.ITINERARY, """{"device":{"msPerUnit":3,"msPerKiB":0}}""").use { client ->
            val report = client.shortestRoute(listOf(Point(0, 0), Point(3, 4)))
            assertEquals(6.0, report.decision.estimatedMs, 0.0)
            assertEquals(14u, report.value.distance)
            assertEquals(listOf(0u, 1u, 0u), report.value.order)
            val result = client.runJson("""{"points":[{"x":0,"y":0},{"x":3,"y":4}]}""")
            assertTrue(result.contains(""""distance":14"""))
            assertTrue(client.diagnostics().contains(""""workUnits":2"""))
            assertThrows(TrumanException::class.java) { client.findDuplicates(batch) }
        }
    }
}
