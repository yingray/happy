import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn() },
}));

vi.mock('@/configuration', () => ({
    configuration: { happyHomeDir: '/home/test/.happy' },
}));

import { logger } from '@/ui/logger';
import {
    fileAttachmentNote,
    resolveFileAttachmentDir,
    safeAttachmentFileName,
    saveFileAttachments,
} from './fileAttachments';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'happy-file-attachments-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
    vi.mocked(logger.debug).mockClear();
});

describe('safeAttachmentFileName', () => {
    it('keeps the visible name and extension of an ordinary file', () => {
        expect(safeAttachmentFileName('Q3 rates (final).xlsx')).toBe('Q3 rates (final).xlsx');
        expect(safeAttachmentFileName('會議錄音.m4a')).toBe('會議錄音.m4a');
    });

    it('removes path parts, control characters, and leading dots', () => {
        expect(safeAttachmentFileName('../../etc/passwd')).toBe('passwd');
        expect(safeAttachmentFileName('C:\\Users\\me\\report.pdf')).toBe('report.pdf');
        expect(safeAttachmentFileName('.env')).toBe('env');
        expect(safeAttachmentFileName('line\nbreak.txt')).toBe('line_break.txt');
        expect(safeAttachmentFileName('..')).toBe('attachment');
        expect(safeAttachmentFileName('')).toBe('attachment');
    });

    it('limits long names by UTF-8 bytes and keeps the extension', () => {
        const chinese = safeAttachmentFileName(`${'報'.repeat(86)}.pdf`);
        expect(Buffer.byteLength(chinese)).toBeLessThanOrEqual(120);
        expect(chinese).toBe(`${'報'.repeat(38)}.pdf`);
        expect(safeAttachmentFileName(`${'😀'.repeat(60)}.txt`)).toBe(`${'😀'.repeat(29)}.txt`);
        const name = safeAttachmentFileName(`${'a'.repeat(300)}.pdf`);
        expect(name).toHaveLength(120);
        expect(name.endsWith('.pdf')).toBe(true);
    });
});

describe('resolveFileAttachmentDir', () => {
    it('defaults to Happy local state and keeps malformed session ids inside the root', () => {
        expect(resolveFileAttachmentDir({ sessionId: 'session-1' })).toBe(join('/home/test/.happy', 'attachments', 'session-1'));
        expect(resolveFileAttachmentDir({ sessionId: '../../outside', rootDir: '/tmp/root' })).toBe(join('/tmp/root', 'outside'));
    });
});

describe('saveFileAttachments', () => {
    it('writes each file in its own private folder and keeps the order', async () => {
        const rootDir = await makeTempDir();
        const first = new TextEncoder().encode('%PDF-1.4');
        const second = new Uint8Array([0x49, 0x44, 0x33]);

        const result = await saveFileAttachments([
            { data: first, mimeType: 'application/pdf', name: 'report.pdf' },
            { data: second, mimeType: 'audio/mpeg', name: 'report.pdf' },
        ], { sessionId: 'session-1', rootDir });

        expect(result.failed).toBe(0);
        expect(result.files.map((file) => file.name)).toEqual(['report.pdf', 'report.pdf']);
        expect(result.files[0].path).not.toBe(result.files[1].path);
        expect(await readFile(result.files[0].path)).toEqual(Buffer.from(first));
        expect(await readFile(result.files[1].path)).toEqual(Buffer.from(second));
        if (process.platform !== 'win32') {
            expect((await stat(join(rootDir, 'session-1'))).mode & 0o777).toBe(0o700);
            expect((await stat(result.files[0].path)).mode & 0o777).toBe(0o600);
        }
        expect(result.files[0].path.startsWith(join(rootDir, 'session-1') + sep)).toBe(true);
    });

    it('counts a failed write without logging the name or the path', async () => {
        const dir = await makeTempDir();
        const rootDir = join(dir, 'occupied');
        await writeFile(rootDir, 'not a directory');

        const result = await saveFileAttachments([
            { data: new Uint8Array([1]), mimeType: 'application/pdf', name: 'secret-plan.pdf' },
        ], { sessionId: 'session-1', rootDir });

        expect(result).toEqual({ files: [], failed: 1 });
        const logs = JSON.stringify(vi.mocked(logger.debug).mock.calls);
        expect(logs).not.toContain('secret-plan');
        expect(logs).not.toContain(rootDir);
    });
});

describe('fileAttachmentNote', () => {
    it('lists each saved path with its size', () => {
        expect(fileAttachmentNote([
            { path: '/home/test/.happy/attachments/s/1/report.pdf', name: 'report.pdf', size: 785 },
            { path: '/home/test/.happy/attachments/s/2/clip.mp4', name: 'clip.mp4', size: 3 * 1024 * 1024 },
        ])).toBe([
            'The user attached these files to the message. Happy saved them on this computer:',
            '- /home/test/.happy/attachments/s/1/report.pdf (785 B)',
            '- /home/test/.happy/attachments/s/2/clip.mp4 (3.0 MB)',
            'Open them from these paths when the request needs their content.',
        ].join('\n'));
    });
});
