const DEFAULT_TOPICS = ["tech & AI news", "S&P 500, NVDA, BTC market update"];

/** Builds the read-only daily brief prompt used by both `/brief` and `/api/cron/daily-brief`. */
export function buildDailyBriefPrompt(topics: string[]): string {
  const effectiveTopics = topics.length > 0 ? topics : DEFAULT_TOPICS;
  return [
    "Generate my concise daily morning brief:",
    "1. Call `calendar_list` (daysAhead: 2) for today's and tomorrow's schedule.",
    "2. Call `todos_list` for my open todos.",
    `3. Call \`ollama_web_search\` to fetch fresh updates for these topics: ${effectiveTopics.join("; ")}.`,
    "Summarize everything into a clean, scannable Telegram message with sections: Schedule, Open Todos, News & Markets.",
  ].join("\n");
}
