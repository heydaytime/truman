import Truman
import XCTest

final class TrumanTests: XCTestCase {
    let batch = [
        Invoice(id: "a", vendor: "Acme", number: "42", cents: 100),
        Invoice(id: "b", vendor: " acme ", number: "42", cents: 100),
        Invoice(id: "c", vendor: "Acme", number: "42", cents: 200),
    ]

    func testEmbeddedExecution() throws {
        let report = try findDuplicates(invoices: batch)
        XCTAssertEqual(report.decision.target, "device")
        XCTAssertEqual(report.value.duplicates.count, 1)
        XCTAssertEqual(report.value.duplicates.first?.original, "a")
        XCTAssertEqual(report.value.duplicates.first?.duplicate, "b")
        XCTAssertEqual(report.value.totalDuplicateCents, 100)
    }

    func testPinCannotOverridePolicy() {
        XCTAssertThrowsError(try findDuplicates(
            invoices: batch,
            config: #"{"policy":{"allowed":["device"]},"remotes":[{"name":"edge","url":"https://example.invalid","token":"unused"}]}"#,
            placement: "edge"
        )) { error in
            XCTAssertEqual(error as? TrumanError, .Execution(detail: "no eligible target for edge"))
        }
    }

    func testInvalidInputThrows() {
        XCTAssertThrowsError(try findDuplicates(invoices: batch + batch))
    }
}
