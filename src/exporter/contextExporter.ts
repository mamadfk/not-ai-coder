
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { execSync } from 'child_process';
import {
    estimateTokens,
    formatTokenCount,
    compressSourceCode,
    extractCodeSkeleton,
    resolveDirectDependencies,
    FileTokenStat,
    OptimizationSummary
} from './tokenOptimizer';

export interface FolderOption {
    relativePath: string;
    selected: boolean;
}

export type ContextExportMode = 'hybrid' | 'full' | 'skeleton' | 'scout';

export interface ContextExportOptions {
    mode?: ContextExportMode;
    selectedPaths?: string[] | null;
    includeLineNumbers?: boolean;
    compressCode?: boolean;
    includeOpenTabs?: boolean;
    includeDependencies?: boolean;
    includeSystemPrompt?: boolean;
}

export interface WorkspaceTreeItem {
    name: string;
    relativePath: string;
    isDirectory: boolean;
    tokens: number;
    children?: WorkspaceTreeItem[];
}

export interface ExportContextResult {
    context: string;
    summary: OptimizationSummary;
}

const DEFAULT_EXCLUDE_FOLDERS = [
    'node_modules', '.git', '.vscode', '.idea', '.vscode-test',
    'dist', 'build', 'out', '.next', '.nuxt', '.cache', '.turbo',
    'coverage', '__pycache__', '.pytest_cache', '.venv', 'venv',
    'env', '.env', '.terraform', 'target', 'bin', 'obj', '.dart_tool',
    '.gradle', 'Pods', 'vendor', 'tmp', 'temp',
    'ephemeral', '.plugin_symlinks', '.cxx', '.cmake', 'CMakeFiles'
];

const DEFAULT_EXCLUDE_FILE_GLOBS = [
    '*.log', '*.min.js', '*.min.css', '*.bundle.js', '*.chunk.js', '*.map',
    '*.lock', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-lock.yarn',
    'pubspec.lock', 'Cargo.lock', 'Gemfile.lock', 'poetry.lock', 'composer.lock',
    '*.g.dart', '*.freezed.dart', '*.mocks.dart', '*.pb.go', '*.pb.ts', '*.generated.*',
    '*.png', '*.jpg', '*.jpeg', '*.gif', '*.ico', '*.bmp', '*.webp', '*.svg',
    '*.pdf', '*.zip', '*.tar', '*.gz', '*.rar', '*.7z',
    '*.exe', '*.dll', '*.so', '*.dylib', '*.class', '*.jar', '*.wasm',
    '*.mp3', '*.mp4', '*.mov', '*.avi', '*.mkv'
];

const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.tiff',
    '.pdf', '.zip', '.tar', '.gz', '.rar', '.7z', '.bz2',
    '.exe', '.dll', '.so', '.dylib', '.class', '.jar', '.wasm',
    '.bin', '.o', '.a', '.lib', '.obj', '.dex', '.apk', '.aab',
    '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.ogg', '.flac',
    '.ttf', '.otf', '.woff', '.woff2', '.eot', '.db', '.sqlite', '.mdb'
]);

const MAX_FILE_SIZE = 500 * 1024; // 500 KB

interface ExportSettings {
    excludeFolders: Set<string>;
    excludeFilePatterns: string[];
}

function loadSettings(): ExportSettings {
    const cfg = vscode.workspace.getConfiguration('aiDiffAssistant');
    const userFolders = cfg.get<string[]>('excludeFolders', []);
    const userFiles = cfg.get<string[]>('excludeFiles', []);

    return {
        excludeFolders: new Set(
            userFolders.length > 0 ? userFolders : DEFAULT_EXCLUDE_FOLDERS
        ),
        excludeFilePatterns: userFiles.length > 0 ? userFiles : DEFAULT_EXCLUDE_FILE_GLOBS
    };
}

function globMatch(pattern: string, name: string): boolean {
    const regex = new RegExp(
        '^' +
        pattern
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.') +
        '$'
    );
    return regex.test(name);
}

