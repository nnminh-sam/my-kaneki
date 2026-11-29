import { after, NextResponse, type NextRequest } from "next/server";
import { deleteChatSession } from "@/lib/chat-db";
import { runTelegramAgentTurn, type TelegramGenerateTextFn } from "./agent";
import { buildDailyBriefPrompt } from "./brief";
import { sendTelegramMessage } from "./client";
import {
  claimUpdateId,
  getTelegramLinkByUserId,
  updateLinkModel,
} from "./repo";
import { safeSecretEqual } from "./security";

export interface WebhookDeps {
  fetchImpl?: typeof fetch;
  generateTextImpl?: TelegramGenerateTextFn;
  scheduleImpl?: (work: () => Promise<void>) => void | Promise<void>;
}

let testDeps: WebhookDeps | undefined;

/** Overrides webhook dependencies during unit/integration tests. */
export function setWebhookDepsForTests(deps: WebhookDeps | undefined) {
  testDeps = deps;
}

interface TelegramUpdatePayload {
  update_id?: number | string;
  message?: {
    message_id?: number;
    from?: {
      id?: number | string;
    };
    chat?: {
      id?: number | string;
    };
    text?: unknown;
  };
}

function parseCommand(text: string): { cmd: string; arg: string } | null {
  if (!text.startsWith("/")) return null;
  const spaceIdx = text.search(/\s/);
  const rawCmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
  // Strip optional @botname suffix from Telegram group/command syntax
  const cmd = rawCmd.split("@")[0] ?? rawCmd;
  const arg = spaceIdx === -1 ? "" : text.slice(spaceIdx + 1).trim();
  return { cmd, arg };
}

/** Handles `POST /api/telegram/webhook` with secret validation, allowlist, dedupe, and `after()`. */
export async function handleTelegramWebhook(
  req: NextRequest,
  deps: WebhookDeps = {},
): Promise<NextResponse> {
  const providedSecret = req.headers.get("x-telegram-bot-api-secret-token");
  if (!safeSecretEqual(providedSecret, process.env.TELEGRAM_WEBHOOK_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: TelegramUpdatePayload;
  try {
    body = (await req.json()) as TelegramUpdatePayload;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const updateId = body?.update_id;
  const fromId = body?.message?.from?.id;
  const chatId = body?.message?.chat?.id;
  const text = typeof body?.message?.text === "string" ? body.message.text.trim() : "";

  const allowedUserId = process.env.TELEGRAM_ALLOWED_USER_ID?.trim();
  if (
    !allowedUserId ||
    updateId === undefined ||
    fromId === undefined ||
    chatId === undefined ||
    String(fromId) !== allowedUserId ||
    !text
  ) {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const activeFetch = deps.fetchImpl ?? testDeps?.fetchImpl;
  const activeGenerateText = deps.generateTextImpl ?? testDeps?.generateTextImpl;
  const activeSchedule = deps.scheduleImpl ?? testDeps?.scheduleImpl;

  const work = async () => {
    try {
      const claimed = await claimUpdateId(updateId, chatId);
      if (!claimed) {
        return;
      }

      const link = await getTelegramLinkByUserId(fromId);
      if (!link) {
        await sendTelegramMessage(
          chatId,
          `Telegram user ${fromId} is not linked in \`telegram_links\` yet.`,
          { fetchImpl: activeFetch },
        );
        return;
      }

      const command = parseCommand(text);
      if (command?.cmd === "/start") {
        await sendTelegramMessage(
          chatId,
          [
            "**Kaneki Telegram Agent** is connected.",
            "Commands:",
            "- `/brief` — run your morning brief now",
            "- `/model <id>` — switch Ollama Cloud model",
            "- `/reset` — clear conversation history",
          ].join("\n"),
          { fetchImpl: activeFetch },
        );
        return;
      }

      if (command?.cmd === "/reset") {
        await deleteChatSession(link.ownerId, `tg-${chatId}`);
        await sendTelegramMessage(chatId, "Session history cleared.", {
          fetchImpl: activeFetch,
        });
        return;
      }

      if (command?.cmd === "/model") {
        if (!command.arg) {
          await sendTelegramMessage(
            chatId,
            `Current Ollama model override: \`${link.ollamaModel || "(default)"}\`\nUsage: \`/model gemma4:31b-cloud\``,
            { fetchImpl: activeFetch },
          );
          return;
        }
        await updateLinkModel(link.ownerId, command.arg);
        await sendTelegramMessage(
          chatId,
          `Updated Telegram Ollama model to \`${command.arg}\`.`,
          { fetchImpl: activeFetch },
        );
        return;
      }

      if (command?.cmd === "/brief") {
        const result = await runTelegramAgentTurn(
          {
            ownerId: link.ownerId,
            chatId,
            userText: buildDailyBriefPrompt(link.briefTopics),
            timezone: link.timezone,
            modelOverride: link.ollamaModel || undefined,
            readOnly: true,
            persistSession: false,
          },
          {
            generateTextImpl: activeGenerateText,
            fetchImpl: activeFetch,
          },
        );
        await sendTelegramMessage(chatId, result.text, { fetchImpl: activeFetch });
        return;
      }

      const result = await runTelegramAgentTurn(
        {
          ownerId: link.ownerId,
          chatId,
          userText: text,
          timezone: link.timezone,
          modelOverride: link.ollamaModel || undefined,
          readOnly: false,
        },
        {
          generateTextImpl: activeGenerateText,
          fetchImpl: activeFetch,
        },
      );
      await sendTelegramMessage(chatId, result.text, { fetchImpl: activeFetch });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await sendTelegramMessage(
        chatId,
        `Agent error: ${msg.slice(0, 300)}`,
        { fetchImpl: activeFetch },
      ).catch(() => {});
    }
  };

  if (activeSchedule) {
    await activeSchedule(work);
  } else {
    try {
      after(work);
    } catch {
      // Fallback for offline node:test invocations outside Next.js request async storage
      await work();
    }
  }

  return NextResponse.json({ ok: true });
}
