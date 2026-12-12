import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { createId } from '@paralleldrive/cuid2';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';
import { stripHappySystemBlocks, wrapHappySystem } from '@/codex/codexPrompt';

export const AGY_TITLE_INSTRUCTION =
  'When you start a new chat, call the "change_title" tool from the "happy" MCP server to set a concise chat session title that represents the current task. If the topic changes significantly, call it again to update the title.';

export function buildAgyTurnPrompt(opts: {
  message: string;
  appendSystemPrompt?: string;
  includeAppendSystemPrompt: boolean;
  includeTitleInstruction: boolean;
}): string {
  const parts: string[] = [];

  if (opts.includeAppendSystemPrompt && opts.appendSystemPrompt?.trim()) {
    parts.push(wrapHappySystem(opts.appendSystemPrompt.trim()));
  }

  if (opts.message) {
    parts.push(opts.message);
  }

  if (opts.includeTitleInstruction) {
    parts.push(wrapHappySystem(AGY_TITLE_INSTRUCTION));
  }

  return parts.join('\n\n');
}

function extractUserRequestText(rawContent: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(rawContent);
  const extracted = match ? match[1] : rawContent;
  return stripHappySystemBlocks(extracted);
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function parseToolArgs(rawArgs: unknown): Record<string, unknown> {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return {};
  }
  const parsed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (typeof value === 'string') {
      try {
        parsed[key] = JSON.parse(value);
        continue;
      } catch {
        // Keep raw string when not JSON-encoded.
      }
    }
    parsed[key] = value;
  }
  return parsed;
}

export function buildAgyBackfillEnvelopesFromJsonl(jsonl: string): SessionEnvelope[] {
  const envelopes: SessionEnvelope[] = [];
  let lastTime = 0;
  const nextTime = (candidate: number): number => {
    lastTime = Math.max(lastTime + 1, candidate);
    return lastTime;
  };

  let currentTurnId: string | null = null;
  const closeTurn = (at: number) => {
    if (!currentTurnId) return;
    envelopes.push(
      createEnvelope('agent', { t: 'turn-end', status: 'completed' }, {
        turn: currentTurnId,
        time: nextTime(at),
      }),
    );
    currentTurnId = null;
  };
  const ensureTurn = (at: number): string => {
    if (!currentTurnId) {
      currentTurnId = createId();
      envelopes.push(
        createEnvelope('agent', { t: 'turn-start' }, {
          turn: currentTurnId,
          time: nextTime(at),
        }),
      );
    }
    return currentTurnId;
  };

  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const at = parseTimestamp(entry.created_at, lastTime + 1);
    const type = entry.type;

    if (type === 'USER_INPUT' && typeof entry.content === 'string') {
      closeTurn(at);
      const text = extractUserRequestText(entry.content);
      if (text) {
        envelopes.push(createEnvelope('user', { t: 'text', text }, { time: nextTime(at) }));
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const turn = ensureTurn(at);

      if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
        envelopes.push(
          createEnvelope(
            'agent',
            { t: 'text', text: entry.thinking.trim(), thinking: true },
            { turn, time: nextTime(at) },
          ),
        );
      }

      if (Array.isArray(entry.tool_calls)) {
        for (const rawCall of entry.tool_calls) {
          if (!rawCall || typeof rawCall !== 'object') continue;
          const callRecord = rawCall as Record<string, unknown>;
          const name = typeof callRecord.name === 'string' && callRecord.name.trim()
            ? callRecord.name.trim()
            : 'Tool call';
          const args = parseToolArgs(callRecord.args);
          const summary = typeof args.toolSummary === 'string' && args.toolSummary.trim()
            ? args.toolSummary.trim()
            : name;
          const call = createId();
          envelopes.push(
            createEnvelope(
              'agent',
              {
                t: 'tool-call-start',
                call,
                name,
                title: summary,
                description: summary,
                args,
              },
              { turn, time: nextTime(at) },
            ),
          );
          envelopes.push(
            createEnvelope('agent', { t: 'tool-call-end', call }, { turn, time: nextTime(at) }),
          );
        }
      }

      if (typeof entry.content === 'string' && entry.content.trim()) {
        envelopes.push(
          createEnvelope(
            'agent',
            { t: 'text', text: entry.content.trim() },
            { turn, time: nextTime(at) },
          ),
        );
      }
    }
  }

  closeTurn(lastTime + 1);
  return envelopes;
}

export async function buildAgyForkBackfillEnvelopes(
  conversationId: string,
  opts?: { brainDir?: string },
): Promise<SessionEnvelope[]> {
  if (!conversationId.trim() || conversationId.includes('/') || conversationId.includes('\\') || conversationId.includes('..')) {
    return [];
  }
  const brainDir = opts?.brainDir ?? join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  const transcriptPath = join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    const raw = await readFile(transcriptPath, 'utf8');
    return buildAgyBackfillEnvelopesFromJsonl(raw);
  } catch {
    return [];
  }
}
