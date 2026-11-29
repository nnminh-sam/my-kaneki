import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";
import { resetAiTableEnsuredForTests } from "@/lib/ai/providers";
import { getChatSession } from "@/lib/chat-db";
import { setDbForTests } from "@/lib/db";
import { migrate } from "@/lib/migrate";
import { setTelegramAgentDepsForTests } from "@/lib/telegram/agent";
import { getTelegramLinkByUserId } from "@/lib/telegram/repo";
import { setWebhookDepsForTests } from "@/lib/telegram/webhook-handler";
import { proxy } from "@/proxy";
import { POST } from "./route";

async function setupDb() {
  const pg = new PGlite();
  resetAiTableEnsuredForTests();
  setDbForTests({
    query: async (text, params) =>
      (await pg.query(text, params)).rows as Record<string, unknown>[],
    transaction: async (statements) => {
      const out: Record<string, unknown>[][] = [];
      for (const s of statements) {
        out.push((await pg.query(s.text, s.params)).rows as Record<string, unknown>[]);
      }
      return out;
    },
  });

  await migrate({
    exec: async (sql) => {
      await pg.exec(sql);
    },
    query: async (text, params) =>
      (await pg.query(text, params)).rows as Record<string, unknown>[],
  });

  await pg.query(
    `insert into telegram_links (owner_id, telegram_user_id, telegram_chat_id, timezone, ollama_model)
     values ($1, $2::bigint, $3::bigint, $4, $5)`,
    ["U-1", "10001", "20002", "Asia/Ho_Chi_Minh", ""],
  );

  return pg;
}