function isFileExcluded(fileName: string, settings: ExportSettings): boolean {
    return settings.excludeFilePatterns.some(p => globMatch(p, fileName));
}

function isBinaryFile(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
        return true;
    }
    try {
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(2048);
        const bytesRead = fs.readSync(fd, buf, 0, 2048, 0);
        fs.closeSync(fd);
        return buf.slice(0, bytesRead).includes(0);
    } catch {
        return false;
    }
}

export async function getRootFolderList(rootPath: string): Promise<string[]> {
    try {
        const items = fs.readdirSync(rootPath);
        const folders: string[] = [];
        for (const item of items) {
            const fullPath = path.join(rootPath, item);
            try {
                if (fs.statSync(fullPath).isDirectory()) {
                    folders.push(item);
                }
            } catch {
                // ignore
            }
        }
        return folders.sort();
    } catch {
        return [];
    }
}

export async function getWorkspaceTreeWithTokens(
    rootPath: string
): Promise<{ tree: WorkspaceTreeItem[]; totalTokens: number; fileCount: number }> {
    const settings = loadSettings();
    const allFiles = await getWorkspaceFiles(rootPath, null, settings);
    let fileCount = 0;

    interface InternalNode {
        name: string;
        relativePath: string;
        isDirectory: boolean;
        tokens: number;
        childrenMap: Map<string, InternalNode>;
    }

    const rootNode: InternalNode = {
        name: '',
        relativePath: '',
        isDirectory: true,
        tokens: 0,
        childrenMap: new Map()
    };

    for (const fullPath of allFiles) {
        const rel = path.relative(rootPath, fullPath).replace(/\\/g, '/');
        const segments = rel.split('/');
        let fileTokens = 0;
        try {
            const stat = fs.statSync(fullPath);
            fileTokens = Math.max(1, Math.ceil(stat.size / 3.8));
        } catch {
            fileTokens = 0;
        }

        fileCount++;
        let current = rootNode;
        current.tokens += fileTokens;

        let currentRel = '';
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            currentRel = currentRel ? `currentRel/{seg}` : seg;
            const isDir = i < segments.length - 1;

            let child = current.childrenMap.get(seg);
            if (!child) {
                child = {
                    name: seg,
                    relativePath: currentRel,
                    isDirectory: isDir,
                    tokens: 0,
                    childrenMap: new Map()
                };
                current.childrenMap.set(seg, child);
            }
            child.tokens += fileTokens;
            current = child;
        }
    }

    const convertNode = (node: InternalNode): WorkspaceTreeItem[] => {
        const items = Array.from(node.childrenMap.values());
        items.sort((a, b) => {
            if (a.isDirectory !== b.isDirectory) {
                return a.isDirectory ? -1 : 1;
            }
            return a.name.localeCompare(b.name, 'en', { numeric: true });
        });

        return items.map(item => ({
            name: item.name,
            relativePath: item.relativePath,
            isDirectory: item.isDirectory,
            tokens: item.tokens,
            children: item.isDirectory ? convertNode(item) : undefined
        }));
    };

    return {
        tree: convertNode(rootNode),
        totalTokens: rootNode.tokens,
        fileCount
    };
}

export function getOpenEditorRelativePaths(rootPath: string): string[] {
    const openPaths = new Set<string>();
    const normalizedRoot = path.resolve(rootPath);

    try {
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                const input = tab.input as { uri?: vscode.Uri } | undefined;
                if (input && input.uri && input.uri.scheme === 'file') {
                    const fsPath = path.resolve(input.uri.fsPath);
                    const rel = path.relative(normalizedRoot, fsPath);
                    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(fsPath)) {
                        openPaths.add(rel.replace(/\\/g, '/'));
                    }
                }
            }
        }
    } catch {
        // fallback
    }

    for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document.uri.scheme === 'file') {
            const fsPath = path.resolve(editor.document.uri.fsPath);
            const rel = path.relative(normalizedRoot, fsPath);
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(fsPath)) {
                openPaths.add(rel.replace(/\\/g, '/'));
            }
        }
    }

    return Array.from(openPaths);
}

