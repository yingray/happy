import { describe, it, expect, vi } from 'vitest';
import {
  resolveAgyAcpMode,
  resolveAgyAcpModelCode,
  normalizeAgyPermissionMode,
  AGY_GEMINI_4_NEON_MODEL,
  AGY_ORCHESTRATOR_NEON_MODEL,
} from './constants';
import { AgyPermissionHandler, isAgyInlineImage } from './AgyAcpBackend';
import { downloadAgyFileEventAttachment } from './runAgy';
import {
  AGY_TITLE_INSTRUCTION,
  buildAgyBackfillEnvelopesFromJsonl,
  buildAgyTurnPrompt,
} from './agyPromptAndBackfill';
import {
  handleAgentMessageChunk,
  handleAgentThoughtChunk,
  handleToolCall,
  handleToolCallUpdate,
  type HandlerContext,
} from '@/agent/acp/sessionUpdateHandlers';
import { DefaultTransport } from '@/agent/transport';
import { buildResumeLaunch } from '@/resume/handleResumeCommand';

describe('Antigravity ACP constants', () => {
  it('maps display names and aliases to canonical ACP model codes', () => {
    expect(resolveAgyAcpModelCode(AGY_GEMINI_4_NEON_MODEL)).toBe('gemini-4-neon');
    expect(resolveAgyAcpModelCode('Gemini 4 Neon (High)')).toBe('gemini-4-neon');
    expect(resolveAgyAcpModelCode('neon')).toBe('gemini-4-neon');
    expect(resolveAgyAcpModelCode('gemini-4-neon')).toBe('gemini-4-neon');
    expect(resolveAgyAcpModelCode(AGY_ORCHESTRATOR_NEON_MODEL)).toBe('gemini-pro-orchestrator-neon');
  });

  it('maps Happy permission modes to ACP modes and autoApproveAll flag', () => {
    expect(resolveAgyAcpMode('default')).toEqual({ acpMode: 'default', autoApproveAll: false });
    expect(resolveAgyAcpMode('acceptEdits')).toEqual({ acpMode: 'accept-edits', autoApproveAll: false });
    expect(resolveAgyAcpMode('accept-edits')).toEqual({ acpMode: 'accept-edits', autoApproveAll: false });
    expect(resolveAgyAcpMode('auto')).toEqual({ acpMode: 'auto', autoApproveAll: false });
    expect(resolveAgyAcpMode('plan')).toEqual({ acpMode: 'plan', autoApproveAll: false });
    expect(resolveAgyAcpMode('bypassPermissions')).toEqual({ acpMode: 'auto', autoApproveAll: true });
    expect(resolveAgyAcpMode('yolo')).toEqual({ acpMode: 'auto', autoApproveAll: true });
  });

  it('normalizes both accept-edits and acceptEdits permission modes for agy', () => {
    expect(normalizeAgyPermissionMode('accept-edits')).toBe('accept-edits');
    expect(normalizeAgyPermissionMode('acceptEdits')).toBe('accept-edits');
    expect(normalizeAgyPermissionMode('auto')).toBe('auto');
    expect(normalizeAgyPermissionMode('plan')).toBe('plan');
    expect(normalizeAgyPermissionMode('bypassPermissions')).toBe('bypassPermissions');
    expect(normalizeAgyPermissionMode('default')).toBe('default');
    expect(normalizeAgyPermissionMode('unknown-mode')).toBeUndefined();
    expect(normalizeAgyPermissionMode(undefined)).toBeUndefined();
  });

  it('downloads and decrypts incoming file-event attachments for agy', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const session = {
      downloadAndDecryptAttachment: vi.fn(async () => bytes),
    };
    const fileEvent = {
      role: 'session',
      content: {
        type: 'session',
        data: {
          ev: { t: 'file', ref: 'blob-1', name: 'shot.png', size: 3, mimeType: 'image/png' },
        },
      },
    } as any;

    await expect(downloadAgyFileEventAttachment(session, fileEvent)).resolves.toEqual({
      data: bytes,
      mimeType: 'image/png',
      name: 'shot.png',
    });
    expect(session.downloadAndDecryptAttachment).toHaveBeenCalledWith('blob-1');

    const failingSession = {
      downloadAndDecryptAttachment: vi.fn(async () => null),
    };
    await expect(downloadAgyFileEventAttachment(failingSession, fileEvent)).resolves.toBeNull();
  });

  it('detects inline raster image MIME types', () => {
    expect(isAgyInlineImage('image/png')).toBe(true);
    expect(isAgyInlineImage('image/webp')).toBe(true);
    expect(isAgyInlineImage('application/pdf')).toBe(false);
    expect(isAgyInlineImage(undefined)).toBe(false);
  });
});

describe('AgyPermissionHandler', () => {
  it('auto-approves tool calls when autoApproveAll is enabled', async () => {
    const fakeSession = {
      rpcHandlerManager: { registerHandler: vi.fn() },
      updateAgentState: vi.fn(),
    } as any;
    const onRequest = vi.fn();
    const handler = new AgyPermissionHandler(fakeSession, true, onRequest);
    const result = await handler.handleToolCall('call-1', 'run_command', { command: 'ls' });
    expect(result).toEqual({ decision: 'approved' });
    expect(fakeSession.updateAgentState).not.toHaveBeenCalled();
    expect(onRequest).not.toHaveBeenCalled();
  });

  it('notifies onPermissionRequest when user approval is required', () => {
    const fakeSession = {
      rpcHandlerManager: { registerHandler: vi.fn() },
      updateAgentState: vi.fn(),
    } as any;
    const onRequest = vi.fn();
    const handler = new AgyPermissionHandler(fakeSession, false, onRequest);
    void handler.handleToolCall('call-2', 'Run ls', { command: 'ls' });
    expect(onRequest).toHaveBeenCalledWith('call-2', 'Run ls', { command: 'ls' });
  });
});

