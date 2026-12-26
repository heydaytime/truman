import Truman
import XCTest

final class TrumanTests: XCTestCase {
    let batch = [
        Invoice(id: "a", vendor: "Acme", number: "42", cents: 100),
        Invoice(id: "b", vendor: " acme ", number: "42", cents: 100),
        Invoice(id: "c", vendor: "Acme", number: "42", cents: 200),
    ]

    func testEmbeddedExecution() throws {
        let client = try TaskClient(task: .invoices)
        let report = try client.findDuplicates(invoices: batch)
        XCTAssertEqual(report.decision.target, "device")
        XCTAssertEqual(report.value.duplicates.count, 1)
        XCTAssertEqual(report.value.duplicates.first?.original, "a")
        XCTAssertEqual(report.value.duplicates.first?.duplicate, "b")
        XCTAssertEqual(report.value.totalDuplicateCents, 100)
        XCTAssertThrowsError(try client.findDuplicates(invoices: batch + batch))
    }

    func testPinCannotOverridePolicy() throws {
        let client = try TaskClient(task: .invoices,
            config: #"{"policy":{"allowed":["device"]},"remotes":[{"name":"edge","url":"https://example.invalid","token":"unused"}]}"#)
        XCTAssertThrowsError(try client.findDuplicates(invoices: batch, placement: "edge")) { error in
            XCTAssertEqual(error as? TrumanError, .Execution(detail: "no eligible target for edge"))
        }
        XCTAssertEqual(client.diagnostics(), "[]")
    }

    func testAdaptiveSessionAndReset() throws {
        let client = try TaskClient(task: .invoices, config: #"{"device":{"baseMs":500}}"#)
        let initial = try client.decide(bytes: 100)
        for _ in 0..<6 { _ = try client.findDuplicates(invoices: batch) }
        XCTAssertFalse(client.diagnostics().contains("Acme"))
        XCTAssertLessThan(try client.decide(bytes: 100).estimatedMs, initial.estimatedMs)
        client.resetHistory()
        XCTAssertEqual(client.diagnostics(), "[]")
        XCTAssertEqual(try client.decide(bytes: 100), initial)
    }

    func testRouteAndJson() throws {
        let client = try TaskClient(task: .itinerary, config: #"{"device":{"msPerUnit":3,"msPerKiB":0}}"#)
        let report = try client.shortestRoute(points: [Point(x: 0, y: 0), Point(x: 3, y: 4)])
        XCTAssertEqual(report.decision.estimatedMs, 6)
        XCTAssertEqual(report.value.distance, 14)
        XCTAssertEqual(report.value.order, [0, 1, 0])
        let result = try client.runJson(input: #"{"points":[{"x":0,"y":0},{"x":3,"y":4}]}"#)
        XCTAssertTrue(result.contains(#""distance":14"#))
        XCTAssertTrue(client.diagnostics().contains(#""workUnits":2"#))
        XCTAssertThrowsError(try client.findDuplicates(invoices: batch))
    }

    func testBatches() throws {
        let client = try TaskClient(task: .invoices)
        let routes = try TaskClient(task: .itinerary)
        let invoices = (0..<2000).map {
            Invoice(id: String($0), vendor: "Hearth", number: String($0 % 1800), cents: 1250)
        }
        let points = (0..<16).map { Point(x: Int32($0), y: 0) }
        try time("invoices-2000") {
            let report = try client.findDuplicates(invoices: invoices)
            XCTAssertEqual(report.value.totalDuplicateCents, 250000)
        }
        let payload = #"{"invoices":["# + invoices.map {
            #"{"id":"\#($0.id)","vendor":"Hearth","number":"\#($0.number)","cents":1250}"#
        }.joined(separator: ",") + "]}"
        try time("invoices-json-2000") {
            let result = try client.runJson(input: payload)
            XCTAssertTrue(result.contains(#""totalDuplicateCents":250000"#))
        }
        try time("itinerary-16") {
            let report = try routes.shortestRoute(points: points)
            XCTAssertEqual(report.value.distance, 30)
        }
    }

    private func time(_ task: String, operation: () throws -> Void) throws {
        try operation()
        var samples: [Double] = []
        for _ in 0..<11 {
            let start = DispatchTime.now().uptimeNanoseconds
            try operation()
            samples.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
        }
        var usage = rusage()
        XCTAssertEqual(getrusage(RUSAGE_SELF, &usage), 0)
        print("truman \(task) medianMs=\(samples.sorted()[5]) peakProcessBytes=\(usage.ru_maxrss)")
    }
}

#if TRUMAN_LOOPBACK_TEST
extension TrumanTests {
    func testAuthenticatedWasmtime() throws {
        let env = ProcessInfo.processInfo.environment
        let origin = try XCTUnwrap(env["TRUMAN_TEST_ORIGIN"])
        let token = try XCTUnwrap(env["TRUMAN_TEST_SESSION"])
        let config = """
        {
            "device":{"msPerUnit":0.001},
            "remotes":[{"name":"server","url":"\(origin)","token":"\(token)"}]
        }
        """
        let invoices = try TaskClient(task: .invoices, config: config)
        let local = try invoices.findDuplicates(invoices: batch)
        XCTAssertEqual(local.decision.target, "device")
        let remote = try invoices.findDuplicates(invoices: batch, placement: "server")
        XCTAssertEqual(remote.decision.target, "server")
        XCTAssertEqual(local.value, remote.value)

        let routes = try TaskClient(task: .itinerary, config: config)
        let points = (0..<16).map { Point(x: Int32($0), y: 0) }
        let expected = try routes.shortestRoute(points: points, placement: "device")
        XCTAssertEqual(try routes.shortestRoute(points: Array(points.prefix(3))).decision.target, "device")
        let automatic = try routes.shortestRoute(points: points)
        XCTAssertEqual(automatic.decision.target, "server")
        XCTAssertEqual(expected.value, automatic.value)
        try time("itinerary-16-loopback") {
            let report = try routes.shortestRoute(points: points, placement: "server")
            XCTAssertEqual(report.value, expected.value)
        }
    }
}
#endif
