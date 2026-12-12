/**
 * AgyAcpBackend — Antigravity ACP integration for Happy CLI.
 *
 * Drives `agy acp --stdio` via Happy's shared AcpBackend, wiring:
 * - Permission requests through BasePermissionHandler (with Yolo auto-approve)
 * - Model / thought_level / mode config updates via ACP setSessionConfigOption
 * - Session resume (`session/resume` / `session/load`) and fork (`agyForkSession`)
 */

import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  type Agent,
  type Client,
  type ContentBlock,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type { ApiSessionClient } from '@/api/apiSession';
import { AcpBackend, type AcpPermissionHandler } from '@/agent/acp/AcpBackend';
import type { McpServerConfig } from '@/agent/core';
import { DefaultTransport } from '@/agent/transport';
import { BasePermissionHandler, type PermissionResult } from '@/utils/BasePermissionHandler';
import { logger } from '@/ui/logger';
import { resolveAgyAcpMode, resolveAgyBin } from './constants';

export class AgyPermissionHandler extends BasePermissionHandler implements AcpPermissionHandler {
  private autoApproveAll: boolean;
  private onPermissionRequest?: (toolCallId: string, toolName: string, input: unknown) => void;

  constructor(
    session: ApiSessionClient,
    autoApproveAll = false,
    onPermissionRequest?: (toolCallId: string, toolName: string, input: unknown) => void,
  ) {
    super(session);
    this.autoApproveAll = autoApproveAll;
    this.onPermissionRequest = onPermissionRequest;
  }

  protected getLogPrefix(): string {
    return '[agy]';
  }

  setAutoApproveAll(enabled: boolean): void {
    this.autoApproveAll = enabled;
  }

  async handleToolCall(toolCallId: string, toolName: string, input: unknown): Promise<PermissionResult> {
    if (this.autoApproveAll) {
      logger.debug(`[agy] Auto-approving tool ${toolName} (${toolCallId}) in yolo mode`);
      return { decision: 'approved' };
    }

    return new Promise<PermissionResult>((resolve, reject) => {
      this.pendingRequests.set(toolCallId, {
        resolve,
        reject,
        toolName,
        input,
      });
      this.addPendingRequestToState(toolCallId, toolName, input);
      this.onPermissionRequest?.(toolCallId, toolName, input);
      logger.debug(`[agy] Permission requested for tool ${toolName} (${toolCallId})`);
    });
  }
}

export interface CreateAgyAcpBackendOptions {
  cwd: string;
  permissionHandler: AgyPermissionHandler;
  mcpServers?: Record<string, McpServerConfig>;
  resumeSessionId?: string;
  appendSystemPrompt?: string;
  turnScopedLifecycle?: boolean;
  verbose?: boolean;
  command?: string;
}

export function createAgyAcpBackend(opts: CreateAgyAcpBackendOptions): AcpBackend {
  return new AcpBackend({
    agentName: 'agy',
    cwd: opts.cwd,
    command: opts.command ?? resolveAgyBin(),
    args: ['acp', '--stdio', '--add-dir', opts.cwd],
    mcpServers: opts.mcpServers,
    permissionHandler: opts.permissionHandler,
    transportHandler: new DefaultTransport('agy'),
    resumeSessionId: opts.resumeSessionId,
    appendSystemPrompt: opts.appendSystemPrompt,
    turnScopedLifecycle: opts.turnScopedLifecycle ?? true,
    verbose: opts.verbose,
  });
}

export async function applyAgyMode(
  backend: AcpBackend,
  permissionHandler: AgyPermissionHandler,
  happyPermissionMode: string | undefined,
): Promise<void> {
  const { acpMode, autoApproveAll } = resolveAgyAcpMode(happyPermissionMode);
  permissionHandler.setAutoApproveAll(autoApproveAll);
  const setByConfig = await backend.setSessionConfigOption('mode', acpMode);
  if (!setByConfig) {
    await backend.setSessionMode(acpMode);
  }
}

export type AgyForkSessionParams = {
  directory: string;
  agyConversationId: string;
  command?: string;
  timeoutMs?: number;
};

/**
 * Fork an existing Antigravity conversation using a short-lived `agy acp --stdio` process.
 */
export async function agyForkSession(
  params: AgyForkSessionParams,
): Promise<{ type: 'success'; newAgyConversationId: string }> {
  const command = params.command ?? resolveAgyBin();
  const timeoutMs = params.timeoutMs ?? 20_000;
  const child = spawn(command, ['acp', '--stdio', '--add-dir', params.directory], {
    cwd: params.directory,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const cleanup = () => {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  };

  try {
    if (!child.stdin || !child.stdout) {
      throw new Error('Failed to open stdio pipes to agy acp');
    }
    const stdin = child.stdin;
    const stdout = child.stdout;

    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        return new Promise((resolve, reject) => {
          stdin.write(chunk, (err) => (err ? reject(err) : resolve()));
        });
      },
      close() {
        return new Promise((resolve) => stdin.end(resolve));
      },
    });

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        stdout.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
        stdout.on('end', () => controller.close());
        stdout.on('error', (err) => controller.error(err));
      },
    });

    const stream = ndJsonStream(writable, readable);
    const client: Client = {
      sessionUpdate: async (_notification: SessionNotification) => {},
      requestPermission: async (_req: RequestPermissionRequest): Promise<RequestPermissionResponse> => ({
        outcome: { outcome: 'cancelled' },
      }),
    };

    const connection = new ClientSideConnection((_agent: Agent) => client, stream);

    const run = async () => {
      await connection.initialize({
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'happy-cli-fork', version: '1.0.0' },
      });
      if (typeof connection.unstable_forkSession !== 'function') {
        throw new Error('Antigravity ACP SDK does not expose session/fork');
      }
      const forked = await connection.unstable_forkSession({
        sessionId: params.agyConversationId,
        cwd: params.directory,
        mcpServers: [],
      });
      if (!forked?.sessionId) {
        throw new Error('Antigravity ACP session/fork did not return a sessionId');
      }
      return { type: 'success' as const, newAgyConversationId: forked.sessionId };
    };

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Antigravity fork timed out')), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } finally {
    cleanup();
  }
}

export type AgyPromptBlocks = {
  text: string;
  imageBlocks: ContentBlock[];
};

const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isAgyInlineImage(mimeType: string | undefined): boolean {
  return Boolean(mimeType && INLINE_IMAGE_TYPES.has(mimeType.toLowerCase()));
}
