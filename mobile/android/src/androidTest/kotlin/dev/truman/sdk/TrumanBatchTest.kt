package dev.truman.sdk

import android.os.Debug
import android.util.Log
import org.junit.Assert.assertEquals
import org.junit.Test

class TrumanBatchTest {
    @Test fun batches() {
        val batch = List(2000) { Invoice(it.toString(), "Hearth", (it % 1800).toString(), 1250uL) }
        TaskClient(TrumanTask.INVOICES).use { client ->
            time("invoices-2000") {
                assertEquals(250000uL, client.findDuplicates(batch).value.totalDuplicateCents)
            }
            val input = batch.joinToString(",", """{"invoices":[""", "]}") {
                """{"id":"${it.id}","vendor":"Hearth","number":"${it.number}","cents":1250}"""
            }
            time("invoices-json-2000") {
                check(client.runJson(input).contains(""""totalDuplicateCents":250000"""))
            }
        }
        val points = List(16) { Point(it, 0) }
        TaskClient(TrumanTask.ITINERARY).use { client ->
            time("itinerary-16") {
                assertEquals(30u, client.shortestRoute(points).value.distance)
            }
        }
    }

    private fun time(task: String, operation: () -> Unit) {
        operation()
        val samples = List(11) {
            val start = System.nanoTime()
            operation()
            (System.nanoTime() - start) / 1e6
        }
        Log.i("TrumanBatch", "$task medianMs=${samples.sorted()[5]} processPssKiB=${Debug.getPss()}")
    }
}
