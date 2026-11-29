import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatTelegramHtml,
  sendTelegramMessage,
  splitTelegramMessage,
} from "./client";

describe("Telegram HTTP client", () => {
  it("1. escapes &, <, > while preserving **bold** and inline code", () => {
    const html = formatTelegramHtml(
      "Check **A & B** when `x < y > z` and normal a < b & c > d.",
    );
    assert.equal(
      html,
      "Check <b>A &amp; B</b> when <code>x &lt; y &gt; z</code> and normal a &lt; b &amp; c &gt; d.",
    );
  });

  it("2. splits an 8,500-char reply into <= 3,800-char chunks on newline boundaries", () => {
    const line = "A".repeat(120);
    const longReply = Array.from({ length: 70 }, (_, i) => `Line ${i}: ${line}`).join("\n");
    assert.ok(longReply.length > 8500);

    const chunks = splitTelegramMessage(longReply, 3800);
    assert.ok(chunks.length >= 3);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 3800, `Chunk exceeded 3800 chars: ${chunk.length}`);
    }
    assert.equal(chunks.join("\n"), longReply);
  });

  it("3. sends parse_mode HTML to the Telegram Bot API path with the bot token", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const res = await sendTelegramMessage(987654, "Hello **Kaneki**", {
      token: "123:test-token",
      fetchImpl: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.equal(res.chunksSent, 1);
    assert.equal(res.fallbackUsed, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.telegram.org/bot123:test-token/sendMessage");
    assert.equal(calls[0].body.chat_id, 987654);
    assert.equal(calls[0].body.parse_mode, "HTML");
    assert.equal(calls[0].body.text, "Hello <b>Kaneki</b>");
    assert.equal(calls[0].body.disable_web_page_preview, true);
  });

  it("4. retries once as plain text when Telegram returns HTTP 400", async () => {
    const calls: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      attempt += 1;
      calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const res = await sendTelegramMessage(112233, "Hello **world**", {
      token: "123:test-token",
      fetchImpl: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.equal(res.chunksSent, 1);
    assert.equal(res.fallbackUsed, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].parse_mode, "HTML");
    assert.equal(calls[1].parse_mode, undefined);
    assert.equal(calls[1].text, "Hello **world**");
  });
});
