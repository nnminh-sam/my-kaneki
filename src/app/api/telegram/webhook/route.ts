import type { NextRequest } from "next/server";
import { handleTelegramWebhook } from "@/lib/telegram/webhook-handler";

export const maxDuration = 60;

export async function POST(req: NextRequest) {
  return handleTelegramWebhook(req);
}
