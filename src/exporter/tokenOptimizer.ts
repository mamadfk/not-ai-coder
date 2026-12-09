
import * as path from 'path';
import * as fs from 'fs';

export interface FileTokenStat {
    relativePath: string;
    tokens: number;
    mode: 'full' | 'skeleton' | 'minified';
}

export interface OptimizationSummary {
    totalTokens: number;
    originalTokens: number;
    savedTokens: number;
    savedPercentage: number;
    fullFilesCount: number;
    skeletonFilesCount: number;
    topHeavyFiles: FileTokenStat[];
}

const CODE_BRACE_EXTENSIONS = new Set([
    '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
    '.cs', '.java', '.kt', '.kts', '.go', '.rs',
    '.dart', '.c', '.cpp', '.cc', '.h', '.hpp',
    '.php', '.swift', '.scala', '.vue', '.svelte'
]);

const DATA_EXTENSIONS = new Set([
    '.json', '.svg', '.csv', '.xml', '.yaml', '.yml', '.sql', '.graphql'
]);

export function estimateTokens(text: string): number {
    if (!text) return 0;

    let asciiChars = 0;
    let nonAsciiChars = 0;
    let punctuationRuns = 0;
    let inPunctuation = false;

    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code > 127) {
            nonAsciiChars++;
            inPunctuation = false;
        } else {
            asciiChars++;
            const isPunct =
                (code >= 33 && code <= 47) ||
                (code >= 58 && code <= 64) ||
                (code >= 91 && code <= 96) ||
                (code >= 123 && code <= 126);
            if (isPunct) {
                if (!inPunctuation) {
                    punctuationRuns++;
                    inPunctuation = true;
                }
            } else {
                inPunctuation = false;
            }
        }
    }

    const asciiTokens = Math.ceil(asciiChars / 3.8) + Math.floor(punctuationRuns * 0.35);
    const nonAsciiTokens = Math.ceil(nonAsciiChars * 0.65);

    return Math.max(1, asciiTokens + nonAsciiTokens);
}

export function formatTokenCount(tokens: number): string {
    if (tokens >= 1_000_000) {
        return `${(tokens / 1_000_000).toFixed(2)}M`;
    }
    if (tokens >= 1_000) {
        return `${(tokens / 1_000).toFixed(1)}K`;
    }
    return String(tokens);
}

export function compressSourceCode(content: string, filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();

    if (DATA_EXTENSIONS.has(ext)) {
        return truncateLargeDataContent(content, ext, 80);
    }

    const stripped = stripCommentsSafely(content, ext);
    const lines = stripped.split(/\r?\n/);
    const result: string[] = [];
    let blankCount = 0;

    for (const rawLine of lines) {
        const line = rawLine.replace(/[ \t]+$/, '');
        if (line.trim() === '') {
            blankCount++;
            if (blankCount <= 1 && result.length > 0) {
                result.push('');
            }
            continue;
        }
        blankCount = 0;
        result.push(line);
    }

    while (result.length > 0 && result[result.length - 1] === '') {
        result.pop();
    }

    return result.join('\n');
}

