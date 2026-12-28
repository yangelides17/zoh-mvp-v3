/**
 * #524: the reply waits for a file's photo calls and its one-line description, and the client's own timeout ends once
 * an answer has started. So one that stalls partway is stopped after this, and the reply goes on without it.
 */
const CALL_LIMIT_MS = 5 * 60_000;

/** The call was stopped for taking too long. Its words go on the file's record. */
export class CallStoppedError extends Error {
  override name = "CallStoppedError";
  constructor(limitMs: number) {
    super(`stopped after ${limitMs / 60_000} minutes`);
  }
}

/** Runs one or more calls to Claude that take `limitMs` at most in total. Pass them the signal: it is what ends them. */
export async function withTimeLimit<T>(run: (signal: AbortSignal) => Promise<T>, limitMs = CALL_LIMIT_MS): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // First, so this reason wins over the client's own "Request was aborted".
      reject(new CallStoppedError(limitMs));
      controller.abort();
    }, limitMs);
  });
  try {
    return await Promise.race([run(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
  }
}
