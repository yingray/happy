/**
 * Agy Session Runner (ACP)
 *
 * Entry point for agy (Antigravity CLI) agent sessions.
 * The daemon spawns this as:
 *   `node dist/index.mjs agy --happy-starting-mode remote --started-by daemon`
 *
 * Uses `agy acp --stdio` via Happy's AcpBackend + AcpSessionManager for full
 * streaming text, thinking, tool calls, interactive permission prompts,
 * model/effort/mode switching, image/file attachments, and session resume.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import React from 'react';
import { render, type Instance as InkInstance } from 'ink';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { AcpSessionManager } from '@/agent/acp/AcpSessionManager';
import {
  extractConfigOptionsFromPayload,
  extractCurrentModeIdFromPayload,
  extractModeStateFromPayload,
  extractModelStateFromPayload,
  mergeAcpSessionConfigIntoMetadata,
} from '@/agent/acp/sessionConfigMetadata';
import type { SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2, type PendingAttachment } from '@/utils/MessageQueue2';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { decodeBase64, encodeBase64 } from '@/api/encryption';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { projectPath } from '@/projectPath';
import { connectionState } from '@/utils/serverConnectionErrors';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { AgyDisplay } from '@/ui/ink/AgyDisplay';
import type { AgentMessage, McpServerConfig } from '@/agent/core';
import type { FileEventMessage, Metadata, Session as ApiSession } from '@/api/types';
import { parseSpecialCommand } from '@/parsers/specialCommands';
import {
  failedAttachmentsMessage,
  fileAttachmentNote,
  saveFileAttachments,
} from '@/utils/fileAttachments';
import {
  AgyPermissionHandler,
  applyAgyMode,
  createAgyAcpBackend,
  isAgyInlineImage,
} from './AgyAcpBackend';
import {
  AGY_TITLE_INSTRUCTION,
  buildAgyForkBackfillEnvelopes,
  buildAgyTurnPrompt,
} from './agyPromptAndBackfill';
import {
  AGY_GEMINI_4_NEON_MODEL,
  FALLBACK_AGY_MODEL_OPTIONS,
  normalizeAgyEffort,
  normalizeAgyPermissionMode,
  resolveAgyAcpModelCode,
} from './constants';

export interface RunAgyOptions {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  model?: string;
  effort?: string;
  permissionMode?: string;
  resume?: string;
}

type AgyTurnMode = {
  model?: string;
  effort?: string;
  permissionMode?: string;
  appendSystemPrompt?: string;
};

function ensureYoloOperatingMode(metadata: Metadata): Metadata {
  const modes = Array.isArray(metadata.operatingModes) ? [...metadata.operatingModes] : [];
  if (!modes.some((m) => m.code === 'bypassPermissions' || m.code === 'yolo')) {
    modes.push({
      code: 'bypassPermissions',
      value: 'Yolo',
      description: 'Auto-approve all tool permission requests without prompting.',
    });
  }
  return { ...metadata, operatingModes: modes };
}

export async function runAgy(opts: RunAgyOptions): Promise<void> {
  const verbose = opts.verbose === true;
  const sessionTag = randomUUID();
  connectionState.setBackend('agy');

  const log = (msg: string) => {
    logger.debug(`[agy] ${msg}`);
    if (verbose) {
      console.log(`[agy] ${msg}`);
    }
  };

  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }

  await api.getOrCreateMachine({
    machineId: settings.machineId,
    metadata: initialMachineMetadata,
  });

  const resumeConversationId = (opts.resume ?? process.env.HAPPY_FORK_AGY_CONVERSATION_ID)?.trim() || undefined;
  let selectedModel = opts.model
    ? resolveAgyAcpModelCode(opts.model)
    : resolveAgyAcpModelCode(AGY_GEMINI_4_NEON_MODEL);
  let selectedEffort = opts.effort ? normalizeAgyEffort(opts.effort) : 'high';
  let selectedPermissionMode = normalizeAgyPermissionMode(opts.permissionMode) ?? 'default';

  const forkedFromSessionId = process.env.HAPPY_FORKED_FROM_SESSION_ID || process.env.HAPPY_PARENT_SESSION_ID;
  const forkedFromMessageId = process.env.HAPPY_FORKED_FROM_MESSAGE_ID;
  const isSideChat = process.env.HAPPY_SIDE_CHAT === '1';

  const { state, metadata } = createSessionMetadata({
    flavor: 'agy',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
    dangerouslySkipPermissions: selectedPermissionMode === 'bypassPermissions' || selectedPermissionMode === 'yolo',
    ...(forkedFromSessionId ? { parentSessionId: forkedFromSessionId } : {}),
    ...(forkedFromMessageId ? { forkedFromMessageId } : {}),
    ...(isSideChat ? { isSideChat: true } : {}),
  });
  metadata.models = FALLBACK_AGY_MODEL_OPTIONS.map((m) => ({
    code: resolveAgyAcpModelCode(m.code),
    value: m.value,
  }));
  metadata.currentModelCode = selectedModel;
  metadata.currentThoughtLevelCode = selectedEffort;
  metadata.currentOperatingModeCode = selectedPermissionMode;
  metadata.capabilities = {
    ...(metadata.capabilities ?? {}),
    fileAttachments: true,
  };
  if (resumeConversationId) {
    metadata.agyConversationId = resumeConversationId;
  }

  // Reconnect to an existing Happy session when launched via daemon resume-in-place.
  const reconnectSessionId = process.env.HAPPY_RECONNECT_SESSION_ID;
  const reconnectKeyBase64 = process.env.HAPPY_RECONNECT_ENCRYPTION_KEY;
  const reconnectVariant = process.env.HAPPY_RECONNECT_ENCRYPTION_VARIANT as 'legacy' | 'dataKey' | undefined;
  const reconnectSeq = process.env.HAPPY_RECONNECT_SEQ;
  const reconnectMetadataVersion = process.env.HAPPY_RECONNECT_METADATA_VERSION;
  const reconnectAgentStateVersion = process.env.HAPPY_RECONNECT_AGENT_STATE_VERSION;

  let response: ApiSession | null;
  if (reconnectSessionId && reconnectKeyBase64 && reconnectVariant) {
    log(`Reconnecting to existing Happy session ${reconnectSessionId}`);
    response = {
      id: reconnectSessionId,
      seq: parseInt(reconnectSeq || '0', 10),
      encryptionKey: decodeBase64(reconnectKeyBase64),
      encryptionVariant: reconnectVariant,
      metadata,
      metadataVersion: parseInt(reconnectMetadataVersion || '0', 10),
      agentState: state,
      agentStateVersion: parseInt(reconnectAgentStateVersion || '0', 10),
    };
  } else {
    response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
    if (response) {
      log(`Happy Session ID: ${response.id}`);
    }
  }

  let session: ApiSessionClient;
  let permissionHandler: AgyPermissionHandler | null = null;
  let archivedRemotely = false;
  const attachFileEventListener = (target: ApiSessionClient) => {
    target.onFileEvent((fileEvent) => {
      const ev = fileEvent.content.data.ev;
      log(`File event received: ${ev.name} (${ev.size} bytes)`);
      target.trackAttachmentDownload(downloadAgyFileEventAttachment(target, fileEvent));
    });
  };
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      session = newSession;
      permissionHandler?.updateSession(newSession);
      attachFileEventListener(newSession);
    },
  });
  session = initialSession;
  attachFileEventListener(session);

  if (reconnectSessionId) {
    session.suppressNextArchiveSignal();
    session.skipExistingMessages();
    session.updateMetadata((meta) => ({
      ...meta,
      lifecycleState: 'running',
      archivedBy: undefined,
      capabilities: { ...meta.capabilities, fileAttachments: true },
    }));
  }

  if (response) {
    try {
      await notifyDaemonSessionStarted(response.id, metadata, {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
      });
    } catch (error) {
      logger.debug('[agy] Failed to report session to daemon:', error);
    }
  }

  const sessionManager = new AcpSessionManager();
  const messageQueue = new MessageQueue2<AgyTurnMode>((mode) =>
    JSON.stringify([mode.model ?? '', mode.effort ?? '', mode.permissionMode ?? '', mode.appendSystemPrompt ?? '']),
  );
  let shouldExit = false;
  let abortController = new AbortController();
  let abortInProgress: Promise<void> | null = null;
  let turnAborted = false;
  let thinking = false;
  let inTurn = false;
  let errorReportedForCurrentTurn = false;
  let availableModelCodes: string[] = (metadata.models ?? []).map((item) => item.code);

  const sendReady = () => {
    session.sendSessionEvent({ type: 'ready' });
    try {
      api.push().sendSessionNotification({
        kind: 'done',
        metadata: session.getMetadata(),
        data: {
          sessionId: session.sessionId,
          type: 'ready',
          provider: 'agy',
        },
      });
    } catch (pushError) {
      logger.debug('[agy] Failed to send ready push:', pushError);
    }
  };

  permissionHandler = new AgyPermissionHandler(
    session,
    selectedPermissionMode === 'bypassPermissions' || selectedPermissionMode === 'yolo',
    (toolCallId, toolName) => {
      try {
        api.push().sendSessionNotification({
          kind: 'permission',
          metadata: session.getMetadata(),
          data: {
            sessionId: session.sessionId,
            requestId: toolCallId,
            tool: toolName,
            type: 'permission_request',
            provider: 'agy',
          },
        });
      } catch (pushError) {
        logger.debug('[agy] Failed to send permission push:', pushError);
      }
    },
  );
  // Drop any permission requests left in agent state from a previous CLI process.
  permissionHandler.reset('Previous CLI process exited before responding');

  // Start Happy MCP server (change_title) and expose it to agy via stdio bridge.
  const happyServer = await startHappyServer(session);
  const bridgeEntrypoint = join(projectPath(), 'bin', 'happy-mcp.mjs');
  const mcpServers: Record<string, McpServerConfig> = {
    happy: {
      command: process.execPath,
      args: ['--no-warnings', '--no-deprecation', bridgeEntrypoint, '--url', happyServer.url],
    },
  };

  const backend = createAgyAcpBackend({
    cwd: process.cwd(),
    permissionHandler,
    mcpServers,
    resumeSessionId: resumeConversationId,
    appendSystemPrompt: AGY_TITLE_INSTRUCTION,
    turnScopedLifecycle: true,
    verbose,
  });

  // Terminal UI (only with a real TTY; the daemon runs headless).
  const messageBuffer = new MessageBuffer();
  const hasTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  let inkInstance: InkInstance | null = null;

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      session.sendSessionProtocolMessage(envelope);
    }
  };

  const applyAcpConfigEvent = (payload: unknown) => {
    const configOptions = extractConfigOptionsFromPayload(payload);
    const modes = extractModeStateFromPayload(payload);
    const models = extractModelStateFromPayload(payload);
    const currentModeId = extractCurrentModeIdFromPayload(payload);
    if (!configOptions && !modes && !models && !currentModeId) return;

    session.updateMetadata((curr) => {
      const merged = ensureYoloOperatingMode(
        mergeAcpSessionConfigIntoMetadata(curr, {
          configOptions,
          modes,
          models,
          currentModeId,
        }),
      );
      if (Array.isArray(merged.models) && merged.models.length > 0) {
        availableModelCodes = merged.models.map((item) => item.code);
      }
      if (selectedPermissionMode === 'bypassPermissions' || selectedPermissionMode === 'yolo') {
        merged.currentOperatingModeCode = selectedPermissionMode;
      }
      return merged;
    });
    inkInstance?.rerender(React.createElement(DisplayComponent));
  };

  const onBackendMessage = (msg: AgentMessage) => {
    if (verbose) {
      log(`Backend message: ${JSON.stringify(msg).slice(0, 200)}`);
    }

    if (
      msg.type === 'event' &&
      (msg.name === 'session_metadata' ||
        msg.name === 'config_options_update' ||
        msg.name === 'config_option_update' ||
        msg.name === 'current_mode_update' ||
        msg.name === 'modes_update' ||
        msg.name === 'models_update')
    ) {
      applyAcpConfigEvent(msg.payload);
      return;
    }

    if (msg.type === 'event' && msg.name === 'available_commands' && Array.isArray(msg.payload)) {
      const commandNames = Array.from(
        new Set(
          msg.payload
            .map((entry: unknown) => (entry && typeof entry === 'object' ? (entry as { name?: unknown }).name : undefined))
            .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
            .map((name) => name.trim().replace(/^\/+/, '')),
        ),
      );
      if (commandNames.length > 0) {
        session.updateMetadata((curr) => ({
          ...curr,
          slashCommands: commandNames,
        }));
      }
      return;
    }

    if (msg.type === 'event' && msg.name === 'session_info_update' && msg.payload && typeof msg.payload === 'object') {
      const title = (msg.payload as { title?: unknown }).title;
      if (typeof title === 'string' && title.trim()) {
        session.updateMetadata((curr) => {
          if (curr.summary?.text?.trim()) return curr;
          return {
            ...curr,
            summary: { text: title.trim(), updatedAt: Date.now() },
          };
        });
      }
      return;
    }

    if (msg.type === 'model-output' && msg.textDelta) {
      messageBuffer.addMessage(msg.textDelta, 'assistant');
    } else if (msg.type === 'status') {
      if (msg.status === 'error' && msg.detail) {
        messageBuffer.addMessage(`Error: ${msg.detail}`, 'status');
      }
      // Keep `thinking` strictly turn-scoped: never flicker to false mid-turn on stray idle events.
      if (!inTurn || msg.status === 'running' || msg.status === 'error' || msg.status === 'stopped') {
        const nextThinking = msg.status === 'running';
        if (thinking !== nextThinking) {
          thinking = nextThinking;
          session.keepAlive(thinking, 'remote');
        }
      }
    }

    const envelopes = sessionManager.mapMessage(msg);
    sendEnvelopes(envelopes);
    if (msg.type === 'status' && msg.status === 'error' && envelopes.length === 0) {
      session.sendSessionEvent({
        type: 'message',
        message: `Antigravity error: ${msg.detail?.trim() || 'The agent stopped because of an unknown error.'}`,
      });
    }
    if (msg.type === 'status' && msg.status === 'error') {
      errorReportedForCurrentTurn = true;
    }
  };

  backend.onMessage(onBackendMessage);

  const applyModelAndEffort = async (nextModel: string, nextEffort?: string) => {
    const resolvedModel = resolveAgyAcpModelCode(nextModel);
    const resolvedEffort = nextEffort ? normalizeAgyEffort(nextEffort) : selectedEffort;
    if (resolvedModel !== selectedModel) {
      selectedModel = resolvedModel;
      const ok = await backend.setSessionConfigOption('model', resolvedModel);
      if (!ok) {
        await backend.setSessionModel(resolvedModel);
      }
    }
    if (nextEffort !== undefined && resolvedEffort !== selectedEffort) {
      selectedEffort = resolvedEffort;
      await backend.setSessionConfigOption('thought_level', resolvedEffort);
    }
    session.updateMetadata((curr) => ({
      ...curr,
      currentModelCode: selectedModel,
      currentThoughtLevelCode: selectedEffort,
    }));
    if (hasTTY) {
      messageBuffer.addMessage(`[MODEL:${selectedModel} (${selectedEffort})]`, 'system');
    }
  };

  const DisplayComponent = () =>
    React.createElement(AgyDisplay, {
      messageBuffer,
      logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
      currentModel: `${selectedModel} (${selectedEffort})`,
      availableModels: availableModelCodes,
      onSelectModel: (chosen: string) => {
        void applyModelAndEffort(chosen).then(() => {
          messageBuffer.addMessage(`Switched model to ${selectedModel}`, 'status');
        });
      },
      onExit: async () => {
        logger.debug('[agy] Exiting agent via Ctrl-C');
        shouldExit = true;
        await handleAbort();
      },
    });

  if (hasTTY) {
    inkInstance = render(React.createElement(DisplayComponent), {
      exitOnCtrlC: false,
      patchConsole: false,
    });
    messageBuffer.addMessage(`[MODEL:${selectedModel} (${selectedEffort})]`, 'system');

    process.stdin.resume();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.setEncoding('utf8');
  }

  let lastRemoteModel: string | undefined;
  let lastRemoteEffort: string | null | undefined;
  let lastRemotePermissionMode: string | undefined;
  let currentAppendSystemPrompt: string | undefined;

  session.onUserMessage((message) => {
    void (async () => {
      const attachments = await session.drainAttachmentsForUserMessage();
      const text = message.content.text ?? '';
      if (!text && attachments.length === 0) return;

      let nextPermissionMode = selectedPermissionMode;
      if (message.meta?.permissionMode) {
        const mode = normalizeAgyPermissionMode(message.meta.permissionMode);
        if (mode && mode !== lastRemotePermissionMode) {
          lastRemotePermissionMode = mode;
          nextPermissionMode = mode;
        }
      }

      const incomingModel = Object.prototype.hasOwnProperty.call(message.meta ?? {}, 'model')
        ? message.meta?.model
        : undefined;
      const incomingEffort = Object.prototype.hasOwnProperty.call(message.meta ?? {}, 'effort')
        ? message.meta?.effort
        : undefined;
      if (Object.prototype.hasOwnProperty.call(message.meta ?? {}, 'appendSystemPrompt')) {
        currentAppendSystemPrompt = message.meta?.appendSystemPrompt || undefined;
      }

      let nextModel = selectedModel;
      let nextEffort = selectedEffort;
      if (incomingModel && incomingModel !== lastRemoteModel) {
        lastRemoteModel = incomingModel;
        nextModel = resolveAgyAcpModelCode(incomingModel);
      }
      if (incomingEffort !== undefined && incomingEffort !== lastRemoteEffort) {
        lastRemoteEffort = incomingEffort;
        if (typeof incomingEffort === 'string' && incomingEffort) {
          nextEffort = normalizeAgyEffort(incomingEffort);
        }
      }

      const trimmedText = text.trim();
      if (/^\/models$/i.test(trimmedText)) {
        const listText = availableModelCodes
          .map((code, idx) => `${idx + 1}. ${code}${code === selectedModel ? ` ✓` : ''}`)
          .join('\n');
        const reply = `Available Antigravity models:\n${listText}\n\nUse \`/model <number or name>\` or the model picker to switch.`;
        messageBuffer.addMessage(reply, 'status');
        session.sendSessionEvent({ type: 'message', message: reply });
        sendReady();
        return;
      }

      const slashModelMatch = /^\/model\s+(.+)$/i.exec(trimmedText);
      if (slashModelMatch) {
        const rawArg = slashModelMatch[1].trim();
        const numericIndex = /^\d+$/.test(rawArg) ? Number(rawArg) - 1 : -1;
        if (numericIndex >= 0 && numericIndex < availableModelCodes.length) {
          await applyModelAndEffort(availableModelCodes[numericIndex]);
        } else {
          const parts = rawArg.split(/\s+/);
          const maybeEffort = parts.length > 1 ? parts[parts.length - 1].toLowerCase() : '';
          if (['low', 'medium', 'high', 'xhigh'].includes(maybeEffort)) {
            await applyModelAndEffort(parts.slice(0, -1).join(' '), maybeEffort);
          } else {
            await applyModelAndEffort(rawArg);
          }
        }
        const confirmMsg = `Switched Antigravity model to: ${selectedModel} (${selectedEffort})`;
        messageBuffer.addMessage(confirmMsg, 'status');
        session.sendSessionEvent({ type: 'message', message: confirmMsg });
        sendReady();
        return;
      }

      messageBuffer.addMessage(text || `[${attachments.length} attachment(s)]`, 'user');
      const turnMode: AgyTurnMode = {
        model: nextModel,
        effort: nextEffort,
        permissionMode: nextPermissionMode,
        appendSystemPrompt: currentAppendSystemPrompt,
      };
      if (parseSpecialCommand(text).type === 'clear') {
        messageQueue.pushIsolateAndClear(text, turnMode, attachments);
      } else {
        messageQueue.push(text, turnMode, attachments);
      }
    })().catch((error) => {
      logger.debug('[agy] Failed to handle user message:', error);
    });
  });

  session.keepAlive(thinking, 'remote');
  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
  }, 2000);

  let acpSessionId: string | null = null;

  async function handleAbort() {
    if (abortInProgress) {
      await abortInProgress;
      return;
    }
    log('Abort requested');
    abortInProgress = (async () => {
      const wasInTurn = inTurn;
      if (wasInTurn) {
        turnAborted = true;
      }
      permissionHandler?.abortAll();
      try {
        if (acpSessionId && wasInTurn) {
          await backend.cancel(acpSessionId);
        }
      } catch (error) {
        logger.debug('[agy] Abort failed:', error);
      } finally {
        thinking = false;
        session.keepAlive(false, 'remote');
        abortController.abort();
        abortController = new AbortController();
      }
    })();
    try {
      await abortInProgress;
    } finally {
      abortInProgress = null;
    }
  }

  const requestShutdown = (reason: string, remoteArchive = false) => {
    if (shouldExit) return;
    log(`Shutting down: ${reason}`);
    if (remoteArchive) {
      archivedRemotely = true;
    }
    shouldExit = true;
    messageQueue.close();
    void handleAbort();
  };

  session.on('archived', () => {
    requestShutdown('Session archived from app', true);
  });

  const handleSignal = () => {
    requestShutdown('Received termination signal');
  };
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    requestShutdown('Kill session RPC');
    if (abortInProgress) {
      await abortInProgress;
    }
  });

  try {
    await backend.startSession();
    acpSessionId = backend.getAcpSessionId();
    log(`ACP backend ready (sessionId=${acpSessionId ?? 'unknown'})`);

    if (acpSessionId) {
      session.updateMetadata((curr) => ({
        ...curr,
        agyConversationId: acpSessionId!,
      }));
    }

    // Apply initial CLI/spawn options to the live ACP session.
    if (opts.model) {
      const ok = await backend.setSessionConfigOption('model', selectedModel);
      if (!ok) await backend.setSessionModel(selectedModel);
    }
    if (opts.effort) {
      await backend.setSessionConfigOption('thought_level', selectedEffort);
    }
    if (opts.permissionMode) {
      await applyAgyMode(backend, permissionHandler, opts.permissionMode);
    }

    // Backfill parent transcript into UI for regular forks (side chats and reconnects skip).
    const forkConversationId = process.env.HAPPY_FORK_AGY_CONVERSATION_ID?.trim();
    if (!reconnectSessionId && forkConversationId && !isSideChat) {
      try {
        const backfill = await buildAgyForkBackfillEnvelopes(forkConversationId);
        if (backfill.length > 0) {
          sendEnvelopes(backfill);
          log(`Backfilled ${backfill.length} historical envelopes from forked conversation ${forkConversationId}`);
        }
      } catch (error) {
        logger.debug('[agy] Failed to backfill forked conversation history:', error);
      }
    }

    let lastInjectedAppendSystemPrompt: string | undefined;
    let titleInstructionSent = Boolean(resumeConversationId) || backend.hasAppendedSystemPrompt();

    while (!shouldExit) {
      const waitSignal = abortController.signal;
      const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
      if (!batch) {
        if (shouldExit) break;
        if (waitSignal.aborted) continue;
        break;
      }

      if (parseSpecialCommand(batch.message).type === 'clear') {
        log('Handling /clear command - starting fresh ACP session');
        try {
          acpSessionId = await backend.startNewSession();
          const ok = await backend.setSessionConfigOption('model', selectedModel);
          if (!ok) await backend.setSessionModel(selectedModel);
          await backend.setSessionConfigOption('thought_level', selectedEffort);
          await applyAgyMode(backend, permissionHandler, selectedPermissionMode);
          session.updateMetadata((curr) => ({
            ...curr,
            agyConversationId: acpSessionId!,
          }));
          sessionManager.resetPlan();
          permissionHandler.reset('Context was reset');
          lastInjectedAppendSystemPrompt = undefined;
          titleInstructionSent = backend.hasAppendedSystemPrompt();
          thinking = false;
          session.keepAlive(false, 'remote');
          messageBuffer.addMessage('Context was reset', 'status');
          session.sendSessionEvent({ type: 'message', message: 'Context was reset' });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          session.sendSessionEvent({ type: 'message', message: `Failed to reset context: ${msg}` });
        }
        sendReady();
        continue;
      }

      const turnMode = batch.mode;
      if (turnMode.permissionMode && turnMode.permissionMode !== selectedPermissionMode) {
        selectedPermissionMode = turnMode.permissionMode;
        await applyAgyMode(backend, permissionHandler, selectedPermissionMode);
        session.updateMetadata((curr) => ({
          ...curr,
          currentOperatingModeCode: selectedPermissionMode,
        }));
      }
      if (turnMode.model && turnMode.model !== selectedModel) {
        await applyModelAndEffort(turnMode.model, turnMode.effort);
      } else if (turnMode.effort && turnMode.effort !== selectedEffort) {
        await applyModelAndEffort(selectedModel, turnMode.effort);
      }

      const includeAppendSystemPrompt = Boolean(
        turnMode.appendSystemPrompt && turnMode.appendSystemPrompt !== lastInjectedAppendSystemPrompt,
      );
      const includeTitleInstruction = !titleInstructionSent;
      const composedMessage = buildAgyTurnPrompt({
        message: batch.message,
        appendSystemPrompt: turnMode.appendSystemPrompt,
        includeAppendSystemPrompt,
        includeTitleInstruction,
      });

      const { text: promptText, imageBlocks } = await prepareAgyPrompt(
        composedMessage,
        batch.attachments,
        session,
      );

      log(`Incoming prompt: ${promptText.slice(0, 200)}`);
      errorReportedForCurrentTurn = false;
      turnAborted = false;
      inTurn = true;
      thinking = true;
      session.keepAlive(true, 'remote');
      sendEnvelopes(sessionManager.startTurn());
      try {
        await backend.sendPrompt(acpSessionId ?? process.cwd(), promptText, imageBlocks);
        if (includeAppendSystemPrompt) {
          lastInjectedAppendSystemPrompt = turnMode.appendSystemPrompt;
        }
        if (includeTitleInstruction) {
          titleInstructionSent = true;
        }
        if (turnAborted) {
          sendEnvelopes(sessionManager.endTurn('cancelled'));
          messageBuffer.addMessage('Aborted by user', 'status');
          session.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
        } else {
          sendEnvelopes(sessionManager.endTurn('completed'));
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (turnAborted) {
          sendEnvelopes(sessionManager.endTurn('cancelled'));
          messageBuffer.addMessage('Aborted by user', 'status');
          session.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
        } else {
          if (!errorReportedForCurrentTurn) {
            session.sendSessionEvent({ type: 'message', message: `Antigravity error: ${msg}` });
            errorReportedForCurrentTurn = true;
          }
          log(`Turn ended: ${msg}`);
          sendEnvelopes(sessionManager.endTurn('failed'));
        }
      } finally {
        inTurn = false;
        turnAborted = false;
        thinking = false;
        session.keepAlive(false, 'remote');
        sendReady();
      }
    }
  } finally {
    process.off('SIGTERM', handleSignal);
    process.off('SIGINT', handleSignal);
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();
    permissionHandler?.reset('Aborted');
    happyServer.stop();

    backend.offMessage(onBackendMessage);
    await backend.dispose();
    inkInstance?.unmount();

    try {
      if (!archivedRemotely) {
        session.updateMetadata((currentMetadata) => ({
          ...currentMetadata,
          lifecycleState: 'archived',
          lifecycleStateSince: Date.now(),
          archivedBy: 'cli',
          archiveReason: 'Session ended',
        }));
      }
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug('[agy] Session close failed:', error);
    }
  }
}

export async function downloadAgyFileEventAttachment(
  session: Pick<ApiSessionClient, 'downloadAndDecryptAttachment'>,
  fileEvent: FileEventMessage,
): Promise<PendingAttachment | null> {
  const ev = fileEvent.content.data.ev;
  try {
    const decrypted = await session.downloadAndDecryptAttachment(ev.ref);
    if (!decrypted) {
      logger.debug(`[agy] Failed to decrypt attachment: ${ev.name}`);
      return null;
    }
    return {
      data: decrypted,
      mimeType: ev.mimeType ?? 'image/jpeg',
      name: ev.name,
    };
  } catch (error) {
    logger.debug(`[agy] Failed to download attachment: ${ev.name}`, { error });
    return null;
  }
}

async function prepareAgyPrompt(
  text: string,
  attachments: PendingAttachment[] | undefined,
  session: ApiSessionClient,
): Promise<{ text: string; imageBlocks: ContentBlock[] }> {
  if (!attachments || attachments.length === 0) {
    return { text, imageBlocks: [] };
  }

  const imageBlocks: ContentBlock[] = [];
  const otherFiles: PendingAttachment[] = [];

  for (const att of attachments) {
    if (isAgyInlineImage(att.mimeType)) {
      imageBlocks.push({
        type: 'image',
        data: Buffer.from(att.data).toString('base64'),
        mimeType: att.mimeType,
      });
    } else {
      otherFiles.push(att);
    }
  }

  if (otherFiles.length === 0) {
    return { text, imageBlocks };
  }

  const saved = await saveFileAttachments(otherFiles, { sessionId: session.sessionId });
  if (saved.failed > 0) {
    session.sendSessionEvent({
      type: 'message',
      message: failedAttachmentsMessage(saved.failed),
    });
  }
  if (saved.files.length === 0) {
    return { text, imageBlocks };
  }
  const note = fileAttachmentNote(saved.files);
  return {
    text: text ? `${text}\n\n${note}` : note,
    imageBlocks,
  };
}
