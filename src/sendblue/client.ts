/**
 * Thin Sendblue client: only the calls ZOH uses. Docs: https://docs.sendblue.com
 * Keys are sent as headers and never logged.
 */

export interface SendResult {
  messageHandle?: string;
  status?: string;
  raw: unknown;
}

export interface SendblueClient {
  sendMessage(input: { number: string; content?: string; mediaUrl?: string }): Promise<SendResult>;
  /** Best effort: never throws. Returns false if Sendblue declined it. */
  sendTypingIndicator(number: string, state?: "start" | "stop"): Promise<boolean>;
  /**
   * Takes a number off Sendblue's own opt-out list, which it joins when someone texts STOP; Sendblue
   * refuses every send to it until then (issue "Sendblue's own STOP opt-out blocks every reply").
   * Only when they texted us again themselves. Throws if Sendblue refuses.
   */
  optIn(number: string): Promise<void>;
  /**
   * #168: puts a file on Sendblue's media host (at most `MAX_UPLOAD_BYTES`) and returns its media_url, to send with
   * a text. Throws if Sendblue refuses.
   */
  uploadFile(file: { bytes: Uint8Array; contentType: string; name: string }): Promise<string>;
}

/** #168: Sendblue's upload limit (https://docs.sendblue.com/api-v2/media/: "Maximum file size: 100 MB"). */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** #168: an upload can take far longer than a send. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * What we know about a send that threw (#494): "not_sent" = it never left this machine (safe to try again),
 * "unreachable" = it never left either, but finding that out took about 10 seconds, so it isn't tried again (they could
 * text STOP meanwhile), "refused" = Sendblue read it and said no, "unknown" = it may have gone (never tried again: they
 * could get it twice).
 */
export type SendOutcome = "not_sent" | "unreachable" | "refused" | "unknown";

export class SendblueError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly errorKey?: string,
    readonly outcome: SendOutcome = "unknown",
  ) {
    super(message);
    this.name = "SendblueError";
  }
}

/** The last gate before Sendblue found no tester for the number (deleted): nothing is sent, and nothing about it is saved. */
export class NoTesterError extends Error {
  constructor() {
    super("No tester for this number (deleted): not sent");
    this.name = "NoTesterError";
  }
}

/** Network errors that prove the request never reached Sendblue (the connection never opened), and that come back at once. */
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH"]);

type NetworkError = { code?: string; syscall?: string; errors?: NetworkError[] };

/** What a request that got no answer comes to: fetch throws a TypeError whose cause holds the system error (or one per address tried). */
function networkOutcome(cause: NetworkError | undefined): SendOutcome {
  if (!cause) return "unknown";
  if (cause.code && NOT_SENT_CODES.has(cause.code)) return "not_sent";
  const whileOpening = (e: NetworkError) => e.code === "UND_ERR_CONNECT_TIMEOUT" || e.syscall === "connect";
  return (cause.errors?.length ? cause.errors : [cause]).every(whileOpening) ? "unreachable" : "unknown";
}

/** An error before the send was even tried: nothing went out, whatever the error was. */
export function neverTried(err: unknown): SendblueError {
  return new SendblueError(err instanceof Error ? err.message : String(err), 0, undefined, "not_sent");
}

/** The one place an error becomes an outcome: anything not provably one or the other is unknown. */
export function sendOutcome(err: unknown): SendOutcome {
  return err instanceof SendblueError ? err.outcome : "unknown";
}

/** The status a failed text is saved with: "SEND_FAILED" (never arrived) or "SEND_UNKNOWN" (may have). */
export function failedStatus(err: unknown): "SEND_FAILED" | "SEND_UNKNOWN" {
  return sendOutcome(err) === "unknown" ? "SEND_UNKNOWN" : "SEND_FAILED";
}

/** Tries after the first, and the waits before them. Only an outcome of "not_sent" is ever tried again. */
const RETRY_WAITS_MS = [500, 1_500];

export interface SendblueClientOptions {
  baseUrl: string;
  apiKeyId: string;
  apiKeySecret: string;
  /** Our Sendblue line in E.164. */
  fromNumber: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Waits between tries of a send that provably never left (tests pass 0). */
  retryWaitsMs?: number[];
}

