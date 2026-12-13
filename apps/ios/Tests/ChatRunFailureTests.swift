import Foundation
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatRunFailureTests: XCTestCase {
    func testConsecutiveFailuresKeepPartialReplyAndNextTurn() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let history = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"assistant","content":"Partial reply"},
          {"role":"custom","customType":"run-failed-before-reply","content":"Timeout one",
           "openclawRunError":{"runId":"a","summary":"Timeout one"}},
          {"role":"custom","customType":"run-failed-before-reply","content":"Timeout two",
           "openclawRunError":{"runId":"b","summary":"Timeout two"}},
          {"role":"user","content":"Next question"},
          {"role":"custom","customType":"run-failed-before-reply","content":"Sign-in failed",
           "openclawRunError":{"runId":"c","summary":"Sign-in failed",
                               "cause":{"provider":"anthropic","failoverReason":"auth"}}}
        ]
        """#.utf8))
        let cached = try JSONDecoder().decode([OpenClawChatMessage].self, from: JSONEncoder().encode(history))
        model.replaceMessages(cached)
        let transcript = ChatTranscriptPresentation.Inputs(
            model.transcriptMessages,
            model: model,
            displayOptions: .assistantTrace,
            searchActive: false,
            collapsesWork: true,
            streamingTextRunID: nil).project()
        XCTAssertEqual(transcript.rows.count, 4)
        XCTAssertEqual(transcript.rows.first?.workMessage?.rawText, "Partial reply")
        guard case let .runFailure(group) = transcript.rows.dropFirst().first,
              case let .runFailure(signIn) = transcript.rows.last else { return XCTFail("Missing failure notices") }
        XCTAssertEqual(group.summaries, ["Timeout one", "Timeout two"])
        XCTAssertFalse(group.needsSignIn)
        XCTAssertTrue(signIn.needsSignIn)
        XCTAssertEqual(signIn.latest.provider, "anthropic")
        XCTAssertEqual(transcript.inspectionRows.count, history.count)
    }

    func testReplayedReceiptIsNotAnotherTryAndTextIsNotACause() throws {
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"custom","customType":"run-failed-before-reply","content":"Sign in",
           "openclawRunError":{"runId":"a","summary":"Sign in"}},
          {"role":"custom","customType":"run-failed-before-reply","content":"Sign in",
           "openclawRunError":{"runId":"a","summary":"Sign in"}},
          {"role":"custom","customType":"run-failed-before-reply","content":"Legacy notice",
           "openclawRunError":{"runId":" ","summary":"Sign in"}},
          {"role":"assistant","content":"Answer","openclawRunError":{"runId":"b","summary":"Sign in"}}
        ]
        """#.utf8))
        let grouped = ChatTranscriptRow.groupingRunFailures(ChatTranscriptRow.build(from: rows))
        XCTAssertEqual(grouped.count, 3)
        guard case let .runFailure(group) = grouped.first else { return XCTFail("Missing failure notice") }
        XCTAssertEqual(group.summaries, ["Sign in"])
        XCTAssertFalse(group.needsSignIn)
        XCTAssertEqual(grouped.dropFirst().compactMap { $0.workMessage?.rawText }, ["Legacy notice", "Answer"])
    }
}