function makeWebhookRequest(
  body: unknown,
  secretHeader?: string,
): NextRequest {
  const headers = new Headers({
    "content-type": "application/json",
  });
  if (secretHeader !== undefined) {
    headers.set("x-telegram-bot-api-secret-token", secretHeader);
  }
  return new NextRequest("http://localhost:3000/api/telegram/webhook", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("Telegram webhook route & proxy", () => {
  const savedEnv = {
    JWT_SECRET: process.env.JWT_SECRET,
    TELEGRAM_WEBHOOK_SECRET: process.env.TELEGRAM_WEBHOOK_SECRET,
    TELEGRAM_ALLOWED_USER_ID: process.env.TELEGRAM_ALLOWED_USER_ID,
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    OLLAMA_API_KEY: process.env.OLLAMA_API_KEY,
  };

  afterEach(() => {
    setDbForTests(undefined);
    resetAiTableEnsuredForTests();
    setWebhookDepsForTests(undefined);
    setTelegramAgentDepsForTests(undefined);

    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  it("11. proxy() allows /api/telegram/webhook without JWT cookie", async () => {
    process.env.JWT_SECRET = "abcdefghijklmnopqrstuvwxyz0123456789";

    const webhookReq = new NextRequest("http://localhost:3000/api/telegram/webhook", {
      method: "POST",
    });
    const webhookRes = await proxy(webhookReq);
    assert.equal(webhookRes.status, 200);

    // Sanity check: protected API route still returns 401 without JWT
    const protectedReq = new NextRequest("http://localhost:3000/api/todos", {
      method: "GET",
    });
    const protectedRes = await proxy(protectedReq);
    assert.equal(protectedRes.status, 401);
  });

  it("12. returns HTTP 401 on missing or wrong X-Telegram-Bot-Api-Secret-Token", async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = "my-super-secret-token";
    process.env.TELEGRAM_ALLOWED_USER_ID = "10001";

    const missingRes = await POST(
      makeWebhookRequest({
        update_id: 1,
        message: { from: { id: 10001 }, chat: { id: 20002 }, text: "Hi" },
      }),
    );
    assert.equal(missingRes.status, 401);

    const wrongRes = await POST(
      makeWebhookRequest(
        {
          update_id: 2,
          message: { from: { id: 10001 }, chat: { id: 20002 }, text: "Hi" },
        },
        "wrong-secret",
      ),
    );
    assert.equal(wrongRes.status, 401);
  });

  it("13. ignores non-allowlisted from.id with HTTP 200 without invoking agent or sending reply", async () => {
    await setupDb();
    process.env.TELEGRAM_WEBHOOK_SECRET = "my-super-secret-token";
    process.env.TELEGRAM_ALLOWED_USER_ID = "10001";
    process.env.TELEGRAM_BOT_TOKEN = "bot-token";

    let agentCalls = 0;
    let fetchCalls = 0;

    setWebhookDepsForTests({
      generateTextImpl: async () => {
        agentCalls += 1;
        return { text: "Should not run" };
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const res = await POST(
      makeWebhookRequest(
        {
          update_id: 3,
          message: { from: { id: 99999 }, chat: { id: 99999 }, text: "Hello stranger" },
        },
        "my-super-secret-token",
      ),
    );

    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; ignored?: boolean };
    assert.equal(json.ok, true);
    assert.equal(json.ignored, true);
    assert.equal(agentCalls, 0);
    assert.equal(fetchCalls, 0);
  });

  it("14. persists turns in chat_sessions (tg-<chat_id>), writes audit_log, and sends Telegram reply", async () => {
    const pg = await setupDb();
    process.env.TELEGRAM_WEBHOOK_SECRET = "my-super-secret-token";
    process.env.TELEGRAM_ALLOWED_USER_ID = "10001";
    process.env.TELEGRAM_BOT_TOKEN = "123:bot-token";
    process.env.OLLAMA_API_KEY = "test-ollama-key";

    const sentPayloads: Array<Record<string, unknown>> = [];
    setWebhookDepsForTests({
      generateTextImpl: async () => ({
        text: "You have **1** open task today.",
        usage: { inputTokens: 120, outputTokens: 25 },
        steps: [{ toolCalls: [{ toolName: "todos_list" }] }],
        finishReason: "stop",
      }),
      fetchImpl: async (_url, init) => {
        sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 10 } }), {
          status: 200,
        });
      },
    });

    const res = await POST(
      makeWebhookRequest(
        {
          update_id: 100,
          message: {
            from: { id: 10001 },
            chat: { id: 20002 },
            text: "What is on my todo list?",
          },
        },
        "my-super-secret-token",
      ),
    );

    assert.equal(res.status, 200);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].chat_id, 20002);
    assert.equal(sentPayloads[0].text, "You have <b>1</b> open task today.");

    const session = await getChatSession("U-1", "tg-20002");
    assert.ok(session);
    assert.equal(session.messages.length, 2);
    assert.equal(session.messages[0].role, "user");
    assert.equal(session.messages[1].role, "assistant");

    const auditRows = await pg.query(
      `select action, entity_id from audit_log where action = 'ai_provider.chat_completions' and entity_id = 'tg-20002'`,
    );
    assert.equal(auditRows.rows.length, 1);
  });

  it("15. deduplicates update_id, handles /model update, and handles /reset session clear", async () => {
    await setupDb();
    process.env.TELEGRAM_WEBHOOK_SECRET = "my-super-secret-token";
    process.env.TELEGRAM_ALLOWED_USER_ID = "10001";
    process.env.TELEGRAM_BOT_TOKEN = "123:bot-token";
    process.env.OLLAMA_API_KEY = "test-ollama-key";

    let agentRuns = 0;
    const sentTexts: string[] = [];

    setWebhookDepsForTests({
      generateTextImpl: async () => {
        agentRuns += 1;
        return { text: `Reply #${agentRuns}` };
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        sentTexts.push(body.text ?? "");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    // First delivery of update_id 501
    await POST(
      makeWebhookRequest(
        {
          update_id: 501,
          message: { from: { id: 10001 }, chat: { id: 20002 }, text: "First message" },
        },
        "my-super-secret-token",
      ),
    );
    // Duplicate retry of update_id 501
    await POST(
      makeWebhookRequest(
        {
          update_id: 501,
          message: { from: { id: 10001 }, chat: { id: 20002 }, text: "First message" },
        },
        "my-super-secret-token",
      ),
    );
    assert.equal(agentRuns, 1);

    // /model command updates telegram_links.ollama_model
    await POST(
      makeWebhookRequest(
        {
          update_id: 502,
          message: { from: { id: 10001 }, chat: { id: 20002 }, text: "/model qwen3:32b" },
        },
        "my-super-secret-token",
      ),
    );
    const link = await getTelegramLinkByUserId(10001);
    assert.equal(link?.ollamaModel, "qwen3:32b");
    assert.match(sentTexts.at(-1) ?? "", /qwen3:32b/);

    // /reset command clears chat_sessions tg-20002
    assert.ok(await getChatSession("U-1", "tg-20002"));
    await POST(
      makeWebhookRequest(
        {
          update_id: 503,
          message: { from: { id: 10001 }, chat: { id: 20002 }, text: "/reset" },
        },
        "my-super-secret-token",
      ),
    );
    assert.equal(await getChatSession("U-1", "tg-20002"), null);
    assert.match(sentTexts.at(-1) ?? "", /cleared/i);
  });
});
