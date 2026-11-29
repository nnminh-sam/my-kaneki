import { NextResponse, type NextRequest } from "next/server";
import { runTelegramAgentTurn, type TelegramGenerateTextFn } from "./agent";
import { buildDailyBriefPrompt } from "./brief";
import { sendTelegramMessage } from "./client";
import { listBriefEnabledLinks } from "./repo";
import { safeSecretEqual } from "./security";

export interface CronDeps {
  fetchImpl?: typeof fetch;
  generateTextImpl?: TelegramGenerateTextFn;
}

let testDeps: CronDeps | undefined;

/** Overrides daily-brief cron dependencies during unit/integration tests. */
export function setCronDepsForTests(deps: CronDeps | undefined) {
  testDeps = deps;
}

function extractBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/** Handles `GET /api/cron/daily-brief` with `CRON_SECRET` Bearer verification and read-only agent briefs. */
export async function handleDailyBriefCron(
  req: NextRequest,
  deps: CronDeps = {},
): Promise<NextResponse> {
  const token = extractBearerToken(req.headers.get("authorization"));
  if (!safeSecretEqual(token, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const activeFetch = deps.fetchImpl ?? testDeps?.fetchImpl;
  const activeGenerateText = deps.generateTextImpl ?? testDeps?.generateTextImpl;

  const links = await listBriefEnabledLinks();
  let sent = 0;
  let failed = 0;

  for (const link of links) {
    try {
      const result = await runTelegramAgentTurn(
        {
          ownerId: link.ownerId,
          chatId: link.telegramChatId,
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
      const delivery = await sendTelegramMessage(link.telegramChatId, result.text, {
        fetchImpl: activeFetch,
      });
      if (delivery.ok) {
        sent += 1;
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }

  return NextResponse.json({
    ok: true,
    total: links.length,
    sent,
    failed,
  });
}
