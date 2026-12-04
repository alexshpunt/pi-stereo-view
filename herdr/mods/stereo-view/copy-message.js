export const COPY_FEEDBACK_MS = 1500;

/** Write only the message source and acknowledge only a successful clipboard write. */
export function copyMessageText(cx, source, copied) {
  cx.write_to_clipboard(source);
  copied();
}
