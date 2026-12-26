package dev.truman.sdk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class TrumanTest {
    private val batch = listOf(
        Invoice("a", "Acme", "42", 100uL),
        Invoice("b", " acme ", "42", 100uL),
        Invoice("c", "Acme", "42", 200uL),
    )

    @Test fun embeddedExecution() {
        val report = findDuplicates(batch)
        assertEquals("device", report.decision.target)
        assertEquals(listOf(Duplicate("a", "b")), report.value.duplicates)
        assertEquals(100uL, report.value.totalDuplicateCents)
    }

    @Test fun deviceUnavailableWithoutRemote() {
        val error = assertThrows(TrumanException.Execution::class.java) {
            findDuplicates(batch, config = """{"device":{"available":false}}""")
        }
        assertEquals("no eligible target for auto", error.detail)
    }

    @Test fun invalidInput() {
        assertThrows(TrumanException::class.java) { findDuplicates(batch + batch) }
    }
}
