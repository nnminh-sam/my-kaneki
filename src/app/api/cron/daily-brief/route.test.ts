import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";
import { resetAiTableEnsuredForTests } from "@/lib/ai/providers";
import { setDbForTests } from "@/lib/db";
import { migrate } from "@/lib/migrate";
import { setTelegramAgentDepsForTests } from "@/lib/telegram/agent";
import { setCronDepsForTests } from "@/lib/telegram/cron-handler";
import { proxy } from "@/proxy";
import { GET } from "./route";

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

  return pg;
}

function makeCronRequest(authHeader?: string): NextRequest {
  const headers = new Headers();
  if (authHeader !== undefined) {
    headers.set("authorization", authHeader);
  }
  return new NextRequest("http://localhost:3000/api/cron/daily-brief", {
    method: "GET",
    headers,
  });
}

describe("Daily brief cron route & proxy", () => {
  const savedEnv = {
    JWT_SECRET: process.env.JWT_SECRET,
    CRON_SECRET: process.env.CRON_SECRET,
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    OLLAMA_API_KEY: process.env.OLLAMA_API_KEY,
  };

  afterEach(() => {
    setDbForTests(undefined);
    resetAiTableEnsuredForTests();
    setCronDepsForTests(undefined);
    setTelegramAgentDepsForTests(undefined);

    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  it("16. proxy() allows /api/cron/daily-brief without JWT cookie and missing/invalid CRON_SECRET returns 401", async () => {
    process.env.JWT_SECRET = "abcdefghijklmnopqrstuvwxyz0123456789";
    process.env.CRON_SECRET = "super-cron-secret-value";

    const proxyRes = await proxy(makeCronRequest());
    assert.equal(proxyRes.status, 200);

    const missingAuth = await GET(makeCronRequest());
    assert.equal(missingAuth.status, 401);

    const badAuth = await GET(makeCronRequest("Bearer wrong-cron-secret"));
    assert.equal(badAuth.status, 401);
  });

  it("17. valid Bearer token runs brief for enabled links using read-only tools only and sends message", async () => {
    const pg = await setupDb();
    process.env.CRON_SECRET = "super-cron-secret-value";
    process.env.TELEGRAM_BOT_TOKEN = "123:bot-token";
    process.env.OLLAMA_API_KEY = "test-ollama-key";

    await pg.query(
      `insert into telegram_links (owner_id, telegram_user_id, telegram_chat_id, timezone, daily_brief_enabled)
       values ($1, $2::bigint, $3::bigint, $4, true)`,
      ["U-enabled", "111", "222", "Asia/Ho_Chi_Minh"],
    );

    const seenToolSets: string[][] = [];
    const sentMessages: Array<{ chatId: unknown; text: unknown }> = [];

    setCronDepsForTests({
      generateTextImpl: async (opts) => {
        seenToolSets.push(Object.keys(opts.tools ?? {}));
        return { text: "Morning Brief: All clear." };
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sentMessages.push({ chatId: body.chat_id, text: body.text });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const res = await GET(makeCronRequest("Bearer super-cron-secret-value"));
    assert.equal(res.status, 200);

    const data = (await res.json()) as {
      ok: boolean;
      total: number;
      sent: number;
      failed: number;
    };
    assert.equal(data.ok, true);
    assert.equal(data.total, 1);
    assert.equal(data.sent, 1);
    assert.equal(data.failed, 0);

    assert.equal(seenToolSets.length, 1);
    assert.ok(seenToolSets[0].includes("calendar_list"));
    assert.ok(seenToolSets[0].includes("todos_list"));
    assert.ok(seenToolSets[0].includes("ollama_web_search"));
    assert.equal(seenToolSets[0].includes("calendar_add"), false);
    assert.equal(seenToolSets[0].includes("addTodo"), false);
    assert.equal(seenToolSets[0].includes("updateNote"), false);

    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].chatId, "222");
    assert.equal(sentMessages[0].text, "Morning Brief: All clear.");
  });

  it("18. skips disabled links (daily_brief_enabled = false) cleanly", async () => {
    const pg = await setupDb();
    process.env.CRON_SECRET = "super-cron-secret-value";
    process.env.TELEGRAM_BOT_TOKEN = "123:bot-token";
    process.env.OLLAMA_API_KEY = "test-ollama-key";

    await pg.query(
      `insert into telegram_links (owner_id, telegram_user_id, telegram_chat_id, daily_brief_enabled)
       values ($1, $2::bigint, $3::bigint, false)`,
      ["U-disabled", "333", "444"],
    );

    let agentCalls = 0;
    let fetchCalls = 0;

    setCronDepsForTests({
      generateTextImpl: async () => {
        agentCalls += 1;
        return { text: "Should not run" };
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const res = await GET(makeCronRequest("Bearer super-cron-secret-value"));
    assert.equal(res.status, 200);

    const data = (await res.json()) as {
      ok: boolean;
      total: number;
      sent: number;
      failed: number;
    };
    assert.equal(data.ok, true);
    assert.equal(data.total, 0);
    assert.equal(data.sent, 0);
    assert.equal(data.failed, 0);
    assert.equal(agentCalls, 0);
    assert.equal(fetchCalls, 0);
  });
});