function stripCommentsSafely(code: string, ext: string): string {
    const isHashLang = ext === '.py' || ext === '.rb' || ext === '.sh' || ext === '.yaml' || ext === '.yml' || ext === '.toml';
    const supportsSlashComments = CODE_BRACE_EXTENSIONS.has(ext) || ext === '.css' || ext === '.scss' || ext === '.less';

    if (!isHashLang && !supportsSlashComments) {
        return code;
    }

    let out = '';
    let i = 0;
    const len = code.length;
    let state: 'normal' | 'single_quote' | 'double_quote' | 'template' | 'line_comment' | 'block_comment' = 'normal';

    while (i < len) {
        const ch = code[i];
        const next = i + 1 < len ? code[i + 1] : '';

        if (state === 'normal') {
            if (ch === "'") {
                state = 'single_quote';
                out += ch;
                i++;
                continue;
            }
            if (ch === '"') {
                state = 'double_quote';
                out += ch;
                i++;
                continue;
            }
            if (ch === '`') {
                state = 'template';
                out += ch;
                i++;
                continue;
            }

            if (supportsSlashComments && ch === '/' && next === '/') {
                const restOfLine = code.slice(i, Math.min(len, i + 40));
                if (/^\/\/(?:\s*@ts-|\s*eslint-disable|\/\s*<reference|\s*TODO:|\s*FIXME:)/i.test(restOfLine)) {
                    out += ch;
                    i++;
                    continue;
                }
                state = 'line_comment';
                i += 2;
                continue;
            }

            if (supportsSlashComments && ch === '/' && next === '*') {
                state = 'block_comment';
                i += 2;
                continue;
            }

            if (isHashLang && ch === '#') {
                if (i === 0 && next === '!') {
                    out += ch;
                    i++;
                    continue;
                }
                state = 'line_comment';
                i++;
                continue;
            }

            out += ch;
            i++;
        } else if (state === 'single_quote') {
            out += ch;
            if (ch === '\\' && i + 1 < len) {
                out += code[i + 1];
                i += 2;
                continue;
            }
            if (ch === "'" || ch === '\n') {
                state = 'normal';
            }
            i++;
        } else if (state === 'double_quote') {
            out += ch;
            if (ch === '\\' && i + 1 < len) {
                out += code[i + 1];
                i += 2;
                continue;
            }
            if (ch === '"' || ch === '\n') {
                state = 'normal';
            }
            i++;
        } else if (state === 'template') {
            out += ch;
            if (ch === '\\' && i + 1 < len) {
                out += code[i + 1];
                i += 2;
                continue;
            }
            if (ch === '`') {
                state = 'normal';
            }
            i++;
        } else if (state === 'line_comment') {
            if (ch === '\n') {
                out += '\n';
                state = 'normal';
            }
            i++;
        } else if (state === 'block_comment') {
            if (ch === '*' && next === '/') {
                state = 'normal';
                i += 2;
                continue;
            }
            i++;
        }
    }

    return out;
}

function truncateLargeDataContent(content: string, ext: string, maxLines: number): string {
    if (ext === '.svg') {
        return '<!-- SVG content omitted to save tokens -->';
    }

    const lines = content.split(/\r?\n/);
    if (lines.length <= maxLines) {
        return content;
    }

    const headCount = Math.floor(maxLines * 0.75);
    const tailCount = Math.max(5, maxLines - headCount);
    const omitted = lines.length - headCount - tailCount;

    const head = lines.slice(0, headCount).join('\n');
    const tail = lines.slice(lines.length - tailCount).join('\n');

    return `${head}\n/* ... [${omitted} lines of data truncated for token optimization] ... */\n${tail}`;
}

export function extractCodeSkeleton(content: string, filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();

    if (ext === '.py') {
        return extractPythonSkeleton(content);
    }

    if (DATA_EXTENSIONS.has(ext)) {
        return truncateLargeDataContent(content, ext, 30);
    }

    if (ext === '.md' || ext === '.markdown') {
        return extractMarkdownSkeleton(content);
    }

    if (CODE_BRACE_EXTENSIONS.has(ext)) {
        return extractBraceLanguageSkeleton(content, ext);
    }

    return truncateLargeDataContent(content, ext, 35);
}