export function getGitModifiedRelativePaths(rootPath: string): string[] {
    try {
        const output = execSync('git status --porcelain', {
            cwd: rootPath,
            encoding: 'utf-8',
            timeout: 3000,
            stdio: ['ignore', 'pipe', 'ignore']
        });

        const modified: string[] = [];
        for (const line of output.split(/\r?\n/)) {
            if (line.length < 4) continue;
            const status = line.slice(0, 2);
            if (status.includes('D')) continue;
            let relPath = line.slice(3).trim();
            if (relPath.includes(' -> ')) {
                relPath = relPath.split(' -> ').pop()!.trim();
            }
            relPath = relPath.replace(/^"|"$/g, '').replace(/\\/g, '/');
            const fullPath = path.resolve(rootPath, relPath);
            if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
                modified.push(relPath);
            }
        }
        return Array.from(new Set(modified));
    } catch {
        return [];
    }
}

function buildSystemPromptHeader(includeLineNumbers: boolean, mode: ContextExportMode): string {
    let prompt = `==================================================\n`;
    prompt += `   AI SYSTEM PROMPT & INSTRUCTIONS (دستورالعمل جامع و دقیق هوش مصنوعی)\n`;
    prompt += `==================================================\n\n`;

    if (mode === 'scout') {
        prompt += `شما یک معمار ارشد نرم‌افزار هستید. به دلیل بزرگ بودن پروژه، در این مرحله «ساختار درختی» و «اسکلت/امضای کدهای انتخابی (Repo Map)» در اختیار شما قرار گرفته است.\n`;
        prompt += `لطفاً درخواست کاربر را تحلیل کنید و اگر برای نوشتن کد دقیق به محتوای کامل (Full Source) برخی از فایل‌ها نیاز دارید، ابتدا لیست دقیق مسیر آن‌ها را دقیقاً در قالب زیر برگردانید تا سورس کاملشان برایتان ارسال شود:\n\n`;
        prompt += `\`\`\`text\n`;
        prompt += `// NEED_FILES:\n`;
        prompt += `src/path/to/file1.ts\n`;
        prompt += `src/path/to/file2.ts\n`;
        prompt += `\`\`\`\n\n`;
        prompt += `در صورتی که با همین اطلاعات فعلی می‌توانید کد را با اطمینان ۱۰۰٪ تغییر دهید، از فرمت استاندارد SEARCH/REPLACE زیر استفاده کنید:\n\n`;
    } else {
        prompt += `شما یک مهندس ارشد نرم‌افزار هستید. ساختار و سورس‌پروژه در ادامه آمده است.\n`;
        if (mode === 'hybrid') {
            prompt += `💡 نکته معماری: فایل‌های هدف با «سورس کامل (FULL SOURCE)» و سایر فایل‌های انتخابی برای درک معماری و تایپ‌ها به‌صورت «اسکلت کد (SKELETON / SIGNATURES)» ارسال شده‌اند.\n`;
        }
        prompt += `تغییرات شما توسط یک سیستم پچ خودکار اعمال می‌شود، بنابراین رعایت دقیق فرمت ۱۰۰٪ الزامی است.\n\n`;
    }

    prompt += `🚨 **فرمت اصلی تغییرات — SEARCH/REPLACE (بسیار مهم)**:\n\n`;
    prompt += `هر تغییر را به این شکل ارسال کنید (کد قدیمی عیناً از فایل، کد جدید جایگزین):\n\n`;
    prompt += `\`\`\`زبان\n`;
    prompt += `// FILE: مسیر_دقیق_فایل\n`;
    prompt += `<<<<<<< SEARCH\n`;
    prompt += `کد قدیمی — دقیقاً همان‌طور که در فایل است\n`;
    prompt += `=======\n`;
    prompt += `کد جدید\n`;
    prompt += `>>>>>>> REPLACE\n`;
    prompt += `\`\`\`\n\n`;
    prompt += `**قوانین حیاتی**:\n\n`;
    prompt += `۱. بخش SEARCH باید **کپی دقیق و حرف‌به‌حرف** کد موجود در فایل باشد${includeLineNumbers ? ' — هرگز پیشوند شماره خط (مثل `12 | `) در آن ننویسید' : ''}.\n`;
    prompt += `۲. برای چند تغییر در یک فایل، چند بلاک SEARCH/REPLACE پشت سر هم بعد از یک خط \`// FILE:\` بنویسید.\n`;
    prompt += `۳. حداقل ۱ تا ۳ خط زمینه به SEARCH اضافه کنید تا متن جستجو در کل فایل **یکتا** باشد (از انتخاب خطوط عمومی و تکراری مثل \`}\` یا \`)\` به‌تنهایی خودداری کنید).\n`;
    prompt += `۴. برای ایجاد فایل جدید: خط \`// FILE: مسیر\` و سپس خط \`// NEW FILE\` و بعد کل محتوای فایل بدون SEARCH/REPLACE.\n\n`;

    if (includeLineNumbers) {
        prompt += `⚙️ **فرمت جایگزین مبتنی بر شماره خط (فقط در صورت درخواست صریح کاربر)**:\n\n`;
        prompt += `- \`// REPLACE: X-Y\` جایگزینی خطوط (تک‌خط: \`// REPLACE: 321\`)، \`// INSERT_AFTER: X\` درج بعد از خط X، \`// INSERT_BEFORE: X\` درج قبل از خط X، \`// DELETE: X-Y\` حذف خطوط.\n`;
        prompt += `- ⚠️ تمام شماره خطوط باید بر اساس **فایل اصلی** (خروجی همین پرامپت) باشند؛ سیستم خودش ترتیب اعمال را مدیریت می‌کند.\n\n`;
    }

    prompt += `📌 **قوانین عمومی کد و محدودیت خروجی پلی‌گراند**:\n`;
    prompt += `- هیچ پیشوند شماره خط در کد خروجی نگذارید؛ فقط کد خام.\n`;
    prompt += `- کد خروجی باید کامل و بدون placeholder یا \`...\` باشد.\n`;
    prompt += `- قوانین نوشتاری پلی‌گراندی که در آن هستیم را رعایت کنید تا عامل انسانی به مشکل نخورد.\n`;
    prompt += `- محدودیت 32768 توکنی خروجی را در نظر داشته باشید؛ اگر جوابی بیشتر از این مقدار شد، آن را به چند پیام منظم تقسیم کنید.\n\n`;

    return prompt;
}

