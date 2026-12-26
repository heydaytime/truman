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

    @Test fun privateLogAnalysis() {
        val config = """{"device":{"baseMs":9999},"remotes":[{"name":"edge","url":"https://example.invalid","token":"unused"}]}"""
        TaskClient(TrumanTask.TRIAGE, config).use { client ->
            val ok = """{"status":"ok","prompt":"private π","usage":{"total_tokens":2}}"""
            val failed = """{"status":"timeout","usage":{"input_tokens":3,"output_tokens":1}}"""
            val rows = List(200) { ok } + List(201) { failed }
            val report = client.analyzeJsonl(rows.joinToString("\r\n"))
            assertFalse(report.contains("private"))
            assertTrue(report.contains(""""windows":[[100,0],[100,0],[100,100],[100,100],[1,1]]"""))
            assertTrue(report.contains(""""after":200"""))
            assertTrue(report.contains(""""failedTokens":804"""))
            assertTrue(report.contains(""""tokens":1204"""))
            val input = """{"scan":"{\"status\":\"ok\",\"prompt\":\"private\"}"}"""
            assertEquals("device", client.decide(200u).target)
            assertTrue(client.runJson(input).contains(""""target":"device""""))
            val error = assertThrows(TrumanException.Execution::class.java) { client.runJson(input, "edge") }
            assertEquals("no eligible target for edge", error.detail)
            assertEquals("[]", client.diagnostics())
        }
    }

    @Test fun privateLogErrors() {
        TaskClient(TrumanTask.TRIAGE).use { client ->
            val error = assertThrows(TrumanException.Execution::class.java) {
                client.analyzeJsonl("""{"status":"secret"}""")
            }
            assertFalse(error.detail.contains("secret"))
            val invalid = assertThrows(TrumanException.Execution::class.java) {
                client.runJson("""{"secret":"private"}""")
            }
            assertFalse(invalid.detail.contains("secret"))
        }
        TaskClient(TrumanTask.TRIAGE, """{"device":{"available":false}}""").use { client ->
            assertThrows(TrumanException.Execution::class.java) { client.analyzeJsonl("""{"status":"ok"}""") }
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