export function createSendblueClient(opts: SendblueClientOptions): SendblueClient {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  async function post(path: string, body: Record<string, unknown>): Promise<{ status: number; json: any; readable: boolean }> {
    const res = await doFetch(`${opts.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sb-api-key-id": opts.apiKeyId,
        "sb-api-secret-key": opts.apiKeySecret,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: any = {};
    let readable = text !== "";
    try {
      if (readable) json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 500) };
      readable = false;
    }
    return { status: res.status, json, readable };
  }

  /** One try at a send: throws a SendblueError carrying what we know about whether it went. */
  async function sendOnce(body: Record<string, unknown>): Promise<SendResult> {
    let res: Awaited<ReturnType<typeof post>>;
    try {
      res = await post("/api/send-message", body);
    } catch (err) {
      const cause = (err as { cause?: NetworkError } | undefined)?.cause;
      const outcome = networkOutcome(cause);
      throw new SendblueError(`Sendblue send failed (${outcome !== "unknown" ? `no connection: ${cause?.code}` : err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "no answer"})`, 0, undefined, outcome);
    }
    const { status, json, readable } = res;
    // An OK answer that says nothing we can read (a proxy's page, an empty body) doesn't prove Sendblue took it.
    if (status >= 200 && status < 300 && !readable) throw new SendblueError(`Sendblue send failed (HTTP ${status}, unreadable answer)`, status);
    if (status < 200 || status >= 300 || json?.status === "ERROR" || json?.status === "DECLINED") {
      const key = json?.error_key ?? json?.error_message ?? undefined;
      // A 4xx or an answer of ERROR/DECLINED: Sendblue read it and said no. A 5xx may have queued it: unknown.
      const refused = status < 500;
      throw new SendblueError(`Sendblue send failed (HTTP ${status}${key ? `, ${key}` : ""})`, status, key, refused ? "refused" : "unknown");
    }
    return { messageHandle: json?.message_handle, status: json?.status, raw: json };
  }

  const retryWaits = opts.retryWaitsMs ?? RETRY_WAITS_MS;

  return {
    async sendMessage({ number, content, mediaUrl }) {
      const body = {
        number,
        from_number: opts.fromNumber,
        ...(content !== undefined ? { content } : {}),
        ...(mediaUrl !== undefined ? { media_url: mediaUrl } : {}),
      };
      // #494: every send in the app goes through here, so one rule covers them all: the same request is sent again
      // only when the error proves it never left (never after a timeout or an answer, or they could get it twice).
      for (let attempt = 0; ; attempt++) {
        try {
          return await sendOnce(body);
        } catch (err) {
          if (sendOutcome(err) !== "not_sent" || attempt >= retryWaits.length) throw err;
          await new Promise((r) => setTimeout(r, retryWaits[attempt]));
        }
      }
    },

    async uploadFile({ bytes, contentType, name }) {
      // https://docs.sendblue.com/api-v2/media/: multipart, the file in a field named "file".
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: contentType }), name);
      const res = await doFetch(`${opts.baseUrl}/api/upload-file`, {
        method: "POST",
        headers: { "sb-api-key-id": opts.apiKeyId, "sb-api-secret-key": opts.apiKeySecret },
        body: form,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      const text = await res.text();
      let json: { media_url?: string; error_message?: string; message?: string } = {};
      try {
        json = text ? (JSON.parse(text) as typeof json) : {};
      } catch {
        // Not JSON: handled below as a failure.
      }
      if (res.status < 200 || res.status >= 300 || !json.media_url) {
        throw new SendblueError(`Sendblue upload failed (HTTP ${res.status}${json.error_message ? `, ${json.error_message}` : ""})`, res.status);
      }
      return json.media_url;
    },

    async optIn(number) {
      // https://docs.sendblue.com/api-v2/contacts/
      const { status, json } = await post("/api/v2/contacts/opt-out", { number, opted_out: false });
      if (status < 200 || status >= 300 || json?.status === "ERROR") {
        const key = json?.error_key ?? json?.error_message ?? undefined;
        throw new SendblueError(`Sendblue opt-in failed (HTTP ${status}${key ? `, ${key}` : ""})`, status, key);
      }
    },

    async sendTypingIndicator(number, state = "start") {
      try {
        const body: Record<string, unknown> = { number, from_number: opts.fromNumber, state };
        // Clear on its own after 30s in case the reply never goes out.
        if (state === "start") body.max_duration_ms = 30_000;
        let res = await post("/api/send-typing-indicator", body);
        // Some line firmware rejects explicit durations with 503; plain "start" still works.
        if (res.status === 503 && state === "start") {
          res = await post("/api/send-typing-indicator", { number, from_number: opts.fromNumber });
        }
        return res.status >= 200 && res.status < 300;
      } catch {
        return false;
      }
    },
  };
}
