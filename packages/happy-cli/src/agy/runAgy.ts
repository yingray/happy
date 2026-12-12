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
import { encodeBase64 } from '@/api/encryption';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { projectPath } from '@/projectPath';
import { connectionState } from '@/utils/serverConnectionErrors';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { AgyDisplay } from '@/ui/ink/AgyDisplay';
import type { AgentMessage, McpServerConfig } from '@/agent/core';
import type { Metadata, PermissionMode } from '@/api/types';
import { normalizeRemotePermissionMode } from '@/claude/utils/permissionMode';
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
  DEFAULT_AGY_EFFORT,
  FALLBACK_AGY_MODEL_OPTIONS,
  normalizeAgyEffort,
  resolveAgyAcpModelCode,
} from './constants';

export interface RunAgyOptions {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  resume?: string;
}

type AgyTurnMode = {
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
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
  let selectedPermissionMode: PermissionMode = opts.permissionMode ?? 'default';

  const { state, metadata } = createSessionMetadata({
    flavor: 'agy',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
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
  if (process.env.HAPPY_SIDE_CHAT === '1') {
    metadata.isSideChat = true;
  }
  if (process.env.HAPPY_PARENT_SESSION_ID) {
    metadata.parentSessionId = process.env.HAPPY_PARENT_SESSION_ID;
  }
  if (process.env.HAPPY_FORKED_FROM_MESSAGE_ID) {
    metadata.forkedFromMessageId = process.env.HAPPY_FORKED_FROM_MESSAGE_ID;
  }

  const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
  if (response) {
    log(`Happy Session ID: ${response.id}`);
  }

  let session: ApiSessionClient;
  let permissionHandler: AgyPermissionHandler | null = null;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      session = newSession;
      permissionHandler?.updateSession(newSession);
    },
  });
  session = initialSession;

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
  let lastRemotePermissionMode: PermissionMode | undefined;
  let currentAppendSystemPrompt: string | undefined;

  session.onUserMessage((message) => {
    void (async () => {
      const attachments = await session.drainAttachmentsForUserMessage();
      const text = message.content.text ?? '';
      if (!text && attachments.length === 0) return;

      let nextPermissionMode = selectedPermissionMode;
      if (message.meta?.permissionMode) {
        const mode = normalizeRemotePermissionMode(message.meta.permissionMode);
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
      messageQueue.push(
        text,
        {
          model: nextModel,
          effort: nextEffort,
          permissionMode: nextPermissionMode,
          appendSystemPrompt: currentAppendSystemPrompt,
        },
        attachments,
      );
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
    log('Abort requested');
    permissionHandler?.reset('Aborted');
    try {
      if (acpSessionId) {
        await backend.cancel(acpSessionId);
      }
    } catch (error) {
      logger.debug('[agy] Abort failed:', error);
    }
    inTurn = false;
    thinking = false;
    session.keepAlive(false, 'remote');
    abortController.abort();
    abortController = new AbortController();
  }

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    shouldExit = true;
    messageQueue.close();
    await handleAbort();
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

    // Backfill parent transcript into UI for regular forks (side chats start empty).
    const forkConversationId = process.env.HAPPY_FORK_AGY_CONVERSATION_ID?.trim();
    const isSideChat = process.env.HAPPY_SIDE_CHAT === '1';
    if (forkConversationId && !isSideChat) {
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
    let titleInstructionSent = Boolean(resumeConversationId);

    while (!shouldExit) {
      const waitSignal = abortController.signal;
      const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
      if (!batch) {
        if (shouldExit) break;
        if (waitSignal.aborted) continue;
        break;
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
        sendEnvelopes(sessionManager.endTurn('completed'));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!errorReportedForCurrentTurn) {
          session.sendSessionEvent({ type: 'message', message: `Antigravity error: ${msg}` });
          errorReportedForCurrentTurn = true;
        }
        log(`Turn ended: ${msg}`);
        sendEnvelopes(sessionManager.endTurn('failed'));
      } finally {
        inTurn = false;
        thinking = false;
        session.keepAlive(false, 'remote');
        sendReady();
      }
    }
  } finally {
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();
    permissionHandler?.reset('Aborted');
    happyServer.stop();

    backend.offMessage(onBackendMessage);
    await backend.dispose();
    inkInstance?.unmount();

    try {
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        lifecycleState: 'archived',
        lifecycleStateSince: Date.now(),
        archivedBy: 'cli',
        archiveReason: 'Session ended',
      }));
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug('[agy] Session close failed:', error);
    }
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
