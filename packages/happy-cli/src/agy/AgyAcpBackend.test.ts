import { describe, it, expect, vi } from 'vitest';
import {
  resolveAgyAcpMode,
  resolveAgyAcpModelCode,
  AGY_GEMINI_4_NEON_MODEL,
  AGY_ORCHESTRATOR_NEON_MODEL,
} from './constants';
import { AgyPermissionHandler, isAgyInlineImage } from './AgyAcpBackend';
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
    const handler = new AgyPermissionHandler(fakeSession, true);
    const result = await handler.handleToolCall('call-1', 'run_command', { command: 'ls' });
    expect(result).toEqual({ decision: 'approved' });
    expect(fakeSession.updateAgentState).not.toHaveBeenCalled();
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
