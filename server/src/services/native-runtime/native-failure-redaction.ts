export function redactNativeFailureError(
  error: Error,
  redact: (text: string) => string,
  depth = 0,
  seen = new WeakSet<Error>(),
): Error {
  if (seen.has(error)) return error;
  seen.add(error);
  const redactedCause = depth < 5
    ? error.cause instanceof Error
      ? redactNativeFailureError(error.cause, redact, depth + 1, seen)
      : typeof error.cause === "string"
        ? redact(error.cause)
        : error.cause
    : error.cause;
  const originalMessage = error.message;
  const message = redact(originalMessage);
  const stack = error.stack
    ? redact(originalMessage ? error.stack.split(originalMessage).join(message) : error.stack)
    : undefined;
  try {
    error.message = message;
    if (stack !== undefined) error.stack = stack;
    if (redactedCause !== error.cause) error.cause = redactedCause;
    return error;
  } catch {
    const replacement = new Error(message, redactedCause !== undefined ? { cause: redactedCause } : undefined);
    replacement.name = error.name;
    replacement.stack = stack ?? `${error.name}: ${message}`;
    return replacement;
  }
}
