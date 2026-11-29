export interface SendTelegramMessageOptions {
  token?: string;
  fetchImpl?: typeof fetch;
  maxChunkLength?: number;
}

export interface SendTelegramMessageResult {
  ok: boolean;
  chunksSent: number;
  fallbackUsed: boolean;
  error?: string;
}

const DEFAULT_CHUNK_LENGTH = 3800;
const TELEGRAM_HARD_LIMIT = 4096;

/**
 * Escapes HTML special characters and converts lightweight Markdown
 * (`**bold**` and inline `` `code` ``) into Telegram-safe HTML tags.
 */
export function formatTelegramHtml(markdown: string): string {
  const escaped = markdown
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  const codeTokens: string[] = [];
  const withPlaceholders = escaped.replace(/`([^`\n]+)`/g, (_match, inner: string) => {
    const idx = codeTokens.push(`<code>${inner}</code>`) - 1;
    return `\u0000TG_CODE_${idx}\u0000`;
  });

  const withBold = withPlaceholders.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

  return withBold.replace(/\u0000TG_CODE_(\d+)\u0000/g, (_match, idxStr: string) => {
    return codeTokens[Number(idxStr)] ?? "";
  });
}

/**
 * Splits a long message into chunks of at most `maxLen` characters,
 * preferring paragraph (`\n\n`) and line (`\n`) boundaries.
 */
export function splitTelegramMessage(text: string, maxLen = DEFAULT_CHUNK_LENGTH): string[] {
  const limit = Math.max(1, maxLen);
  if (text.length <= limit) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit + 1);
    let splitIdx = window.lastIndexOf("\n\n");
    let skipChars = 2;

    if (splitIdx <= 0) {
      splitIdx = window.lastIndexOf("\n");
      skipChars = 1;
    }

    if (splitIdx <= 0) {
      splitIdx = window.lastIndexOf(" ");
      skipChars = 1;
    }

    if (splitIdx <= 0) {
      splitIdx = limit;
      skipChars = 0;
    }

    const chunk = remaining.slice(0, splitIdx);
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(splitIdx + skipChars);
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

async function postSendMessage(
  fetchImpl: typeof fetch,
  token: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  return fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/**
 * Sends a text message via the Telegram Bot API using HTML parse mode and
 * automatic 3,800-char chunking. Falls back to plain text if Telegram rejects
 * HTML formatting with HTTP 400.
 */
export async function sendTelegramMessage(
  chatId: number | string,
  text: string,
  opts: SendTelegramMessageOptions = {},
): Promise<SendTelegramMessageResult> {
  const token = opts.token ?? process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    return {
      ok: false,
      chunksSent: 0,
      fallbackUsed: false,
      error: "TELEGRAM_BOT_TOKEN is not configured.",
    };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxChunkLength = opts.maxChunkLength ?? DEFAULT_CHUNK_LENGTH;
  const normalizedText = text.trim() ? text : "(empty response)";
  const rawChunks = splitTelegramMessage(normalizedText, maxChunkLength);

  let chunksSent = 0;
  let fallbackUsed = false;

  for (const rawChunk of rawChunks) {
    const htmlChunk = formatTelegramHtml(rawChunk);

    if (htmlChunk.length <= TELEGRAM_HARD_LIMIT) {
      const htmlRes = await postSendMessage(fetchImpl, token, {
        chat_id: chatId,
        text: htmlChunk,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });

      if (htmlRes.ok) {
        chunksSent += 1;
        continue;
      }

      if (htmlRes.status !== 400) {
        const bodyText = await htmlRes.text().catch(() => "");
        return {
          ok: false,
          chunksSent,
          fallbackUsed,
          error: `Telegram API HTTP ${htmlRes.status}${bodyText ? `: ${bodyText}` : ""}`,
        };
      }
    }

    // Either HTML exceeded 4,096 chars after entity escaping or Telegram rejected HTML (HTTP 400).
    fallbackUsed = true;
    const plainChunk = rawChunk.slice(0, TELEGRAM_HARD_LIMIT);
    const plainRes = await postSendMessage(fetchImpl, token, {
      chat_id: chatId,
      text: plainChunk,
      disable_web_page_preview: true,
    });

    if (!plainRes.ok) {
      const bodyText = await plainRes.text().catch(() => "");
      return {
        ok: false,
        chunksSent,
        fallbackUsed,
        error: `Telegram API plain-text fallback HTTP ${plainRes.status}${bodyText ? `: ${bodyText}` : ""}`,
      };
    }

    chunksSent += 1;
  }

  return {
    ok: true,
    chunksSent,
    fallbackUsed,
  };
}