export async function generateSmartContext(
    rootPath: string,
    options: ContextExportOptions = {}
): Promise<ExportContextResult> {
    const mode: ContextExportMode = options.mode ?? 'full';
    const includeLineNumbers = options.includeLineNumbers ?? false;
    const compressCode = options.compressCode ?? true;
    const includeOpenTabs = options.includeOpenTabs ?? false;
    const includeDependencies = options.includeDependencies ?? true;
    const includeSystemPrompt = options.includeSystemPrompt ?? true;

    const settings = loadSettings();
    const allWorkspaceFiles = await getWorkspaceFiles(rootPath, null, settings);

    // فقط و فقط فایل‌ها و پوشه‌هایی که کاربر در درخت تیک زده است مجاز هستند
    const selectedFullFiles = filterFilesBySelectedPaths(rootPath, allWorkspaceFiles, options.selectedPaths ?? null);
    const fullTargetSet = new Set<string>(selectedFullFiles.map(f => path.normalize(f)));

    if (includeOpenTabs) {
        const openRels = getOpenEditorRelativePaths(rootPath);
        for (const rel of openRels) {
            const abs = path.normalize(path.resolve(rootPath, rel));
            if (allWorkspaceFiles.some(f => path.normalize(f) === abs)) {
                fullTargetSet.add(abs);
            }
        }
    }

    const allowedScopeSet = new Set<string>(fullTargetSet);
    const scopedFiles = allWorkspaceFiles.filter(f => allowedScopeSet.has(path.normalize(f)));

    if (includeDependencies && fullTargetSet.size > 0 && mode === 'full') {
        const deps = resolveDirectDependencies(rootPath, Array.from(fullTargetSet), scopedFiles);
        for (const dep of deps) {
            fullTargetSet.add(dep);
        }
    }

    const filesForTree: string[] = scopedFiles;
    const fullFilesList: string[] = [];
    const skeletonFilesList: string[] = [];

    if (mode === 'full') {
        for (const f of scopedFiles) {
            if (fullTargetSet.has(path.normalize(f))) {
                fullFilesList.push(f);
            }
        }
    } else if (mode === 'hybrid') {
        const openRels = getOpenEditorRelativePaths(rootPath);
        const openAbsSet = new Set<string>(
            openRels.map(rel => path.normalize(path.resolve(rootPath, rel)))
        );

        if (includeDependencies && openAbsSet.size > 0) {
            const openDeps = resolveDirectDependencies(
                rootPath,
                Array.from(openAbsSet).filter(f => allowedScopeSet.has(f)),
                scopedFiles
            );
            for (const dep of openDeps) {
                if (allowedScopeSet.has(dep)) {
                    openAbsSet.add(dep);
                }
            }
        }

        for (const f of scopedFiles) {
            const norm = path.normalize(f);
            if (openAbsSet.has(norm) || (openAbsSet.size === 0 && scopedFiles.length <= 5)) {
                fullFilesList.push(f);
            } else {
                skeletonFilesList.push(f);
            }
        }
    } else if (mode === 'skeleton' || mode === 'scout') {
        skeletonFilesList.push(...scopedFiles);
    }

    const treeStructure = buildTreeString(rootPath, filesForTree);
    let context = '';

    if (includeSystemPrompt) {
        context += buildSystemPromptHeader(includeLineNumbers, mode);
    }

    context += `==================================================\n`;
    context += `   PROJECT STRUCTURE (ساختار پروژه)\n`;
    context += `==================================================\n\n`;
    context += treeStructure + `\n\n`;

    const fileStats: FileTokenStat[] = [];
    let originalBaselineTokens = estimateTokens(context);

    if (skeletonFilesList.length > 0) {
        context += `==================================================\n`;
        context += `   REPOSITORY SKELETON MAP (اسکلت معماری، تایپ‌ها و امضای توابع)\n`;
        context += `==================================================\n\n`;

        for (const file of skeletonFilesList) {
            const relPath = path.relative(rootPath, file).replace(/\\/g, '/');
            try {
                const rawContent = readLatestFileContent(file);
                originalBaselineTokens += estimateTokens(buildNumberedLines(rawContent));

                const skeleton = extractCodeSkeleton(rawContent, file).trim();
                if (!skeleton) continue;

                const block = `--- FILE SKELETON: ${relPath} ---\n${skeleton}\n\n`;
                const tokens = estimateTokens(block);
                fileStats.push({ relativePath: relPath, tokens, mode: 'skeleton' });
                context += block;
            } catch {
                // skip
            }
        }
    }

    if (fullFilesList.length > 0) {
        context += `==================================================\n`;
        context += `   PROJECT SOURCE FILES (${includeLineNumbers ? 'محتوای فایل‌ها با شماره خط' : 'محتوای کامل فایل‌های هدف'})\n`;
        context += `==================================================\n\n`;

        for (const file of fullFilesList) {
            const relPath = path.relative(rootPath, file).replace(/\\/g, '/');
            try {
                const rawContent = readLatestFileContent(file);
                originalBaselineTokens += estimateTokens(buildNumberedLines(rawContent));

                const processedContent = compressCode
                    ? compressSourceCode(rawContent, file)
                    : rawContent;

                const formattedBody = includeLineNumbers
                    ? buildNumberedLines(processedContent)
                    : processedContent + '\n';

                const block = `--- FILE: ${relPath} ---\n${formattedBody}\n`;
                const tokens = estimateTokens(block);
                fileStats.push({
                    relativePath: relPath,
                    tokens,
                    mode: compressCode ? 'minified' : 'full'
                });
                context += block;
            } catch {
                // skip
            }
        }
    }

    if (includeSystemPrompt) {
        context += `==================================================\n`;
        context += `⚠️ یادآوری مهم: اینم در نظر داشته باش که قوانین نوشتاری پلی‌گراندی که توش هستیم هم رعایت کن که عامل انسانی به مشکل نخوره و محدودیت 32768 توکنی خروجی رو هم در نظر داشته باش؛ اگر جوابی بیشتر از این مقدار شد به چند پیام تقسیم کن.\n`;
        context += `==================================================\n`;
    }

    const totalTokens = estimateTokens(context);
    const savedTokens = Math.max(0, originalBaselineTokens - totalTokens);
    const savedPercentage = originalBaselineTokens > 0
        ? Math.max(0, Math.min(99, Math.round((savedTokens / originalBaselineTokens) * 100)))
        : 0;

    fileStats.sort((a, b) => b.tokens - a.tokens);

    return {
        context,
        summary: {
            totalTokens,
            originalTokens: originalBaselineTokens,
            savedTokens,
            savedPercentage,
            fullFilesCount: fullFilesList.length,
            skeletonFilesCount: skeletonFilesList.length,
            topHeavyFiles: fileStats.slice(0, 5)
        }
    };
}

