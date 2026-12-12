import { createId } from '@paralleldrive/cuid2';
import { createEnvelope, type CreateEnvelopeOptions, type SessionEnvelope, type SessionUsage } from '@slopus/happy-wire';
import type { AgentMessage } from '@/agent/core';

function turnOptions(turnId: string | null, time: number): CreateEnvelopeOptions {
  return turnId ? { turn: turnId, time } : { time };
}

function buildToolTitle(toolName: string): string {
  return toolName;
}

function buildToolDescription(toolName: string): string {
  return `Running ${toolName}`;
}

export type AcpPlanTodo = {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'high' | 'medium' | 'low';
};

const PLAN_STATUSES = new Set(['pending', 'in_progress', 'completed']);
const PLAN_PRIORITIES = new Set(['high', 'medium', 'low']);

/**
 * Convert ACP plan entries (`sessionUpdate: "plan"`) to the TodoWrite list that
 * the Happy apps already show as task progress. Returns null when the payload
 * has no valid entry list, so a damaged update never clears the shown list.
 */
export function acpPlanToTodos(payload: unknown): AcpPlanTodo[] | null {
  const entries = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { entries?: unknown }).entries)
      ? (payload as { entries: unknown[] }).entries
      : null;
  if (!entries) return null;
  const todos: AcpPlanTodo[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') return null;
    const { content, status, priority } = entry as Record<string, unknown>;
    if (typeof content !== 'string' || !content.trim() || typeof status !== 'string' || !PLAN_STATUSES.has(status)) return null;
    todos.push({
      content: content.trim(),
      status: status as AcpPlanTodo['status'],
      ...(typeof priority === 'string' && PLAN_PRIORITIES.has(priority) ? { priority: priority as AcpPlanTodo['priority'] } : {}),
    });
  }
  return todos;
}

function parseThinkingPayload(payload: unknown): { text: string; streaming: boolean } {
  if (typeof payload === 'string') {
    return { text: payload, streaming: false };
  }
  if (!payload || typeof payload !== 'object') {
    return { text: '', streaming: false };
  }
  const text = typeof (payload as { text?: unknown }).text === 'string'
    ? (payload as { text: string }).text
    : '';
  const streaming = (payload as { streaming?: unknown }).streaming === true;
  return { text, streaming };
}

export class AcpSessionManager {
  private currentTurnId: string | null = null;
  private readonly acpCallToSessionCall = new Map<string, string>();

  /** Monotonic clock: max(lastTime + 1, Date.now()) */
  private lastTime = 0;

  /** Pending text waiting to be flushed when the stream type changes */
  private pendingText = '';
  private pendingType: 'thinking' | 'output' | null = null;
  private lastContextWindow: number | undefined;
  /** The last plan sent as TodoWrite, so a repeated plan update adds no new row. */
  private lastPlanKey: string | null = null;

  /** Forget the last plan, so the next plan shows again after a context reset. */
  resetPlan(): void {
    this.lastPlanKey = null;
  }

  private nextTime(): number {
    this.lastTime = Math.max(this.lastTime + 1, Date.now());
    return this.lastTime;
  }

  private ensureSessionCallId(acpCallId: string): string {
    const existing = this.acpCallToSessionCall.get(acpCallId);
    if (existing) {
      return existing;
    }

    const created = createId();
    this.acpCallToSessionCall.set(acpCallId, created);
    return created;
  }

  private flush(): SessionEnvelope[] {
    if (!this.pendingText || !this.pendingType) {
      return [];
    }
    const text = this.pendingText.replace(/^\n+|\n+$/g, '');
    const type = this.pendingType;
    this.pendingText = '';
    this.pendingType = null;

    if (!text) {
      return [];
    }
    if (type === 'thinking') {
      return [createEnvelope('agent', { t: 'text', text, thinking: true }, turnOptions(this.currentTurnId, this.nextTime()))];
    }
    return [createEnvelope('agent', { t: 'text', text }, turnOptions(this.currentTurnId, this.nextTime()))];
  }

  startTurn(): SessionEnvelope[] {
    if (this.currentTurnId) {
      return [];
    }

    this.currentTurnId = createId();
    this.acpCallToSessionCall.clear();
    return [
      createEnvelope('agent', { t: 'turn-start' }, { turn: this.currentTurnId, time: this.nextTime() }),
    ];
  }

  endTurn(status: 'completed' | 'failed' | 'cancelled'): SessionEnvelope[] {
    const flushed = this.flush();
    if (!this.currentTurnId) {
      return flushed;
    }

    const turnId = this.currentTurnId;
    this.currentTurnId = null;
    this.acpCallToSessionCall.clear();
    return [
      ...flushed,
      createEnvelope('agent', { t: 'turn-end', status }, { turn: turnId, time: this.nextTime() }),
    ];
  }

