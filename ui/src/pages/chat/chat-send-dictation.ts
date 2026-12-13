import { t } from "../../i18n/index.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { isTerminalFailureChatSendAck } from "./chat-send-ack.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { requestChatSend } from "./chat-send-request.ts";
import { finishScopedChatSending } from "./chat-send-support.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";

export async function sendDictationAudio(
  host: ChatHost,
  params: Parameters<typeof requestChatSend>[1] & { dictationAudio: string; sessionKey: string },
  ownsDraft: () => boolean,
): Promise<boolean> {
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const sameConnection = captureChatConnectionOwner(host, false);
  const startedAt = Date.now();
  host.chatSendingScopeKey = storedChatOutboxScopeKey(params);
  host.chatSending = true;
  setChatError(host, null);
  let confirmed = false;
  try {
    const ack = await requestChatSend(host, params);
    if (!connectionIsCurrent() || isTerminalFailureChatSendAck(ack)) {
      return false;
    }
    confirmed = true;
    if (ownsDraft()) {
      if (ack.status === "ok") {
        void loadChatHistory(host);
      } else if (!host.chatRunId) {
        adoptStartedChatRun(host, ack.runId, startedAt);
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (sameConnection()) {
      finishScopedChatSending(host, params);
    }
    if (!confirmed && ownsDraft()) {
      setChatError(host, t("chat.composer.dictationAudioUnconfirmed"));
    }
  }
}