export async function generateProjectContext(
    rootPath: string,
    includedFolders: string[] | null = null,
    options?: Partial<ContextExportOptions>
): Promise<string> {
    const result = await generateSmartContext(rootPath, {
        mode: options?.mode ?? 'full',
        selectedPaths: includedFolders,
        includeLineNumbers: options?.includeLineNumbers ?? false,
        compressCode: options?.compressCode ?? true,
        includeOpenTabs: options?.includeOpenTabs ?? false,
        includeDependencies: options?.includeDependencies ?? true,
        includeSystemPrompt: true
    });
    return result.context;
}

export async function generateProjectStructureAndSource(
    rootPath: string,
    includedFolders: string[] | null = null,
    options?: Partial<ContextExportOptions>
): Promise<string> {
    const result = await generateSmartContext(rootPath, {
        mode: options?.mode ?? 'full',
        selectedPaths: includedFolders,
        includeLineNumbers: options?.includeLineNumbers ?? false,
        compressCode: options?.compressCode ?? true,
        includeOpenTabs: options?.includeOpenTabs ?? false,
        includeDependencies: options?.includeDependencies ?? true,
        includeSystemPrompt: false
    });
    return result.context;
}

export async function generateProjectStructureOnly(
    rootPath: string,
    includedFolders: string[] | null = null
): Promise<string> {
    const settings = loadSettings();
    const allFiles = await getWorkspaceFiles(rootPath, null, settings);
    const files = filterFilesBySelectedPaths(rootPath, allFiles, includedFolders);
    const treeStructure = buildTreeString(rootPath, files);

    let context = `==================================================\n`;
    context += `   PROJECT STRUCTURE ONLY (فقط ساختار پروژه)\n`;
    context += `==================================================\n\n`;
    context += treeStructure + `\n\n`;

    return context;
}

