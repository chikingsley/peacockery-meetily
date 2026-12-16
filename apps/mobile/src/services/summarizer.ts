import {
  formatTranscriptText,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import { saveMeetingSummary, type TranscriptRow } from "../db/database";

const SUMMARY_SYSTEM_PROMPT = `You are a precise meeting notes assistant for Peacockery Meetily.
Produce clean, concise Markdown meeting notes from the transcript using these exact sections:

## Summary
One concise paragraph summarizing the purpose and key outcome of the meeting.

## Key Decisions
- Bullet list of concrete decisions agreed upon (or "None recorded." if none).

## Action Items
- **Owner** — Task description (Due date if mentioned, plus [MM:SS] reference).

## Discussion Highlights
- Concise bullet points covering main technical, commercial, or operational points discussed.

Rules:
- Stay strictly grounded in the transcript; never fabricate facts, dates, or names.
- Preserve exact part numbers, company names, and technical terms.
- If the meeting contains Chinese and English, write clear English notes and preserve key Chinese terms in parentheses where helpful.`;

const FALLBACK_SUMMARY_MODELS = [
  "deepseek-deepseek-v4-flash",
  "google-gemini-3.1-flash-lite",
];

export async function generateMeetingSummary(params: {
  client: VoiceApiClient;
  meetingId: string;
  meetingTitle: string;
  rows: readonly TranscriptRow[];
  model: string;
}): Promise<{ markdown: string; model: string }> {
  const { client, meetingId, meetingTitle, rows, model } = params;
  if (rows.length === 0) {
    throw new Error("No transcript lines available to summarize.");
  }

  const formatted = formatTranscriptText(
    rows.map((r) => ({
      audio_start_time: r.audio_start_time,
      speaker: r.speaker,
      text: r.transcript,
    }))
  );

  const fallbacks = FALLBACK_SUMMARY_MODELS.filter((m) => m !== model);
  const response = await client.generateText({
    model,
    messages: [
      { role: "system", content: SUMMARY_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Meeting title: ${meetingTitle}\n\nTranscript:\n${formatted}`,
      },
    ],
    maxOutputTokens: 2048,
    context: {
      conversationId: meetingId,
      turnId: `summary_${Date.now()}`,
    },
    routing: {
      fallbackModels: fallbacks,
    },
  });

  const markdown = response.text.trim();
  const usedModel = response.model || model;
  await saveMeetingSummary(meetingId, markdown, usedModel);
  return { markdown, model: usedModel };
}