function extractBraceLanguageSkeleton(content: string, ext: string): string {
    const clean = stripCommentsSafely(content, ext);
    const lines = clean.split(/\r?\n/);
    const out: string[] = [];

    let braceDepth = 0;
    let skipUntilDepth: number | null = null;
    let inTypeOrInterface = false;
    let typeOrInterfaceDepth = 0;

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        if (!trimmed) continue;

        const { openBraces, closeBraces } = countBracesOutsideStrings(rawLine);
        const prevDepth = braceDepth;
        const nextDepth = Math.max(0, braceDepth + openBraces - closeBraces);

        if (skipUntilDepth !== null) {
            braceDepth = nextDepth;
            if (braceDepth <= skipUntilDepth) {
                skipUntilDepth = null;
            }
            continue;
        }

        if (inTypeOrInterface) {
            out.push(rawLine.replace(/[ \t]+$/, ''));
            braceDepth = nextDepth;
            if (braceDepth <= typeOrInterfaceDepth) {
                inTypeOrInterface = false;
            }
            continue;
        }

        if (
            prevDepth <= 1 &&
            /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:interface|type|enum|struct|trait)\b/.test(trimmed)
        ) {
            out.push(rawLine.replace(/[ \t]+$/, ''));
            if (openBraces > closeBraces) {
                inTypeOrInterface = true;
                typeOrInterfaceDepth = prevDepth;
            }
            braceDepth = nextDepth;
            continue;
        }

        if (prevDepth === 0 || prevDepth === 1) {
            const isClassOrNamespace =
                /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+|final\s+|sealed\s+)?(?:class|namespace|module|extension|mixin|impl)\b/.test(trimmed);

            if (isClassOrNamespace) {
                out.push(rawLine.replace(/[ \t]+$/, ''));
                braceDepth = nextDepth;
                continue;
            }

            if (openBraces > closeBraces) {
                const signaturePart = rawLine.replace(/\{[^}]*$/, '').replace(/[ \t]+$/, '');
                out.push(`${signaturePart} { /* ... */ }`);
                skipUntilDepth = prevDepth;
                braceDepth = nextDepth;
                continue;
            }

            out.push(rawLine.replace(/[ \t]+$/, ''));
            braceDepth = nextDepth;
            continue;
        }

        braceDepth = nextDepth;
    }

    return out.join('\n');
}

function countBracesOutsideStrings(line: string): { openBraces: number; closeBraces: number } {
    let openBraces = 0;
    let closeBraces = 0;
    let inString: string | null = null;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inString) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === inString) {
                inString = null;
            }
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            inString = ch;
            continue;
        }
        if (ch === '{') openBraces++;
        else if (ch === '}') closeBraces++;
    }

    return { openBraces, closeBraces };
}

function extractPythonSkeleton(content: string): string {
    const lines = content.split(/\r?\n/);
    const out: string[] = [];
    let skipIndentAbove: number | null = null;

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const indent = rawLine.search(/\S/);

        if (skipIndentAbove !== null) {
            if (indent > skipIndentAbove) {
                continue;
            }
            skipIndentAbove = null;
        }

        if (/^(?:import\s+|from\s+\S+\s+import\s+)/.test(trimmed)) {
            out.push(rawLine.replace(/[ \t]+$/, ''));
            continue;
        }

        if (trimmed.startsWith('@') || /^class\s+/.test(trimmed)) {
            out.push(rawLine.replace(/[ \t]+$/, ''));
            continue;
        }

        if (/^(?:async\s+)?def\s+/.test(trimmed)) {
            out.push(rawLine.replace(/[ \t]+$/, '') + ' ...');
            skipIndentAbove = indent;
            continue;
        }

        if (indent <= 4 && /^[a-zA-Z_][a-zA-Z0-9_]*\s*(?::\s*[^=]+|\s*=)/.test(trimmed)) {
            const shortLine = rawLine.length > 100 ? rawLine.slice(0, 100) + ' ...' : rawLine;
            out.push(shortLine.replace(/[ \t]+$/, ''));
        }
    }

    return out.join('\n');
}