export async function generateRequestedFilesContext(
    rootPath: string,
    requestedRelativeFiles: string[],
    compressCode = true
): Promise<{ context: string; totalTokens: number; fileCount: number }> {
    const fullPaths = requestedRelativeFiles
        .map(rel => path.resolve(rootPath, rel))
        .filter(fullPath => isDocumentOpenInEditor(fullPath) || fs.existsSync(fullPath));

    let context = `==================================================\n`;
    context += `   REQUESTED SOURCE FILES (محتوای کامل فایل‌های درخواستی شما)\n`;
    context += `==================================================\n\n`;
    context += `محتوای کامل فایل‌هایی که با دستور NEED_FILES درخواست کرده بودید در ادامه آمده است. لطفاً تغییرات را با فرمت دقیق SEARCH/REPLACE ارسال کنید:\n\n`;

    for (const file of fullPaths) {
        const relPath = path.relative(rootPath, file).replace(/\\/g, '/');
        try {
            const rawContent = readLatestFileContent(file);
            const finalContent = compressCode ? compressSourceCode(rawContent, file) : rawContent;
            context += `--- FILE: ${relPath} ---\n${finalContent}\n\n`;
        } catch {
            // skip
        }
    }

    context += `==================================================\n`;
    context += `⚠️ یادآوری مهم: اینم در نظر داشته باش که قوانین نوشتاری پلی‌گراندی که توش هستیم هم رعایت کن که عامل انسانی به مشکل نخوره و محدودیت 32768 توکنی خروجی رو هم در نظر داشته باش؛ اگر جوابی بیشتر از این مقدار شد به چند پیام تقسیم کن.\n`;
    context += `==================================================\n`;

    return {
        context,
        totalTokens: estimateTokens(context),
        fileCount: fullPaths.length
    };
}

