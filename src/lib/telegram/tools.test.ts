import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import type { ToolResult } from "@/lib/agent-tools";
import {
  resetAiTableEnsuredForTests,
  saveUserAiConfig,
} from "@/lib/ai/providers";
import { setDbForTests } from "@/lib/db";
import { migrate } from "@/lib/migrate";
import { claimUpdateId, type CalendarEvent } from "./repo";
import { createTelegramDailyTools, type WebSearchResultItem } from "./tools";

async function execTool<T>(toolObj: unknown, input: unknown, toolCallId: string): Promise<T> {
  const def = toolObj as {
    execute: (args: unknown, opts: { toolCallId: string; messages: never[]; context: undefined }) => Promise<T>;
  };
  return def.execute(input, { toolCallId, messages: [], context: undefined });
}

async function setupPglite() {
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

  const applied = await migrate({
    exec: async (sql) => {
      await pg.exec(sql);
    },
    query: async (text, params) =>
      (await pg.query(text, params)).rows as Record<string, unknown>[],
  });

  return { pg, applied };
}

describe("Telegram repo & daily tools (PGlite)", () => {
  const prevOllamaKey = process.env.OLLAMA_API_KEY;

  afterEach(() => {
    setDbForTests(undefined);
    resetAiTableEnsuredForTests();
    if (prevOllamaKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = prevOllamaKey;
  });

  it("5. applies migration 012_telegram_agent.sql cleanly on fresh PGlite", async () => {
    const { pg, applied } = await setupPglite();
    assert.ok(applied.includes("012_telegram_agent"));

    const tables = await pg.query(
      `select table_name from information_schema.tables
       where table_schema = 'public'
         and table_name in ('telegram_links', 'telegram_processed_updates', 'calendar_events')
       order by table_name`,
    );
    assert.deepEqual(
      tables.rows.map((r) => (r as { table_name: string }).table_name),
      ["calendar_events", "telegram_links", "telegram_processed_updates"],
    );
  });

  it("6. claimUpdateId() returns true once and false on duplicate retry", async () => {
    await setupPglite();
    const first = await claimUpdateId(9001, 555);
    const duplicate = await claimUpdateId(9001, 555);
    const other = await claimUpdateId(9002, 555);

    assert.equal(first, true);
    assert.equal(duplicate, false);
    assert.equal(other, true);
  });

  it("7. calendar_add + calendar_list enforce owner_id isolation and date filtering", async () => {
    const { pg } = await setupPglite();
    const aliceTools = createTelegramDailyTools("owner-alice") as Record<string, unknown>;
    const bobTools = createTelegramDailyTools("owner-bob") as Record<string, unknown>;

    const now = Date.now();
    const tomorrowIso = new Date(now + 24 * 60 * 60 * 1000).toISOString();
    const nextMonthIso = new Date(now + 20 * 24 * 60 * 60 * 1000).toISOString();

    const add1 = await execTool<ToolResult<{ event: CalendarEvent }>>(
      aliceTools.calendar_add,
      { title: "Dentist", startsAt: tomorrowIso, notes: "Room 301" },
      "tc-1",
    );
    assert.equal(add1.success, true);

    const add2 = await execTool<ToolResult<{ event: CalendarEvent }>>(
      aliceTools.calendar_add,
      { title: "Quarterly Review", startsAt: nextMonthIso },
      "tc-2",
    );
    assert.equal(add2.success, true);

    const addBob = await execTool<ToolResult<{ event: CalendarEvent }>>(
      bobTools.calendar_add,
      { title: "Bob Private Event", startsAt: tomorrowIso },
      "tc-3",
    );
    assert.equal(addBob.success, true);

    // Default 2-day window includes tomorrow's event but excludes +20d event and Bob's event
    const aliceSoon = await execTool<
      ToolResult<{ fromIso: string; toIso: string; events: CalendarEvent[] }>
    >(aliceTools.calendar_list, { daysAhead: 2 }, "tc-4");
    assert.equal(aliceSoon.success, true);
    if (aliceSoon.success) {
      assert.equal(aliceSoon.events.length, 1);
      assert.equal(aliceSoon.events[0].title, "Dentist");
    }

    const bobSoon = await execTool<
      ToolResult<{ fromIso: string; toIso: string; events: CalendarEvent[] }>
    >(bobTools.calendar_list, { daysAhead: 2 }, "tc-5");
    assert.equal(bobSoon.success, true);
    if (bobSoon.success) {
      assert.equal(bobSoon.events.length, 1);
      assert.equal(bobSoon.events[0].title, "Bob Private Event");
    }

    const auditRows = await pg.query(
      `select action, entity_type from audit_log where action = 'calendar.create'`,
    );
    assert.equal(auditRows.rows.length, 3);
  });

  it("8. ollama_web_search posts to ollama.com/api/web_search with Bearer key from user_ai_configs", async () => {
    await setupPglite();
    delete process.env.OLLAMA_API_KEY;

    await saveUserAiConfig("owner-alice", {
      chatProvider: "ollama",
      chatModel: "gemma4:31b-cloud",
      embeddingProvider: "deterministic",
      embeddingModel: "nomic-embed-text",
      providers: {
        ollama: { apiKey: "ollama-db-secret-key" },
      },
    });

    const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          results: [
            { title: "NVDA Earnings", url: "https://example.com/nvda", content: "Up 4%" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const tools = createTelegramDailyTools("owner-alice", { fetchImpl: mockFetch });
    const res = await execTool<
      ToolResult<{ query: string; sourceNotice: string; results: WebSearchResultItem[] }>
    >(tools.ollama_web_search, { query: "NVDA stock update", maxResults: 3 }, "tc-ws-1");

    assert.equal(res.success, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://ollama.com/api/web_search");
    assert.equal(requests[0].auth, "Bearer ollama-db-secret-key");
    assert.deepEqual(requests[0].body, { query: "NVDA stock update", max_results: 3 });
    if (res.success) {
      assert.equal(res.results.length, 1);
      assert.equal(res.results[0].title, "NVDA Earnings");
      assert.match(res.sourceNotice, /Untrusted external web search results/i);
    }
  });

  it("9. ollama_web_search returns { success: false, error } without throwing on missing key, 500, or abort", async () => {
    await setupPglite();
    delete process.env.OLLAMA_API_KEY;

    // Missing key
    const noKeyTools = createTelegramDailyTools("owner-no-key");
    const missingRes = await execTool<
      ToolResult<{ query: string; sourceNotice: string; results: WebSearchResultItem[] }>
    >(noKeyTools.ollama_web_search, { query: "AI news", maxResults: 5 }, "tc-err-1");
    assert.equal(missingRes.success, false);
    if (!missingRes.success) {
      assert.match(missingRes.error, /OLLAMA_API_KEY/i);
    }

    // HTTP 500
    process.env.OLLAMA_API_KEY = "env-ollama-key";
    const err500Tools = createTelegramDailyTools("owner-env", {
      fetchImpl: async () => new Response("upstream failure", { status: 500 }),
    });
    const res500 = await execTool<
      ToolResult<{ query: string; sourceNotice: string; results: WebSearchResultItem[] }>
    >(err500Tools.ollama_web_search, { query: "BTC price", maxResults: 5 }, "tc-err-2");
    assert.equal(res500.success, false);
    if (!res500.success) {
      assert.match(res500.error, /HTTP 500/);
    }

    // Timeout / AbortError
    const abortTools = createTelegramDailyTools("owner-env", {
      fetchImpl: async () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      },
    });
    const resAbort = await execTool<
      ToolResult<{ query: string; sourceNotice: string; results: WebSearchResultItem[] }>
    >(abortTools.ollama_web_search, { query: "S&P 500", maxResults: 5 }, "tc-err-3");
    assert.equal(resAbort.success, false);
    if (!resAbort.success) {
      assert.match(resAbort.error, /timed out/i);
    }
  });

  it("10. readOnly: true omits calendar_add, addTodo, and updateNote", async () => {
    await setupPglite();
    const readOnlyTools = createTelegramDailyTools("owner-alice", { readOnly: true });
    const keys = Object.keys(readOnlyTools);

    assert.ok(keys.includes("calendar_list"));
    assert.ok(keys.includes("todos_list"));
    assert.ok(keys.includes("ollama_web_search"));
    assert.equal(keys.includes("calendar_add"), false);
    assert.equal(keys.includes("addTodo"), false);
    assert.equal(keys.includes("updateNote"), false);
  });
});
