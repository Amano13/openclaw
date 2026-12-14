import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function isRetiredMemoryEvent(event: unknown) {
  return (
    isRecord(event) &&
    (event.type === "memory.dream.completed" ||
      event.type === "memory.promotion.applied" ||
      ((event.type === "memory.recall.recorded" || event.type === "memory.recall.skipped") &&
        typeof event.query === "string" &&
        /^__dreaming_(daily|sessions)__:\d{4}-\d{2}-\d{2}$/u.test(event.query)))
  );
}