describe('ACP turnScopedLifecycle session update handlers for agy', () => {
  function createCtx(overrides: Partial<HandlerContext> = {}) {
    const emitted: unknown[] = [];
    const emitIdleStatus = vi.fn();
    const clearIdleTimeout = vi.fn();
    const setIdleTimeout = vi.fn();
    const ctx: HandlerContext = {
      transport: new DefaultTransport('agy'),
      activeToolCalls: new Set(),
      toolCallStartTimes: new Map(),
      toolCallTimeouts: new Map(),
      toolCallIdToNameMap: new Map(),
      idleTimeout: null,
      toolCallCountSincePrompt: 0,
      emit: (msg) => emitted.push(msg),
      emitIdleStatus,
      clearIdleTimeout,
      setIdleTimeout,
      turnScopedLifecycle: true,
      ...overrides,
    };
    return { ctx, emitted, emitIdleStatus, clearIdleTimeout, setIdleTimeout };
  }

  it('does not emit idle when a tool call completes or fails mid-turn', () => {
    const { ctx, emitted, emitIdleStatus } = createCtx();
    handleToolCall(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        kind: 'read',
        title: 'Read src/app.ts',
        rawInput: { path: 'src/app.ts' },
        status: 'in_progress',
      },
      ctx,
    );
    expect(emitted).toContainEqual({
      type: 'tool-call',
      callId: 'tc-1',
      toolName: 'read',
      title: 'Read src/app.ts',
      args: { path: 'src/app.ts' },
    });

    handleToolCallUpdate(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        kind: 'read',
        status: 'completed',
        rawOutput: { content: 'ok' },
      },
      ctx,
    );
    expect(emitIdleStatus).not.toHaveBeenCalled();
    expect(emitted).toContainEqual({
      type: 'tool-result',
      callId: 'tc-1',
      toolName: 'read',
      result: { content: 'ok' },
    });
  });

  it('keeps bold markdown headings as normal output instead of swallowing as thinking', () => {
    const { ctx, emitted, setIdleTimeout } = createCtx();
    handleAgentMessageChunk(
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '**Summary**\nEverything passed.' },
      },
      ctx,
    );
    expect(emitted).toEqual([{ type: 'model-output', textDelta: '**Summary**\nEverything passed.' }]);
    expect(setIdleTimeout).not.toHaveBeenCalled();
  });

  it('clears idle timeout when thought chunks arrive', () => {
    const { ctx, emitted, clearIdleTimeout } = createCtx({ turnScopedLifecycle: false });
    handleAgentThoughtChunk(
      {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Inspecting files...' },
      },
      ctx,
    );
    expect(clearIdleTimeout).toHaveBeenCalled();
    expect(emitted).toEqual([
      { type: 'event', name: 'thinking', payload: { text: 'Inspecting files...', streaming: true } },
    ]);
  });
});

describe('agy prompt composition and fork transcript backfill', () => {
  it('wraps appendSystemPrompt and change_title instruction in happy-system blocks', () => {
    const prompt = buildAgyTurnPrompt({
      message: 'Check the build',
      appendSystemPrompt: '# Options\nUse <options>.',
      includeAppendSystemPrompt: true,
      includeTitleInstruction: true,
    });
    expect(prompt).toContain('<happy-system>\n# Options\nUse <options>.\n</happy-system>');
    expect(prompt).toContain('Check the build');
    expect(prompt).toContain(AGY_TITLE_INSTRUCTION);
  });

  it('parses agy transcript.jsonl into session envelopes while stripping wrappers', () => {
    const jsonl = [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-12T10:00:00Z',
        content: '<USER_REQUEST>\n<happy-system>\nsecret\n</happy-system>\n\nHello agy\n</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T10:00:01Z',
        thinking: 'Checking repo.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"', toolSummary: '"List files"' } }],
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T10:00:02Z',
        content: 'All set.',
      }),
    ].join('\n');

    const envelopes = buildAgyBackfillEnvelopesFromJsonl(jsonl);
    expect(envelopes.map((e) => [e.role, e.ev.t])).toEqual([
      ['user', 'text'],
      ['agent', 'turn-start'],
      ['agent', 'text'],
      ['agent', 'tool-call-start'],
      ['agent', 'tool-call-end'],
      ['agent', 'text'],
      ['agent', 'turn-end'],
    ]);
    expect(envelopes[0].ev).toEqual({ t: 'text', text: 'Hello agy' });
    expect(envelopes[2].ev).toEqual({ t: 'text', text: 'Checking repo.', thinking: true });
    expect(envelopes[3].ev).toMatchObject({ t: 'tool-call-start', name: 'run_command', title: 'List files' });
    expect(envelopes[5].ev).toEqual({ t: 'text', text: 'All set.' });
  });
});

describe('buildResumeLaunch for agy', () => {
  it('builds agy --resume launch args from agyConversationId', () => {
    const launch = buildResumeLaunch(
      {
        id: 'happy-agy-1',
        active: false,
        metadata: {
          path: '/repo/project',
          flavor: 'agy',
          agyConversationId: '11111111-2222-4333-8444-555555555555',
        } as any,
      },
      { startedBy: 'daemon' },
    );
    expect(launch).toEqual({
      cwd: '/repo/project',
      args: ['agy', '--resume', '11111111-2222-4333-8444-555555555555', '--started-by', 'daemon'],
    });
  });
});
