import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeRemote } from './claudeRemote';
import { claudeRemoteLauncher, MODE_SWITCH_EXIT_GRACE_MS, MODE_SWITCH_FORCED_RESTART_MESSAGE } from './claudeRemoteLauncher';
import { closeClaudeTurnWithStatus, mapClaudeLogMessageToSessionEnvelopes, type ClaudeSessionProtocolState } from './utils/sessionProtocolMapper';
import { CLAUDE_LOGIN_EXPIRED_MESSAGE } from './utils/providerAuth';
import type { SessionEnvelope } from '@slopus/happy-wire';
import { saveFileAttachments } from '@/utils/fileAttachments';

// Exercise the real outgoing queue, SDK converter and protocol mapper without
// a terminal, credential store, provider process, relay or push service.
vi.mock('./claudeRemote', () => ({ claudeRemote: vi.fn() }));
vi.mock('ink', () => ({ render: vi.fn() }));
vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: vi.fn() }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('@/ui/messageFormatterInk', () => ({ formatClaudeMessageForInk: vi.fn() }));
vi.mock('@/utils/terminalStdinCleanup', () => ({ cleanupStdinAfterInk: vi.fn() }));
vi.mock('node:child_process', () => ({ execSync: () => 'fixture-branch' }));
// Never write fixture files into the real Happy home folder.
vi.mock('@/utils/fileAttachments', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/utils/fileAttachments')>(),
    saveFileAttachments: vi.fn(async (files: Array<{ name: string; data: Uint8Array }>) => ({
        files: files.map((file, index) => ({ path: `/fixture/attachments/${index}/${file.name}`, name: file.name, size: file.data.length })),
        failed: 0,
    })),
}));
vi.mock('./utils/permissionHandler', () => ({
    PermissionHandler: class {
        reset = vi.fn();
        setOnPermissionRequest = vi.fn();
        getResponseLookup = () => new Map();
        handleToolCall = vi.fn();
        handleModeChange = vi.fn();
    },
}));

function fixture() {
    const handlers = new Map<string, () => Promise<void>>();
    const state: ClaudeSessionProtocolState = { currentTurnId: null };
    const envelopes: SessionEnvelope[] = [];
    const session = {
        sessionId: 'fixture-session', path: '/fixture/project', hookSettingsPath: '/fixture/settings.json',
        queue: { size: () => 0 },
        consumeOneTimeFlags: vi.fn(),
        api: { push: () => ({ sendSessionNotification: notification }) },
        client: {
            sessionId: 'fixture-happy-session',
            rpcHandlerManager: { registerHandler: (name: string, handler: () => Promise<void>) => handlers.set(name, handler) },
            getMetadata: () => ({}),
            sendSessionEvent: vi.fn(),
            sendClaudeSessionMessage: vi.fn((message) => {
                const mapped = mapClaudeLogMessageToSessionEnvelopes(message, state);
                state.currentTurnId = mapped.currentTurnId;
                envelopes.push(...mapped.envelopes);
            }),
            closeClaudeSessionTurn: vi.fn((status) => {
                const mapped = closeClaudeTurnWithStatus(state, status);
                state.currentTurnId = mapped.currentTurnId;
                envelopes.push(...mapped.envelopes);
            }),
        },
    };
    const notification = vi.fn();
    const stop = () => { void handlers.get('switch')!(); };
    return { session, state, envelopes, notification, stop };
}

