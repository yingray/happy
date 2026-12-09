import { randomUUID } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { fileAttachmentNote, sanitizePathSegment, saveFileAttachments } from '@/utils/fileAttachments';
import type { PendingAttachment } from '@/utils/MessageQueue2';

import { wrapHappySystem } from '../codexPrompt';

import type { InputItem } from '../codexAppServerTypes';

export type SupportedImageType = {
    mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    extension: 'png' | 'jpg' | 'gif' | 'webp';
};

export type PreparedCodexImageInputs = {
    inputItems: InputItem[];
    skipped: number;
};

export function detectSupportedImageType(data: Uint8Array): SupportedImageType | null {
    if (
        data.length >= 8
        && data[0] === 0x89
        && data[1] === 0x50
        && data[2] === 0x4e
        && data[3] === 0x47
        && data[4] === 0x0d
        && data[5] === 0x0a
        && data[6] === 0x1a
        && data[7] === 0x0a
    ) {
        return { mimeType: 'image/png', extension: 'png' };
    }

    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return { mimeType: 'image/jpeg', extension: 'jpg' };
    }

    if (data.length >= 6) {
        const header = new TextDecoder().decode(data.slice(0, 6));
        if (header === 'GIF87a' || header === 'GIF89a') {
            return { mimeType: 'image/gif', extension: 'gif' };
        }
    }

    if (
        data.length >= 12
        && data[0] === 0x52
        && data[1] === 0x49
        && data[2] === 0x46
        && data[3] === 0x46
        && data[8] === 0x57
        && data[9] === 0x45
        && data[10] === 0x42
        && data[11] === 0x50
    ) {
        return { mimeType: 'image/webp', extension: 'webp' };
    }

    return null;
}

export function resolveCodexImageCacheDir(opts: {
    sessionId: string;
    cacheRootDir?: string;
}): string {
    const cacheRoot = resolve(opts.cacheRootDir ?? join(configuration.happyHomeDir, 'codex-image-cache'));
    const sessionKey = sanitizePathSegment(opts.sessionId, 'unknown-session');
    const cacheDir = resolve(cacheRoot, sessionKey);
    const relativePath = relative(cacheRoot, cacheDir);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
        return join(cacheRoot, 'invalid-session');
    }
    return cacheDir;
}

export async function prepareCodexImageInputItems(
    attachments: PendingAttachment[] | undefined,
    opts: {
        sessionId: string;
        cacheRootDir?: string;
        fileRootDir?: string;
    },
): Promise<PreparedCodexImageInputs> {
    if (!attachments || attachments.length === 0) {
        return { inputItems: [], skipped: 0 };
    }

    const cacheDir = resolveCodexImageCacheDir(opts);
    const inputItems: InputItem[] = [];
    const files: PendingAttachment[] = [];
    let skipped = 0;

    for (const attachment of attachments) {
        const detected = detectSupportedImageType(attachment.data);
        if (!detected) {
            // Codex takes only raster images as input. Other files go to disk below.
            files.push(attachment);
            continue;
        }

        try {
            await mkdir(cacheDir, { recursive: true, mode: 0o700 });
            await chmod(cacheDir, 0o700);
            const filePath = join(cacheDir, `${randomUUID()}.${detected.extension}`);
            await writeFile(filePath, Buffer.from(attachment.data), { mode: 0o600 });
            inputItems.push({ type: 'localImage', path: filePath });
        } catch (error) {
            logger.debug('[Codex] Failed to cache image attachment for localImage input', {
                mimeType: detected.mimeType,
                size: attachment.data.length,
                errorName: error instanceof Error ? error.name : typeof error,
            });
            skipped += 1;
        }
    }

    if (files.length > 0) {
        const saved = await saveFileAttachments(files, { sessionId: opts.sessionId, rootDir: opts.fileRootDir });
        skipped += saved.failed;
        if (saved.files.length > 0) {
            // The wrapper keeps the note out of the chat when a thread is rebuilt from Codex history.
            inputItems.push({ type: 'text', text: wrapHappySystem(fileAttachmentNote(saved.files)) });
        }
    }

    return { inputItems, skipped };
}
