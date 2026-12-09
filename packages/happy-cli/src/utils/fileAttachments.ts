import { randomUUID } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import type { PendingAttachment } from '@/utils/MessageQueue2';

/**
 * A file attachment that is not an image input. The agent cannot take PDF,
 * spreadsheet, audio, or video bytes in its prompt, so Happy saves the file
 * on this computer and gives the agent its path.
 */
export type SavedFileAttachment = { path: string; name: string; size: number };

export function sanitizePathSegment(value: string, fallback: string): string {
    const sanitized = value
        .trim()
        .replace(/[\\/]+/g, '_')
        .replace(/\.+/g, '_')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/^_+|_+$/g, '');
    return sanitized.length > 0 ? sanitized : fallback;
}

/** The folder for the files of one session. It always stays inside the root. */
export function resolveFileAttachmentDir(opts: { sessionId: string; rootDir?: string }): string {
    const root = resolve(opts.rootDir ?? join(configuration.happyHomeDir, 'attachments'));
    const dir = resolve(root, sanitizePathSegment(opts.sessionId, 'unknown-session'));
    const relativePath = relative(root, dir);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
        return join(root, 'invalid-session');
    }
    return dir;
}

// Most file systems limit a name to 255 bytes, and eCryptfs to 143. A CJK character takes 3 bytes in UTF-8.
const MAX_NAME_BYTES = 120;

/** The longest start of `value` that fits in `bytes` UTF-8 bytes. It never splits a code point. */
function truncateUtf8(value: string, bytes: number): string {
    let result = '';
    let size = 0;
    for (const char of value) {
        const length = Buffer.byteLength(char);
        if (size + length > bytes) break;
        size += length;
        result += char;
    }
    return result;
}

/**
 * Keep the name and extension that the user sees, so that the agent can pick
 * a tool for the file type. Remove path parts, control characters, and a
 * leading dot. Limit the length for file systems.
 */
export function safeAttachmentFileName(name: string): string {
    const base = name.split(/[\\/]/).pop() ?? '';
    const cleaned = base
        .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
        .replace(/^[.\s]+/, '')
        .trim();
    if (!cleaned) return 'attachment';
    if (Buffer.byteLength(cleaned) <= MAX_NAME_BYTES) return cleaned;
    const dot = cleaned.lastIndexOf('.');
    const extension = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : '';
    const stem = cleaned.slice(0, cleaned.length - extension.length);
    return truncateUtf8(stem, MAX_NAME_BYTES - Buffer.byteLength(extension)) + extension;
}

export async function saveFileAttachments(
    attachments: PendingAttachment[],
    opts: { sessionId: string; rootDir?: string },
): Promise<{ files: SavedFileAttachment[]; failed: number }> {
    const files: SavedFileAttachment[] = [];
    let failed = 0;
    if (attachments.length === 0) return { files, failed };
    const root = resolveFileAttachmentDir(opts);
    for (const attachment of attachments) {
        try {
            // A new folder for each file keeps the original name without collisions.
            const dir = join(root, randomUUID());
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await chmod(root, 0o700);
            const path = join(dir, safeAttachmentFileName(attachment.name));
            await writeFile(path, Buffer.from(attachment.data), { mode: 0o600 });
            files.push({ path, name: attachment.name, size: attachment.data.length });
        } catch (error) {
            logger.debug('[attachments] Failed to save a file attachment', {
                size: attachment.data.length,
                errorName: error instanceof Error ? error.name : typeof error,
            });
            failed += 1;
        }
    }
    return { files, failed };
}

function formatSize(size: number): string {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** The chat message for attachments that the agent did not get. */
export function failedAttachmentsMessage(count: number): string {
    return count === 1
        ? 'Happy could not save 1 attached file on this computer, so the agent did not get it. Send it again.'
        : `Happy could not save ${count} attached files on this computer, so the agent did not get them. Send them again.`;
}

/** The prompt text that tells the agent where the attached files are. */
export function fileAttachmentNote(files: SavedFileAttachment[]): string {
    return [
        'The user attached these files to the message. Happy saved them on this computer:',
        ...files.map((file) => `- ${file.path} (${formatSize(file.size)})`),
        'Open them from these paths when the request needs their content.',
    ].join('\n');
}