export async function generatePatchedFilesContext(
    rootPath: string,
    patchedRelativeFiles: string[],
    includeLineNumbers = false
): Promise<string> {
    const fullPaths = patchedRelativeFiles
        .map(rel => path.resolve(rootPath, rel))
        .filter(fullPath => isDocumentOpenInEditor(fullPath) || fs.existsSync(fullPath));

    const treeStructure = buildTreeString(rootPath, fullPaths);

    let context = `==================================================\n`;
    context += `   PATCHED FILES CONTEXT (محتوای کامل فایل‌های پچ‌شده جهت بررسی)\n`;
    context += `==================================================\n\n`;
    context += `فایل‌های زیر پس از اعمال پچ به‌روزرسانی شده‌اند. محتوای کامل و جدید آن‌ها در ادامه آمده است:\n\n`;
    context += treeStructure + `\n\n`;

    context += `==================================================\n`;
    context += `   UPDATED SOURCE FILES (سورس کامل اسکریپت‌های پچ‌شده)\n`;
    context += `==================================================\n\n`;

    appendFileContents(rootPath, fullPaths, ctx => { context += ctx; }, includeLineNumbers);

    return context;
}

function isSameFilePath(a: string, b: string): boolean {
    const normA = vscode.Uri.file(a).fsPath;
    const normB = vscode.Uri.file(b).fsPath;
    return process.platform === 'win32'
        ? normA.toLowerCase() === normB.toLowerCase()
        : normA === normB;
}

function isDocumentOpenInEditor(filePath: string): boolean {
    return vscode.workspace.textDocuments.some(doc => isSameFilePath(doc.uri.fsPath, filePath));
}

function readLatestFileContent(filePath: string): string {
    const openDoc = vscode.workspace.textDocuments.find(doc => isSameFilePath(doc.uri.fsPath, filePath));
    if (openDoc) {
        return openDoc.getText();
    }
    return fs.readFileSync(filePath, 'utf-8');
}

function buildNumberedLines(content: string): string {
    const lines = content.split(/\r?\n/);
    return lines.map((line, index) => `${index + 1} | ${line}`).join('\n') + '\n';
}

function appendFileContents(
    rootPath: string,
    files: string[],
    append: (chunk: string) => void,
    includeLineNumbers = false
): void {
    for (const file of files) {
        const relPath = path.relative(rootPath, file).replace(/\\/g, '/');
        try {
            const content = readLatestFileContent(file);
            append(`--- FILE: ${relPath} ---\n`);
            if (includeLineNumbers) {
                append(buildNumberedLines(content));
            } else {
                append(content + `\n`);
            }
            append(`\n`);
        } catch {
            // skip
        }
    }
}

