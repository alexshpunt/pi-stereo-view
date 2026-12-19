/** The pre-steer broker rejects a prompt while Pi works instead of queuing it. */
export function rpcSendMessage(message) {
  const text = String(message ?? "").trim();
  if (/^Pi is already working\.?$/i.test(text)) {
    return "This view runs an older GUI v2. Switch to TUI and back to update it.";
  }
  return text || "Could not send the message.";
}

/** Join the draft notice without changing an error that already ends a sentence. */
export function rpcSendBanner(message, hasDraft) {
  const text = rpcSendMessage(message);
  if (!hasDraft) return text;
  return `${text}${/[.!?…]$/.test(text) ? "" : "."} Your draft is still here.`;
}
