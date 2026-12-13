import XCTest
@testable import OpenClawChatUI

final class ChatCatalogOutputTests: XCTestCase {
    func testCatalogCutoffSurvivesCacheWithoutOfferingFullText() throws {
        let wire = Data(#"""
        [
          {"role":"assistant","content":"Partial","__openclaw":{"catalogSource":true,"catalogTruncated":true}},
          {"role":"assistant","content":"[Output truncated]","__openclaw":{"catalogSource":true}},
          {"role":"assistant","content":"Short preview","__openclaw":{"truncated":true}},
          {"role":"assistant","content":"Still readable","__openclaw":{"catalogTruncated":"true"}}
        ]
        """#.utf8)
        let decoder = JSONDecoder()
        let messages = try decoder.decode([OpenClawChatMessage].self, from: wire)
        let cached = try decoder.decode([OpenClawChatMessage].self, from: JSONEncoder().encode(messages))
        XCTAssertEqual(cached.map { $0.sourceMetadata?.catalogSource }, [true, true, nil, nil])
        XCTAssertEqual(cached.map { $0.sourceMetadata?.catalogTruncated }, [true, nil, nil, nil])
        XCTAssertEqual(cached.map(\.isTruncated), [false, false, true, false])
    }
}
