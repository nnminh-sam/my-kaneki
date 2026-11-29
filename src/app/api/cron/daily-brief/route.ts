import type { NextRequest } from "next/server";
import { handleDailyBriefCron } from "@/lib/telegram/cron-handler";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  return handleDailyBriefCron(req);
}
