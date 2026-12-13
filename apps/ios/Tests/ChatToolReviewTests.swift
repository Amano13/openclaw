import Foundation
import OpenClawKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatToolReviewTests: XCTestCase {
    func testRecordedReviewsStayBesideTheirCommands() throws {
        let history = #"""
        [
          {"role":"assistant","content":[{"type":"toolCall","id":"a","name":"exec",
           "arguments":{"command":"git status"}}]},
          {"role":"toolResult","toolCallId":"a","toolName":"exec","content":[],"isError":true,
           "details":{"exitCode":1,"approvalReviews":[{"id":"one","label":"Guardian","status":"approved"}]}},
          {"role":"assistant","content":[{"type":"toolCall","id":"b","name":"exec","arguments":{"command":"publish"}}]},
          {"role":"toolResult","toolCallId":"b","toolName":"exec","content":[],"isError":true,
           "details":{"approvalReviews":[{"id":"two","label":"Guardian","status":"denied","riskLevel":"high",
           "userAuthorization":"none","rationale":"Not requested."},{"status":"invalid"}]}}
        ]
        """#
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(history.utf8))
        let rows = ChatTranscriptRow.coalescingActivityRuns(
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: messages)))
        let items = rows.compactMap(\.workMessage).flatMap { ChatToolActivity.items(message: $0) }
        XCTAssertEqual(items.map(\.reviewStatus), [.approved, .denied])
        let allowed = try XCTUnwrap(items.first)
        XCTAssertEqual(allowed.commandPreview, "git status")
        XCTAssertEqual(allowed.exitCode, 1)
        XCTAssertNil(allowed.reviews.first?.rationale)
        XCTAssertNil(allowed.reviews.first?.authorization)
        let denied = try XCTUnwrap(items.last?.reviews.first)
        XCTAssertEqual(denied.label, "Guardian")
        XCTAssertEqual(denied.risk, "high")
        XCTAssertEqual(denied.authorization, "none")
        XCTAssertEqual(denied.rationale, "Not requested.")
    }

    func testReviewEventsReplaceTheirOwnLiveState() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        func event(_ phase: String, _ status: String, run: String = "run") throws -> OpenClawAgentEventPayload {
            let json = #"""
            {"stream":"tool","runId":"\#(run)","data":{"phase":"\#(phase)","name":"exec","toolCallId":"a",
            "args":{"command":"git status"},"review":{"id":"review","label":"Guardian","status":"\#(status)"}}}
            """#
            return try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(json.utf8))
        }
        var calls: [String: OpenClawChatPendingToolCall] = [:]
        try model.applyToolEvent(event("start", ""), to: &calls)
        try model.applyToolEvent(event("review", "in_progress"), to: &calls)
        let pending = try XCTUnwrap(calls["a"])
        XCTAssertEqual(ChatToolActivityItem(live: pending).reviewStatus, .reviewing)
        try model.applyToolEvent(event("review", "denied", run: "other"), to: &calls)
        try model.applyToolEvent(event("review", "timed_out"), to: &calls)
        try model.applyToolEvent(event("review", "in_progress"), to: &calls)
        let settled = try XCTUnwrap(calls["a"])
        XCTAssertEqual(settled.presentationID, pending.presentationID)
        XCTAssertEqual(ChatToolActivityItem(live: settled).reviews.map(\.status), [.timedOut])
        XCTAssertFalse(settled.isComplete)
    }
}