function extractMarkdownSkeleton(content: string): string {
    const lines = content.split(/\r?\n/);
    const headings = lines.filter(l => /^\s*#{1,4}\s+/.test(l));
    return headings.length > 0 ? headings.join('\n') : lines.slice(0, 20).join('\n');
}

export function resolveDirectDependencies(
    rootPath: string,
    sourceFiles: string[],
    allWorkspaceFiles: string[]
): Set<string> {
    const workspaceFileSet = new Set(allWorkspaceFiles.map(f => path.normalize(f)));
    const resolvedDeps = new Set<string>();

    const candidateExtensions = [
        '', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
        '.py', '.dart', '.go', '.rs', '.cs', '.java', '.vue', '.svelte', '.json',
        '/index.ts', '/index.tsx', '/index.js', '/index.jsx'
    ];

    for (const filePath of sourceFiles) {
        let content = '';
        try {
            content = fs.readFileSync(filePath, 'utf-8');
        } catch {
            continue;
        }

        const specs = extractImportSpecifiers(content);
        const currentDir = path.dirname(filePath);

        for (const spec of specs) {
            let baseTarget = '';
            if (spec.startsWith('.')) {
                baseTarget = path.resolve(currentDir, spec);
            } else if (spec.startsWith('@/') || spec.startsWith('~/')) {
                baseTarget = path.resolve(rootPath, 'src', spec.slice(2));
            } else {
                const fromRoot = path.resolve(rootPath, spec);
                const fromSrc = path.resolve(rootPath, 'src', spec);
                baseTarget = fromRoot;
                for (const ext of candidateExtensions) {
                    const candidateSrc = path.normalize(fromSrc + ext);
                    if (workspaceFileSet.has(candidateSrc)) {
                        resolvedDeps.add(candidateSrc);
                    }
                }
            }

            if (!baseTarget) continue;

            for (const ext of candidateExtensions) {
                const candidate = path.normalize(baseTarget + ext);
                if (workspaceFileSet.has(candidate) && candidate !== path.normalize(filePath)) {
                    resolvedDeps.add(candidate);
                    break;
                }
            }
        }
    }

    return resolvedDeps;
}

function extractImportSpecifiers(content: string): string[] {
    const specs: string[] = [];
    const patterns = [
        /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
        /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /^\s*from\s+([a-zA-Z0-9_.]+)\s+import\s+/gm,
        /^\s*#include\s+"([^"]+)"/gm
    ];

    for (const regex of patterns) {
        let match: RegExpExecArray | null;
        while ((match = regex.exec(content)) !== null) {
            const raw = match[1].trim();
            if (!raw) continue;
            if (regex.source.includes('from\\s+') && !raw.includes('/')) {
                if (raw.startsWith('.')) {
                    specs.push('./' + raw.replace(/^\.+/, '').replace(/\./g, '/'));
                } else {
                    specs.push(raw.replace(/\./g, '/'));
                }
            } else {
                specs.push(raw);
            }
        }
    }

    return specs;
}

export function parseAiNeededFiles(aiResponse: string): string[] {
    const needed: string[] = [];
    const blockRegex = /(?:\bNEED_FILES\b|\bREQUEST_FILES\b)\s*:\s*\r?\n([\s\S]*?)(?:\r?\n\s*\r?\n|```|$)/gi;
    let match: RegExpExecArray | null;

    while ((match = blockRegex.exec(aiResponse)) !== null) {
        const lines = match[1].split(/\r?\n/);
        for (const rawLine of lines) {
            const cleaned = rawLine
                .replace(/^\s*(?:\/\/|#|-|\*|\d+\.)\s*/, '')
                .replace(/^['"`]|['"`]$/g, '')
                .trim();

            if (!cleaned) continue;
            if (/^(?:<<<<|====|>>>>|FILE:|NEW\s+FILE)/i.test(cleaned)) break;

            if (cleaned.includes('/') || cleaned.includes('\\') || /\.[a-zA-Z0-9]+$/.test(cleaned)) {
                needed.push(cleaned.replace(/\\/g, '/'));
            }
        }
    }

    return Array.from(new Set(needed));
}