describe('claudeRemoteLauncher provider auth', () => {
    beforeEach(() => { vi.mocked(claudeRemote).mockReset(); });

    it('flushes back-to-back auth output before closing the failed wire turn, without a done push', async () => {
        const { session, state, envelopes, notification, stop } = fixture();
        let eventsAtReady: string[] = [];
        let turnAtReady: string | null | undefined;
        vi.mocked(claudeRemote).mockImplementation(async opts => {
            opts.onCompletionEvent?.(CLAUDE_LOGIN_EXPIRED_MESSAGE);
            opts.onMessage({
                type: 'assistant', error: 'authentication_failed', parent_tool_use_id: null,
                message: { role: 'assistant', content: [{ type: 'text', text: 'Provider login failed' }] },
            } as any);
            await opts.onReady('failed');
            // Verify before cleanup's final flush can hide incorrect ordering.
            eventsAtReady = envelopes.map(envelope => envelope.ev.t);
            turnAtReady = state.currentTurnId;
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(eventsAtReady).toEqual(['turn-start', 'text', 'turn-end']);
        expect(envelopes.at(-1)?.ev).toEqual({ t: 'turn-end', status: 'failed' });
        expect(turnAtReady).toBeNull();
        expect(notification).not.toHaveBeenCalled();
        expect(session.client.sendSessionEvent).toHaveBeenCalledWith({ type: 'message', message: CLAUDE_LOGIN_EXPIRED_MESSAGE });
        expect(envelopes.filter(envelope => envelope.ev.t === 'turn-end')).toHaveLength(1);
    });

    it('shows untruncated host-login guidance for a thrown OAuth error and accepts a later invocation', async () => {
        const { session, notification, stop } = fixture();
        vi.mocked(claudeRemote)
            .mockRejectedValueOnce(new Error('Failed to authenticate: OAuth session expired and could not be refreshed\nhttps://fixture-secret@example.invalid'))
            .mockImplementationOnce(async () => { stop(); });
        await claudeRemoteLauncher(session as any);
        expect(session.client.closeClaudeSessionTurn).toHaveBeenCalledWith('failed');
        expect(session.client.sendSessionEvent).toHaveBeenCalledWith({ type: 'message', message: CLAUDE_LOGIN_EXPIRED_MESSAGE });
        expect(JSON.stringify(session.client.sendSessionEvent.mock.calls)).not.toContain('fixture-secret');
        expect(notification).not.toHaveBeenCalled();
        expect(claudeRemote).toHaveBeenCalledTimes(2);
    });
});
describe('claudeRemoteLauncher model switches', () => {
    beforeEach(() => { vi.mocked(claudeRemote).mockReset(); });

    it.each([false, true])('preserves images across consecutive switches (isolated: %s)', async isolate => {
        const { session, stop } = fixture();
        const sent = ['opus', 'fable', 'sonnet'].map((model, index) => ({
            message: `on ${model}`, mode: { permissionMode: 'default', model }, hash: model,
            isolate: index === 2 && isolate,
            attachments: index === 2 ? [{ name: 'image.png', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }] : [],
        }));
        (session.queue as any).waitForMessagesAndGetAsString = vi.fn(async () => sent.shift() ?? null);
        const queries: Array<Array<{ message: unknown; model: string | undefined }>> = [];
        vi.mocked(claudeRemote).mockImplementation(async opts => {
            const received: typeof queries[number] = [];
            for (let next = await opts.nextMessage(); next; next = await opts.nextMessage()) {
                received.push({ message: next.message, model: next.mode.model });
            }
            queries.push(received);
            if (queries.length === 3) stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(queries).toEqual([
            [{ message: 'on opus', model: 'opus' }],
            [{ message: 'on fable', model: 'fable' }],
            [{ message: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
                { type: 'text', text: 'on sonnet' },
            ], model: 'sonnet' }],
        ]);
    });

    it('starts a new query for every model switch, including one right after another', async () => {
        const { session, stop } = fixture();
        const sent = ['opus', 'fable', 'sonnet'].map(model => ({
            message: `on ${model}`, mode: { permissionMode: 'default', model }, hash: model, isolate: false,
        }));
        (session.queue as any).waitForMessagesAndGetAsString = vi.fn(async () => sent.shift() ?? null);
        const queries: string[][] = [];
        vi.mocked(claudeRemote).mockImplementation(async opts => {
            const received: string[] = [];
            for (let next = await opts.nextMessage(); next; next = await opts.nextMessage()) {
                received.push(next.mode.model!);
            }
            queries.push(received);
            if (queries.length === 3) stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(queries).toEqual([['opus'], ['fable'], ['sonnet']]);
    });
});
describe('claudeRemoteLauncher mode switch exit', () => {
    beforeEach(() => { vi.mocked(claudeRemote).mockReset(); });
    afterEach(() => { vi.useRealTimers(); });

    function modeSwitch(session: ReturnType<typeof fixture>['session']) {
        const sent = ['opus', 'fable'].map(model => ({
            message: `on ${model}`, mode: { permissionMode: 'default', model }, hash: model, isolate: false,
        }));
        (session.queue as any).waitForMessagesAndGetAsString = vi.fn(async () => sent.shift() ?? null);
    }

    it('stops a Claude process that a background task keeps alive, then sends the held message', async () => {
        vi.useFakeTimers();
        const { session, stop } = fixture();
        modeSwitch(session);
        const queries: string[][] = [];
        let firstAborted = false;
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async opts => {
                const first = await opts.nextMessage();
                queries.push([first!.mode.model!]);
                expect(await opts.nextMessage()).toBeNull();
                // A background task keeps the process alive after its input ends.
                await new Promise<void>(resolve => opts.signal!.addEventListener('abort', () => resolve()));
                firstAborted = true;
            })
            .mockImplementationOnce(async opts => {
                const next = await opts.nextMessage();
                queries.push([next!.mode.model!]);
                stop();
            });
        const run = claudeRemoteLauncher(session as any);
        await vi.advanceTimersByTimeAsync(MODE_SWITCH_EXIT_GRACE_MS - 1);
        expect(firstAborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await run;
        expect(firstAborted).toBe(true);
        expect(queries).toEqual([['opus'], ['fable']]);
        expect(session.client.sendSessionEvent).toHaveBeenCalledWith({ type: 'message', message: MODE_SWITCH_FORCED_RESTART_MESSAGE });
        expect(session.client.sendSessionEvent).not.toHaveBeenCalledWith({ type: 'message', message: 'Aborted by user' });
    });

    it('does not stop a Claude process that exits by itself after the input ends', async () => {
        vi.useFakeTimers();
        const { session, stop } = fixture();
        modeSwitch(session);
        const signals: AbortSignal[] = [];
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async opts => {
                signals.push(opts.signal!);
                await opts.nextMessage();
                expect(await opts.nextMessage()).toBeNull();
            })
            .mockImplementationOnce(async opts => {
                signals.push(opts.signal!);
                await opts.nextMessage();
                // Stay in the second query past the grace time of the first one.
                await vi.advanceTimersByTimeAsync(MODE_SWITCH_EXIT_GRACE_MS * 2);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(signals).toHaveLength(2);
        expect(signals[0].aborted).toBe(false);
        expect(session.client.sendSessionEvent).not.toHaveBeenCalledWith({ type: 'message', message: MODE_SWITCH_FORCED_RESTART_MESSAGE });
    });
});
describe('claudeRemoteLauncher file attachments', () => {
    beforeEach(() => { vi.mocked(claudeRemote).mockReset(); });

    it('sends images as image blocks and gives saved paths for other files without an empty text block', async () => {
        const { session, stop } = fixture();
        const pdf = Buffer.from('%PDF-1.4');
        const sent = [{
            message: '', mode: { permissionMode: 'default' }, hash: 'default', isolate: false,
            attachments: [
                { name: 'report.pdf', mimeType: 'application/pdf', data: pdf },
                { name: 'image.png', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
            ],
        }];
        (session.queue as any).waitForMessagesAndGetAsString = vi.fn(async () => sent.shift() ?? null);
        const received: unknown[] = [];
        vi.mocked(claudeRemote).mockImplementation(async opts => {
            for (let next = await opts.nextMessage(); next; next = await opts.nextMessage()) received.push(next.message);
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(saveFileAttachments).toHaveBeenCalledWith(
            [expect.objectContaining({ name: 'report.pdf' })], { sessionId: 'fixture-happy-session' });
        expect(received).toEqual([[
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
            { type: 'text', text: [
                'The user attached these files to the message. Happy saved them on this computer:',
                `- /fixture/attachments/0/report.pdf (${pdf.length} B)`,
                'Open them from these paths when the request needs their content.',
            ].join('\n') },
        ]]);
    });

    it('puts the user text before the file note, so that commands still parse', async () => {
        const { session, stop } = fixture();
        const sent = [{
            message: '/compact', mode: { permissionMode: 'default' }, hash: 'default', isolate: false,
            attachments: [{ name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('notes') }],
        }];
        (session.queue as any).waitForMessagesAndGetAsString = vi.fn(async () => sent.shift() ?? null);
        const received: any[] = [];
        vi.mocked(claudeRemote).mockImplementation(async opts => {
            for (let next = await opts.nextMessage(); next; next = await opts.nextMessage()) received.push(next.message);
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(received[0][0]).toEqual({ type: 'text', text: '/compact' });
        expect(received[0][1].text).toContain('/fixture/attachments/0/notes.txt');
    });

    it('reports files that could not be saved and waits for the next message when nothing is left', async () => {
        const { session, stop } = fixture();
        vi.mocked(saveFileAttachments).mockResolvedValueOnce({ files: [], failed: 1 });
        const sent = [
            { message: '', mode: { permissionMode: 'default' }, hash: 'default', isolate: false,
                attachments: [{ name: 'report.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.4') }] },
            { message: 'Next question', mode: { permissionMode: 'default' }, hash: 'default', isolate: false },
        ];
        (session.queue as any).waitForMessagesAndGetAsString = vi.fn(async () => sent.shift() ?? null);
        const received: unknown[] = [];
        vi.mocked(claudeRemote).mockImplementation(async opts => {
            for (let next = await opts.nextMessage(); next; next = await opts.nextMessage()) received.push(next.message);
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(session.client.sendSessionEvent).toHaveBeenCalledWith({ type: 'message',
            message: 'Happy could not save 1 attached file on this computer, so the agent did not get it. Send it again.' });
        expect(received).toEqual(['Next question']);
    });
});
describe('claudeRemoteLauncher model metadata', () => {
    beforeEach(() => { vi.mocked(claudeRemote).mockReset(); });

    it('publishes the model each turn runs as currentModelCode, for the app\'s model chip', async () => {
        const { session, stop } = fixture();
        let metadata: Record<string, unknown> = { currentModelCode: 'claude-opus-5' };
        (session.client as any).updateMetadata = vi.fn((update: (current: Record<string, unknown>) => Record<string, unknown>) => {
            metadata = update(metadata);
        });
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async opts => {
                // An init without a model (an older SDK) leaves what was published.
                opts.onSDKMetadata?.({ tools: ['Bash'] });
                expect(metadata).toEqual({ currentModelCode: 'claude-opus-5', tools: ['Bash'] });
                opts.onSDKMetadata?.({ tools: ['Bash'], model: 'claude-sonnet-5-5' });
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(metadata).toMatchObject({ currentModelCode: 'claude-sonnet-5-5', tools: ['Bash'] });
    });
});