  mapMessage(msg: AgentMessage): SessionEnvelope[] {
    if (msg.type === 'event' && msg.name === 'plan') {
      const todos = acpPlanToTodos(msg.payload);
      if (!todos) return [];
      const key = JSON.stringify(todos);
      if (key === this.lastPlanKey) return [];
      this.lastPlanKey = key;
      const call = createId();
      return [
        ...this.flush(),
        createEnvelope('agent', {
          t: 'tool-call-start',
          call,
          name: 'TodoWrite',
          title: 'Update plan',
          description: 'Update plan',
          args: { todos },
        }, turnOptions(this.currentTurnId, this.nextTime())),
        createEnvelope('agent', { t: 'tool-call-end', call }, turnOptions(this.currentTurnId, this.nextTime())),
      ];
    }

    if (msg.type === 'event' && msg.name === 'thinking') {
      const { text, streaming } = parseThinkingPayload(msg.payload);
      if (!text) {
        return [];
      }

      if (streaming) {
        // Streaming thinking: accumulate, flush if switching from a different type
        const flushed = this.pendingType !== 'thinking' ? this.flush() : [];
        this.pendingType = 'thinking';
        this.pendingText += text;
        return flushed;
      }

      // Non-streaming thinking: flush pending, emit immediately
      const trimmed = text.replace(/^\n+|\n+$/g, '');
      if (!trimmed) {
        return this.flush();
      }
      return [
        ...this.flush(),
        createEnvelope('agent', { t: 'text', text: trimmed, thinking: true }, turnOptions(this.currentTurnId, this.nextTime())),
      ];
    }

    if (msg.type === 'status') {
      if (msg.status === 'error' && this.currentTurnId) {
        const detail = msg.detail?.trim() || 'The agent stopped because of an unknown error.';
        return [
          ...this.flush(),
          createEnvelope(
            'agent',
            { t: 'service', text: `Error: ${detail}` },
            { turn: this.currentTurnId, time: this.nextTime() },
          ),
        ];
      }
      return [];
    }

    if (msg.type === 'model-output') {
      const text = msg.textDelta ?? '';
      if (!text) {
        return [];
      }
      // Accumulate output, flush if switching from a different type
      const flushed = this.pendingType !== 'output' ? this.flush() : [];
      this.pendingType = 'output';
      this.pendingText += text;
      return flushed;
    }

    if (msg.type === 'tool-call') {
      const flushed = this.flush();
      const call = this.ensureSessionCallId(msg.callId);
      const title = typeof msg.title === 'string' && msg.title.trim()
        ? msg.title.trim()
        : buildToolTitle(msg.toolName);
      const description = typeof msg.title === 'string' && msg.title.trim()
        ? msg.title.trim()
        : buildToolDescription(msg.toolName);
      return [
        ...flushed,
        createEnvelope('agent', {
          t: 'tool-call-start',
          call,
          name: msg.toolName,
          title,
          description,
          args: msg.args,
        }, turnOptions(this.currentTurnId, this.nextTime())),
      ];
    }

    if (msg.type === 'tool-result') {
      const flushed = this.flush();
      const call = this.ensureSessionCallId(msg.callId);
      return [
        ...flushed,
        createEnvelope('agent', { t: 'tool-call-end', call }, turnOptions(this.currentTurnId, this.nextTime())),
      ];
    }

    if (msg.type === 'token-count') {
      const nonNegInt = (v: unknown) =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;
      const contextWindow = nonNegInt(msg.contextWindow ?? msg.size);
      if (contextWindow && contextWindow > 0) {
        this.lastContextWindow = contextWindow;
      }
      const used = nonNegInt(msg.used);
      const inputTokens = nonNegInt(msg.inputTokens);
      const outputTokens = nonNegInt(msg.outputTokens);
      const cachedReadTokens = nonNegInt(msg.cachedReadTokens);
      const cachedWriteTokens = nonNegInt(msg.cachedWriteTokens);
      const effectiveWindow = contextWindow && contextWindow > 0 ? contextWindow : this.lastContextWindow;

      if (used !== undefined && effectiveWindow && effectiveWindow > 0) {
        const usage: SessionUsage = {
          input_tokens: used,
          output_tokens: 0,
          context_window: effectiveWindow,
        };
        return [
          createEnvelope('agent', { t: 'service', text: '' }, {
            ...turnOptions(this.currentTurnId, this.nextTime()),
            usage,
          }),
        ];
      }

      if (inputTokens !== undefined || outputTokens !== undefined) {
        const usage: SessionUsage = {
          input_tokens: inputTokens ?? 0,
          output_tokens: outputTokens ?? 0,
          ...(cachedReadTokens !== undefined ? { cache_read_input_tokens: cachedReadTokens } : {}),
          ...(cachedWriteTokens !== undefined ? { cache_creation_input_tokens: cachedWriteTokens } : {}),
          ...(effectiveWindow && effectiveWindow > 0 ? { context_window: effectiveWindow } : {}),
        };
        return [
          createEnvelope('agent', { t: 'service', text: '' }, {
            ...turnOptions(this.currentTurnId, this.nextTime()),
            usage,
          }),
        ];
      }
    }

    return [];
  }
}