function filterFilesBySelectedPaths(
    rootPath: string,
    allFiles: string[],
    selectedPaths: string[] | null
): string[] {
    if (selectedPaths === null) {
        return allFiles;
    }

    const normalizedSelections = selectedPaths
        .map(p => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
        .filter(Boolean);

    if (normalizedSelections.length === 0) {
        return allFiles.filter(fullPath => {
            const rel = path.relative(rootPath, fullPath).replace(/\\/g, '/');
            return !rel.includes('/');
        });
    }

    return allFiles.filter(fullPath => {
        const rel = path.relative(rootPath, fullPath).replace(/\\/g, '/');
        return normalizedSelections.some(sel => rel === sel || rel.startsWith(sel + '/'));
    });
}

async function getWorkspaceFiles(
    dir: string,
    includedFolders: string[] | null,
    settings: ExportSettings,
    currentRelPath = ''
): Promise<string[]> {
    let results: string[] = [];
    let list: string[];
    try {
        list = fs.readdirSync(dir);
    } catch {
        return [];
    }

    for (const item of list) {
        const fullPath = path.join(dir, item);
        const relItemPath = currentRelPath ? `currentRelPath/{item}` : item;

        try {
            const stat = fs.statSync(fullPath);
            if (stat.isDirectory()) {
                if (settings.excludeFolders.has(item)) {
                    continue;
                }
                if (includedFolders !== null) {
                    const normalizedIncluded = includedFolders.map(p => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
                    const matchesFolder = normalizedIncluded.some(
                        sel => sel === relItemPath || sel.startsWith(relItemPath + '/') || relItemPath.startsWith(sel + '/')
                    );
                    if (!matchesFolder) {
                        continue;
                    }
                }
                const subFiles = await getWorkspaceFiles(fullPath, includedFolders, settings, relItemPath);
                results = results.concat(subFiles);
            } else {
                if (isFileExcluded(item, settings)) {
                    continue;
                }
                if (isBinaryFile(fullPath)) {
                    continue;
                }
                if (stat.size > MAX_FILE_SIZE) {
                    continue;
                }
                results.push(fullPath);
            }
        } catch {
            // ignore
        }
    }
    return results;
}

type TreeNode = { name: string; children: Map<string, TreeNode> };

function buildTreeString(rootPath: string, files: string[]): string {
    const root: TreeNode = { name: '.', children: new Map() };

    for (const file of files) {
        const rel = path.relative(rootPath, file).replace(/\\/g, '/');
        const segments = rel.split('/');
        let node = root;
        for (const seg of segments) {
            let child = node.children.get(seg);
            if (!child) {
                child = { name: seg, children: new Map() };
                node.children.set(seg, child);
            }
            node = child;
        }
    }

    const lines: string[] = ['.'];
    renderNode(root, '', lines);
    return lines.join('\n');
}

function renderNode(node: TreeNode, prefix: string, lines: string[]): void {
    const entries = [...node.children.values()].sort((a, b) =>
        a.name.localeCompare(b.name, 'en', { numeric: true })
    );

    entries.sort((a, b) => {
        const aIsDir = a.children.size > 0;
        const bIsDir = b.children.size > 0;
        if (aIsDir !== bIsDir) {
            return aIsDir ? -1 : 1;
        }
        return 0;
    });

    entries.forEach((child, index) => {
        const isLast = index === entries.length - 1;
        const branch = isLast ? '└── ' : '├── ';
        lines.push(`${prefix}${branch}${child.name}`);

        if (child.children.size > 0) {
            const nextPrefix = prefix + (isLast ? '    ' : '│   ');
            renderNode(child, nextPrefix, lines);
        }
    });
}

export { formatTokenCount };

