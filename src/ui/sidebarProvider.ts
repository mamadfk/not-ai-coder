import * as vscode from 'vscode';
import * as crypto from 'crypto';
import {
    generateSmartContext,
    generateProjectStructureOnly,
    generatePatchedFilesContext,
    generateRequestedFilesContext,
    getWorkspaceTreeWithTokens,
    getOpenEditorRelativePaths,
    getGitModifiedRelativePaths,
    formatTokenCount,
    ContextExportMode,
    ContextExportOptions
} from '../exporter/contextExporter';
import { parseAndApplyAiResponse } from '../patcher/aiPatcher';

export class SidebarWebviewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'aiDiffAssistant.sidebarView';
    private _view?: vscode.WebviewView;
    private readonly _patchedFiles = new Set<string>();

    constructor(private readonly _extensionUri: vscode.Uri) {}

    public addPatchedFiles(files: string[]) {
        for (const f of files) {
            if (f) {
                this._patchedFiles.add(f);
            }
        }
        this._sendPatchedFiles();
    }

    private _sendPatchedFiles() {
        if (this._view) {
            this._view.webview.postMessage({
                type: 'patchedFilesList',
                files: Array.from(this._patchedFiles)
            });
        }
    }

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ) {
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri]
        };

        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

        webviewView.webview.onDidReceiveMessage(async message => {
            switch (message.type) {
                case 'getFolders':
                case 'refreshTree':
                    await this._handleGetWorkspaceTree(webviewView);
                    this._sendPatchedFiles();
                    break;
                case 'selectOpenTabs':
                    await this._handleSelectOpenTabs(webviewView);
                    break;
                case 'selectGitModified':
                    await this._handleSelectGitModified(webviewView);
                    break;
                case 'copyContext':
                    await this._handleSmartCopy(this._extractExportOptions(message, true));
                    break;
                case 'copyStructureAndSource':
                    await this._handleSmartCopy(this._extractExportOptions(message, false));
                    break;
                case 'copyStructure':
                    await this._handleCopyStructure(message.selectedPaths || null);
                    break;
                case 'applyAiResponse':
                    await this._handleApplyAiResponse(message.value);
                    break;
                case 'copyPatchedFiles':
                    await this._handleCopyPatchedFiles();
                    break;
                case 'resetPatchedFiles':
                    this._handleResetPatchedFiles();
                    break;
            }
        });
    }

    private _extractExportOptions(message: Record<string, unknown>, includeSystemPrompt: boolean): ContextExportOptions {
        const rawMode = String(message.mode || 'full') as ContextExportMode;
        const selectedPaths = Array.isArray(message.selectedPaths)
            ? (message.selectedPaths as string[])
            : [];

        return {
            mode: rawMode,
            selectedPaths,
            compressCode: message.compressCode !== false,
            includeDependencies: message.includeDependencies !== false,
            includeOpenTabs: Boolean(message.includeOpenTabs),
            includeLineNumbers: Boolean(message.includeLineNumbers),
            includeSystemPrompt
        };
    }

    private async _handleGetWorkspaceTree(webviewView: vscode.WebviewView) {
        try {
            const folders = vscode.workspace.workspaceFolders;
            if (!folders || folders.length === 0) {
                webviewView.webview.postMessage({
                    type: 'workspaceTree',
                    tree: [],
                    totalTokens: 0,
                    fileCount: 0,
                    openTabs: []
                });
                return;
            }

            const rootPath = folders[0].uri.fsPath;
            const { tree, totalTokens, fileCount } = await getWorkspaceTreeWithTokens(rootPath);
            const openTabs = getOpenEditorRelativePaths(rootPath);

            webviewView.webview.postMessage({
                type: 'workspaceTree',
                tree,
                totalTokens,
                fileCount,
                openTabs
            });
        } catch (err: unknown) {
            webviewView.webview.postMessage({
                type: 'workspaceTree',
                tree: [],
                totalTokens: 0,
                fileCount: 0,
                openTabs: [],
                error: errorMessage(err)
            });
        }
    }

    private async _handleSelectOpenTabs(webviewView: vscode.WebviewView) {
        const rootPath = await this._requireRootPath();
        if (!rootPath) return;

        const openTabs = getOpenEditorRelativePaths(rootPath);
        if (openTabs.length === 0) {
            vscode.window.showWarningMessage('هیچ فایل بازی در تب‌های فعلی ادیتور یافت نشد.');
            return;
        }

        webviewView.webview.postMessage({
            type: 'selectPathsInTree',
            paths: openTabs
        });
        vscode.window.showInformationMessage(`${openTabs.length} تب باز ادیتور در درخت فایل‌ها انتخاب شد.`);
    }

    private async _handleSelectGitModified(webviewView: vscode.WebviewView) {
        const rootPath = await this._requireRootPath();
        if (!rootPath) return;

        const modified = getGitModifiedRelativePaths(rootPath);
        if (modified.length === 0) {
            vscode.window.showWarningMessage('هیچ فایل تغییریافته یا جدیدی در Git یافت نشد.');
            return;
        }

        webviewView.webview.postMessage({
            type: 'selectPathsInTree',
            paths: modified
        });
        vscode.window.showInformationMessage(`${modified.length} فایل تغییریافته در Git انتخاب شد.`);
    }

    private async _handleSmartCopy(options: ContextExportOptions) {
        const rootPath = await this._requireRootPath();
        if (!rootPath) return;

        if (!options.selectedPaths || options.selectedPaths.length === 0) {
            vscode.window.showWarningMessage('لطفاً حداقل یک پوشه یا فایل را از درخت تیک بزنید!');
            return;
        }

        try {
            const { context, summary } = await generateSmartContext(rootPath, options);
            await vscode.env.clipboard.writeText(context);

            if (this._view) {
                this._view.webview.postMessage({
                    type: 'optimizationSummary',
                    summary
                });
            }

            const tokenStr = formatTokenCount(summary.totalTokens);
            const savedStr = summary.savedPercentage > 0 ? ` — ${summary.savedPercentage}% فشرده‌تر` : '';
            const detailsStr = summary.skeletonFilesCount > 0
                ? ` (${summary.fullFilesCount} فایل کامل + ${summary.skeletonFilesCount} اسکلت)`
                : ` (${summary.fullFilesCount} فایل)`;

            vscode.window.showInformationMessage(
                `کانتکست بهینه در کلیپ‌بورد کپی شد! مصرف: ~${tokenStr} توکن${savedStr}${detailsStr}`
            );
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`خطا در ایجاد کانتکست پروژه: ${errorMessage(err)}`);
        }
    }

    private async _handleCopyStructure(selectedPaths: string[] | null) {
        const rootPath = await this._requireRootPath();
        if (!rootPath) return;

        try {
            const pathsFilter = selectedPaths && selectedPaths.length > 0 ? selectedPaths : null;
            const structureText = await generateProjectStructureOnly(rootPath, pathsFilter);
            await vscode.env.clipboard.writeText(structureText);
            vscode.window.showInformationMessage(`فقط ساختار درختی موارد انتخابی در کلیپ‌بورد کپی شد!`);
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`خطا در ایجاد ساختار پروژه: ${errorMessage(err)}`);
        }
    }

    private async _handleApplyAiResponse(aiResponse: string) {
        const rootPath = await this._requireRootPath();
        if (!rootPath) return;

        if (!aiResponse || !aiResponse.trim()) {
            vscode.window.showWarningMessage('لطفاً ابتدا خروجی هوش مصنوعی را در کادر پیست کنید!');
            return;
        }

        try {
            const { successCount, errors, patchedFiles, neededFiles } = await parseAndApplyAiResponse(aiResponse, rootPath);

            if (neededFiles.length > 0 && successCount === 0) {
                const { context, totalTokens, fileCount } = await generateRequestedFilesContext(
                    rootPath,
                    neededFiles,
                    true
                );
                await vscode.env.clipboard.writeText(context);

                vscode.window.showInformationMessage(
                    `🔍 فقط سورس کامل ${fileCount} فایل درخواستی (~${formatTokenCount(totalTokens)} توکن) در کلیپ‌بورد کپی شد! اکنون در پلی‌گراند Paste کنید.`
                );
                return;
            }

            if (patchedFiles.length > 0) {
                this.addPatchedFiles(patchedFiles);
            }

            if (successCount > 0) {
                vscode.window.showInformationMessage(`تغییرات با موفقیت در ${successCount} فایل / بلوک کد اعمال شد.`);
            }

            if (errors.length > 0) {
                vscode.window.showErrorMessage(`برخی خطاها هنگام اعمال کد رخ داد:\n${errors.join('\n')}`);
            }
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`خطا در اجرای پچ: ${errorMessage(err)}`);
        }
    }

    private async _handleCopyPatchedFiles() {
        const rootPath = await this._requireRootPath();
        if (!rootPath) return;

        if (this._patchedFiles.size === 0) {
            vscode.window.showWarningMessage('هنوز هیچ فایل پچ‌شده‌ای در لیست وجود ندارد!');
            return;
        }

        try {
            const files = Array.from(this._patchedFiles);
            const contextText = await generatePatchedFilesContext(rootPath, files);
            await vscode.env.clipboard.writeText(contextText);
            vscode.window.showInformationMessage(`محتوای کامل ${files.length} اسکریپت پچ‌شده در کلیپ‌بورد کپی شد!`);
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`خطا در کپی تغییرات پچ: ${errorMessage(err)}`);
        }
    }

    private _handleResetPatchedFiles() {
        this._patchedFiles.clear();
        this._sendPatchedFiles();
        vscode.window.showInformationMessage('لیست فایل‌های پچ‌شده ریست شد.');
    }

    private async _requireRootPath(): Promise<string | undefined> {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders || folders.length === 0) {
            vscode.window.showErrorMessage('هیچ پوشه یا پروژه‌ای در VS Code باز نیست!');
            return undefined;
        }

        if (folders.length === 1) {
            return folders[0].uri.fsPath;
        }

        const picked = await vscode.window.showWorkspaceFolderPick({
            placeHolder: 'پروژه‌ای که می‌خواهید عملیات روی آن انجام شود را انتخاب کنید:'
        });
        return picked?.uri.fsPath;
    }

    private _getHtmlForWebview(webview: vscode.Webview): string {
        const nonce = getNonce();

        const csp = [
            `default-src 'none'`,
            `img-src ${webview.cspSource} https:`,
            `style-src 'unsafe-inline' ${webview.cspSource}`,
            `script-src 'nonce-${nonce}'`,
            `font-src ${webview.cspSource}`
        ].join('; ');

        return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <title>Not AI Coder</title>
    <style>
        body {
            font-family: var(--vscode-font-family, system-ui, sans-serif);
            padding: 12px;
            color: var(--vscode-foreground);
            background-color: var(--vscode-sideBar-background);
            direction: rtl;
        }
        .card {
            background-color: var(--vscode-editor-background);
            border: 1px solid var(--vscode-widget-border, #3c3c3c);
            border-radius: 6px;
            padding: 12px;
            margin-bottom: 14px;
        }
        h3 {
            margin-top: 0;
            margin-bottom: 8px;
            font-size: 1.05em;
            color: var(--vscode-symbolIcon-keywordForeground, #007acc);
            display: flex;
            align-items: center;
            gap: 6px;
        }
        p {
            font-size: 0.85em;
            line-height: 1.4;
            opacity: 0.85;
            margin-top: 0;
            margin-bottom: 10px;
        }
        .search-box {
            width: 100%;
            box-sizing: border-box;
            padding: 6px 8px;
            margin-bottom: 8px;
            background-color: var(--vscode-input-background);
            color: var(--vscode-input-foreground);
            border: 1px solid var(--vscode-input-border, #444);
            border-radius: 4px;
            font-size: 0.82em;
            direction: rtl;
        }
        .search-box:focus {
            outline: 1px solid var(--vscode-focusBorder);
        }
        .folder-menu {
            background-color: var(--vscode-input-background);
            border: 1px solid var(--vscode-input-border, #444);
            border-radius: 4px;
            padding: 6px 8px;
            margin-bottom: 10px;
            max-height: 240px;
            overflow-y: auto;
            direction: ltr;
            text-align: left;
        }
        .tree-node {
            margin-bottom: 2px;
        }
        .tree-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 4px;
            font-size: 0.82em;
            padding: 2px 3px;
            border-radius: 3px;
        }
        .tree-row:hover {
            background-color: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12));
        }
        .tree-left {
            display: flex;
            align-items: center;
            gap: 5px;
            min-width: 0;
            flex: 1;
        }
        .tree-left label {
            cursor: pointer;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .tree-left input {
            cursor: pointer;
            margin: 0;
        }
        .tree-toggle {
            cursor: pointer;
            user-select: none;
            width: 14px;
            display: inline-block;
            text-align: center;
            font-size: 0.75em;
            opacity: 0.8;
        }
        .tree-children {
            padding-left: 16px;
            border-left: 1px dashed var(--vscode-widget-border, rgba(128,128,128,0.25));
            margin-left: 6px;
        }
        .tree-children.collapsed {
            display: none;
        }
        .token-pill {
            font-size: 0.72em;
            padding: 1px 5px;
            border-radius: 8px;
            background-color: rgba(128,128,128,0.18);
            opacity: 0.85;
            white-space: nowrap;
            font-family: var(--vscode-editor-font-family, monospace);
        }
        .token-pill.heavy {
            background-color: rgba(244, 135, 113, 0.25);
            color: var(--vscode-errorForeground, #f48771);
            font-weight: bold;
        }
        .toolbar {
            display: flex;
            flex-wrap: wrap;
            gap: 6px 10px;
            margin-bottom: 8px;
            align-items: center;
        }
        .toolbar a {
            font-size: 0.76em;
            cursor: pointer;
            text-decoration: none;
            padding: 2px 6px;
            border-radius: 3px;
            background-color: var(--vscode-button-secondaryBackground, #3a3d41);
            color: var(--vscode-button-secondaryForeground, #ffffff);
            opacity: 0.9;
        }
        .toolbar a:hover {
            opacity: 1;
            background-color: var(--vscode-button-secondaryHoverBackground, #45494e);
        }
        .opt-box {
            background-color: var(--vscode-input-background);
            border: 1px solid var(--vscode-input-border, #444);
            border-radius: 4px;
            padding: 8px;
            margin-bottom: 10px;
        }
        .opt-title {
            font-size: 0.8em;
            font-weight: bold;
            margin-bottom: 6px;
            display: block;
            color: var(--vscode-symbolIcon-keywordForeground, #007acc);
        }
        .mode-select {
            width: 100%;
            padding: 6px;
            margin-bottom: 8px;
            background-color: var(--vscode-dropdown-background, var(--vscode-input-background));
            color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
            border: 1px solid var(--vscode-dropdown-border, #555);
            border-radius: 4px;
            font-size: 0.82em;
            direction: rtl;
        }
        .opt-check {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: 0.79em;
            margin-bottom: 5px;
            cursor: pointer;
        }
        .opt-check:last-child {
            margin-bottom: 0;
        }
        .summary-banner {
            display: none;
            background-color: rgba(14, 99, 156, 0.18);
            border: 1px solid var(--vscode-focusBorder, #007acc);
            border-radius: 5px;
            padding: 8px;
            margin-bottom: 10px;
            font-size: 0.79em;
            line-height: 1.45;
        }
        .summary-banner.visible {
            display: block;
        }
        .heavy-list {
            margin-top: 5px;
            padding-top: 5px;
            border-top: 1px dashed rgba(128,128,128,0.3);
            direction: ltr;
            text-align: left;
            font-size: 0.92em;
        }
        button {
            width: 100%;
            padding: 9px 12px;
            background-color: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            border-radius: 4px;
            font-weight: bold;
            font-size: 0.88em;
            cursor: pointer;
            transition: background-color 0.2s;
            display: flex;
            justify-content: center;
            align-items: center;
            gap: 6px;
            margin-bottom: 8px;
        }
        button:hover {
            background-color: var(--vscode-button-hoverBackground);
        }
        .btn-secondary {
            background-color: var(--vscode-button-secondaryBackground, #3a3d41);
            color: var(--vscode-button-secondaryForeground, #ffffff);
        }
        .btn-secondary:hover {
            background-color: var(--vscode-button-secondaryHoverBackground, #45494e);
        }
        .btn-apply {
            background-color: var(--vscode-statusBarItem-remoteBackground, #0e639c);
            margin-bottom: 0;
        }
        .card-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 8px;
        }
        .card-header h3 {
            margin-bottom: 0;
        }
        .badge {
            background-color: var(--vscode-badge-background, #4d4d4d);
            color: var(--vscode-badge-foreground, #ffffff);
            font-size: 0.75em;
            padding: 2px 7px;
            border-radius: 10px;
            font-weight: bold;
        }
        .patched-item {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: 0.82em;
            padding: 3px 4px;
            border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.2));
            word-break: break-all;
        }
        .patched-item:last-child {
            border-bottom: none;
        }
        .btn-row {
            display: flex;
            gap: 8px;
        }
        .btn-row button {
            margin-bottom: 0;
        }
        .btn-reset {
            flex: 0 0 34%;
            background-color: var(--vscode-button-secondaryBackground, #3a3d41);
            color: var(--vscode-button-secondaryForeground, #ffffff);
        }
        .btn-reset:hover {
            background-color: var(--vscode-errorForeground, #f48771);
            color: #ffffff;
        }
        textarea {
            width: 100%;
            height: 150px;
            box-sizing: border-box;
            background-color: var(--vscode-input-background);
            color: var(--vscode-input-foreground);
            border: 1px solid var(--vscode-input-border, #555);
            border-radius: 4px;
            padding: 8px;
            resize: vertical;
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 0.85em;
            direction: ltr;
            text-align: left;
        }
        textarea:focus {
            outline: 1px solid var(--vscode-focusBorder);
        }
        .footer {
            font-size: 0.78em;
            text-align: center;
            opacity: 0.6;
            margin-top: 15px;
        }
    </style>
</head>
<body>
    <div class="card">
        <div class="card-header">
            <h3>📂 ۱. انتخاب هوشمند و بهینه‌سازی توکن</h3>
            <span id="liveTokenBadge" class="badge" title="توکن تخمینی موارد انتخابی">0 توکن</span>
        </div>
        <p>پوشه‌ها یا فایل‌های موردنظر را تیک بزنید (موارد تیک‌نخورده کاملاً نادیده گرفته می‌شوند):</p>

        <input type="text" id="treeSearch" class="search-box" placeholder="🔍 جستجوی سریع فایل یا پوشه..." />

        <div class="toolbar">
            <a id="selectAll" title="انتخاب تمام فایل‌ها">✅ همه</a>
            <a id="deselectAll" title="لغو انتخاب همه">❌ هیچ‌کدام</a>
            <a id="selectOpenTabs" title="انتخاب خودکار فایل‌های باز در ادیتور">📑 تب‌های باز</a>
            <a id="selectGitModified" title="انتخاب فایل‌های تغییریافته در Git">🌿 تغییرات Git</a>
            <a id="refreshTree" title="محاسبه مجدد درخت و توکن‌ها">🔄</a>
        </div>

        <div id="folderContainer" class="folder-menu">
            <span style="font-size:0.8em; opacity:0.6;">در حال دریافت درخت فایل‌ها...</span>
        </div>

        <div class="opt-box">
            <span class="opt-title">⚡ استراتژی خروجی (فقط روی موارد تیک‌خورده):</span>
            <select id="contextMode" class="mode-select">
                <option value="full" selected>📦 سورس کاملِ موارد تیک‌خورده (بدون شماره خط و فشرده)</option>
                <option value="scout">🔍 استعلام دو مرحله‌ای از موارد تیک‌خورده (روش Antigravity)</option>
                <option value="skeleton">🦴 فقط اسکلتِ موارد تیک‌خورده (Repo Map — کاهش ۹۰٪ توکن)</option>
                <option value="hybrid">🚀 هیبریدی (تب‌های باز کامل + اسکلت بقیه موارد تیک‌خورده)</option>
            </select>

            <label class="opt-check">
                <input type="checkbox" id="chkCompress" checked />
                <span>🗜️ فشرده‌سازی کد (حذف کامنت‌ها و خطوط خالی اضافه)</span>
            </label>
            <label class="opt-check">
                <input type="checkbox" id="chkDeps" checked />
                <span>🔗 افزودن خودکار فایل‌های Import شده در محدوده انتخابی</span>
            </label>
            <label class="opt-check">
                <input type="checkbox" id="chkOpenTabs" />
                <span>📑 افزودن خودکار تب‌های باز ادیتور به سورس کامل</span>
            </label>
            <label class="opt-check">
                <input type="checkbox" id="chkLineNumbers" />
                <span>🔢 درج شماره خط (غیرفعال = ۴۰٪ مصرف توکن کمتر)</span>
            </label>
        </div>

        <div id="summaryBanner" class="summary-banner"></div>

        <button id="btnCopy">📋 کپی هوشمند پرامپت + کانتکست بهینه</button>
        <button id="btnCopyStructureAndSource" class="btn-secondary">🗂️ کپی ساختار + کد بهینه (بدون پرامپت)</button>
        <button id="btnCopyStructure" class="btn-secondary">🌳 کپی "فقط" ساختار درختی پروژه</button>
    </div>

    <div class="card">
        <h3>⚡ ۲. اعمال پاسخ هوش مصنوعی</h3>
        <p>پاسخ یا کد دریافتی از AI Playground را در کادر زیر پیست کنید:</p>
        <textarea id="aiText" placeholder="// Paste AI response code blocks here..."></textarea>
        <button id="btnApply" class="btn-apply" style="margin-top: 10px;">🚀 اعمال هوشمند تغییرات (Apply Patch)</button>
    </div>

    <div class="card">
        <div class="card-header">
            <h3>📑 ۳. اسکریپت‌های پچ‌شده</h3>
            <span id="patchedCountBadge" class="badge">0</span>
        </div>
        <p>فایل‌هایی که پچ می‌شوند در این لیست می‌مانند تا بتوانید محتوای کامل آن‌ها را برای بررسی مجدد کپی کنید:</p>
        <div id="patchedFilesContainer" class="folder-menu">
            <span style="font-size:0.8em; opacity:0.6;">هنوز پچی اعمال نشده است.</span>
        </div>
        <div class="btn-row">
            <button id="btnCopyPatched">📋 کپی تغییرات پچ</button>
            <button id="btnResetPatched" class="btn-reset">🗑️ ریست</button>
        </div>
    </div>

    <div class="footer">
        Not AI Coder — مدیریت هوشمند پرامپت و دیف کد
    </div>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();

        vscode.postMessage({ type: 'getFolders' });

        let totalProjectTokens = 0;

        function formatTok(tokens) {
            if (tokens >= 1000000) return (tokens / 1000000).toFixed(2) + 'M';
            if (tokens >= 1000) return (tokens / 1000).toFixed(1) + 'K';
            return String(tokens);
        }

        function updateLiveTokenBadge() {
            const badge = document.getElementById('liveTokenBadge');
            let selectedTokens = 0;
            let selectedFilesCount = 0;
            document.querySelectorAll('#folderContainer input.file-cb:checked').forEach(cb => {
                selectedTokens += Number(cb.dataset.tokens || 0);
                selectedFilesCount++;
            });

            if (selectedFilesCount === 0) {
                badge.textContent = 'انتخابی: 0 / کل: ~' + formatTok(totalProjectTokens);
            } else {
                badge.textContent = 'انتخابی: ~' + formatTok(selectedTokens) + ' / ' + formatTok(totalProjectTokens);
            }
        }

        function syncParentCheckboxes(element) {
            let parentContainer = element.closest('.tree-children');
            while (parentContainer) {
                const parentNode = parentContainer.parentElement;
                if (!parentNode) break;
                const parentCb = parentNode.querySelector(':scope > .tree-row input.dir-cb');
                if (parentCb) {
                    const childFileCbs = Array.from(parentContainer.querySelectorAll('input.file-cb'));
                    if (childFileCbs.length > 0) {
                        const checkedCount = childFileCbs.filter(c => c.checked).length;
                        parentCb.checked = checkedCount === childFileCbs.length;
                        parentCb.indeterminate = checkedCount > 0 && checkedCount < childFileCbs.length;
                    }
                }
                parentContainer = parentNode.closest('.tree-children');
            }
        }

        function createTreeDomNode(item, depth) {
            const nodeDiv = document.createElement('div');
            nodeDiv.className = 'tree-node';
            nodeDiv.dataset.name = item.name.toLowerCase();
            nodeDiv.dataset.path = item.relativePath.toLowerCase();

            const rowDiv = document.createElement('div');
            rowDiv.className = 'tree-row';

            const leftDiv = document.createElement('div');
            leftDiv.className = 'tree-left';

            const toggleSpan = document.createElement('span');
            toggleSpan.className = 'tree-toggle';
            toggleSpan.textContent = item.isDirectory ? '▸' : '';

            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = item.relativePath;
            input.dataset.path = item.relativePath;
            input.dataset.tokens = String(item.tokens || 0);
            input.className = item.isDirectory ? 'dir-cb' : 'file-cb';

            const label = document.createElement('label');
            label.textContent = (item.isDirectory ? '📁 ' : '📄 ') + item.name;
            label.title = item.relativePath + ' (~' + formatTok(item.tokens || 0) + ' tokens)';

            leftDiv.appendChild(toggleSpan);
            leftDiv.appendChild(input);
            leftDiv.appendChild(label);

            const tokenPill = document.createElement('span');
            tokenPill.className = 'token-pill' + ((item.tokens || 0) >= 10000 ? ' heavy' : '');
            tokenPill.textContent = formatTok(item.tokens || 0);

            rowDiv.appendChild(leftDiv);
            rowDiv.appendChild(tokenPill);
            nodeDiv.appendChild(rowDiv);

            if (item.isDirectory && Array.isArray(item.children) && item.children.length > 0) {
                const childrenDiv = document.createElement('div');
                childrenDiv.className = 'tree-children collapsed';

                item.children.forEach(child => {
                    childrenDiv.appendChild(createTreeDomNode(child, depth + 1));
                });

                nodeDiv.appendChild(childrenDiv);

                const toggleCollapse = () => {
                    const isCollapsed = childrenDiv.classList.toggle('collapsed');
                    toggleSpan.textContent = isCollapsed ? '▸' : '▾';
                };

                toggleSpan.addEventListener('click', toggleCollapse);
                label.addEventListener('click', e => {
                    e.preventDefault();
                    toggleCollapse();
                });

                input.addEventListener('change', () => {
                    const checked = input.checked;
                    input.indeterminate = false;
                    childrenDiv.querySelectorAll('input[type="checkbox"]').forEach(cb => {
                        cb.checked = checked;
                        cb.indeterminate = false;
                    });
                    syncParentCheckboxes(nodeDiv);
                    updateLiveTokenBadge();
                });
            } else {
                label.addEventListener('click', () => {
                    input.checked = !input.checked;
                    syncParentCheckboxes(nodeDiv);
                    updateLiveTokenBadge();
                });
                input.addEventListener('change', () => {
                    syncParentCheckboxes(nodeDiv);
                    updateLiveTokenBadge();
                });
            }

            return nodeDiv;
        }

        function renderWorkspaceTree(tree, totalTokens) {
            totalProjectTokens = totalTokens || 0;
            const container = document.getElementById('folderContainer');
            container.innerHTML = '';

            if (!tree || tree.length === 0) {
                const span = document.createElement('span');
                span.style.fontSize = '0.8em';
                span.style.opacity = '0.6';
                span.textContent = 'فایلی در پروژه یافت نشد.';
                container.appendChild(span);
                updateLiveTokenBadge();
                return;
            }

            tree.forEach(item => {
                container.appendChild(createTreeDomNode(item, 0));
            });

            updateLiveTokenBadge();
        }

        function selectPathsInTree(paths) {
            const targetSet = new Set((paths || []).map(p => String(p).split('\\\\').join('/')));
            document.querySelectorAll('#folderContainer input[type="checkbox"]').forEach(cb => {
                cb.checked = false;
                cb.indeterminate = false;
            });

            document.querySelectorAll('#folderContainer input[type="checkbox"]').forEach(cb => {
                const p = cb.dataset.path;
                const matched = Array.from(targetSet).some(sel => p === sel || p.startsWith(sel + '/'));
                if (matched) {
                    cb.checked = true;
                    let parentChildren = cb.closest('.tree-children');
                    while (parentChildren) {
                        parentChildren.classList.remove('collapsed');
                        const parentNode = parentChildren.parentElement;
                        if (parentNode) {
                            const toggle = parentNode.querySelector(':scope > .tree-row .tree-toggle');
                            if (toggle) toggle.textContent = '▾';
                        }
                        parentChildren = parentNode ? parentNode.closest('.tree-children') : null;
                    }
                    syncParentCheckboxes(cb);
                }
            });

            updateLiveTokenBadge();
        }

        function renderOptimizationSummary(summary) {
            const banner = document.getElementById('summaryBanner');
            if (!summary) return;
            banner.innerHTML = '';
            banner.classList.add('visible');

            const titleDiv = document.createElement('div');
            titleDiv.style.fontWeight = 'bold';
            titleDiv.textContent =
                '✅ کانتکست کپی شد: ~' +
                formatTok(summary.totalTokens) +
                ' توکن (' +
                summary.savedPercentage +
                '% کاهش نسبت به حالت خام ' +
                formatTok(summary.originalTokens) +
                ')';
            banner.appendChild(titleDiv);

            const metaDiv = document.createElement('div');
            metaDiv.textContent =
                '📦 سورس کامل: ' +
                summary.fullFilesCount +
                ' فایل | 🦴 اسکلت (Repo Map): ' +
                summary.skeletonFilesCount +
                ' فایل';
            banner.appendChild(metaDiv);

            if (Array.isArray(summary.topHeavyFiles) && summary.topHeavyFiles.length > 0) {
                const heavyDiv = document.createElement('div');
                heavyDiv.className = 'heavy-list';
                const header = document.createElement('div');
                header.textContent = '🔥 پرمصرف‌ترین فایل‌ها در این خروجی:';
                header.style.direction = 'rtl';
                header.style.textAlign = 'right';
                heavyDiv.appendChild(header);

                summary.topHeavyFiles.slice(0, 3).forEach(f => {
                    const item = document.createElement('div');
                    item.textContent = '• ' + f.relativePath + ' (' + formatTok(f.tokens) + ' - ' + f.mode + ')';
                    heavyDiv.appendChild(item);
                });
                banner.appendChild(heavyDiv);
            }
        }

        function renderPatchedFiles(files) {
            const container = document.getElementById('patchedFilesContainer');
            const badge = document.getElementById('patchedCountBadge');
            container.innerHTML = '';
            const list = Array.isArray(files) ? files : [];
            badge.textContent = String(list.length);

            if (list.length === 0) {
                const span = document.createElement('span');
                span.style.fontSize = '0.8em';
                span.style.opacity = '0.6';
                span.textContent = 'هنوز پچی اعمال نشده است.';
                container.appendChild(span);
                return;
            }

            list.forEach(file => {
                const div = document.createElement('div');
                div.className = 'patched-item';
                div.textContent = '📄 ' + file;
                container.appendChild(div);
            });
        }

        window.addEventListener('message', event => {
            const message = event.data;
            if (message.type === 'workspaceTree') {
                renderWorkspaceTree(message.tree, message.totalTokens);
            } else if (message.type === 'selectPathsInTree') {
                selectPathsInTree(message.paths);
            } else if (message.type === 'optimizationSummary') {
                renderOptimizationSummary(message.summary);
            } else if (message.type === 'patchedFilesList') {
                renderPatchedFiles(message.files);
            }
        });

        // اصلاح طلایی: خواندن تمامی چک‌باکس‌های تیک‌خورده (پوشه‌ها و فایل‌ها)
        function getSelectedPaths() {
            const selected = [];
            document.querySelectorAll('#folderContainer input[type="checkbox"]:checked').forEach(cb => {
                if (cb.value) {
                    selected.push(cb.value);
                }
            });
            return selected;
        }

        function buildMessagePayload(type) {
            return {
                type,
                selectedPaths: getSelectedPaths(),
                mode: document.getElementById('contextMode').value,
                compressCode: document.getElementById('chkCompress').checked,
                includeDependencies: document.getElementById('chkDeps').checked,
                includeOpenTabs: document.getElementById('chkOpenTabs').checked,
                includeLineNumbers: document.getElementById('chkLineNumbers').checked
            };
        }

        document.getElementById('treeSearch').addEventListener('input', e => {
            const q = e.target.value.trim().toLowerCase();
            document.querySelectorAll('#folderContainer .tree-node').forEach(node => {
                if (!q) {
                    node.style.display = '';
                    return;
                }
                const matchSelf = (node.dataset.path || '').includes(q);
                const matchDescendant = Array.from(node.querySelectorAll('.tree-node')).some(child =>
                    (child.dataset.path || '').includes(q)
                );
                if (matchSelf || matchDescendant) {
                    node.style.display = '';
                    if (matchDescendant) {
                        const childrenContainer = node.querySelector(':scope > .tree-children');
                        if (childrenContainer) {
                            childrenContainer.classList.remove('collapsed');
                        }
                    }
                } else {
                    node.style.display = 'none';
                }
            });
        });

        document.getElementById('selectAll').addEventListener('click', () => {
            document.querySelectorAll('#folderContainer input[type="checkbox"]').forEach(cb => {
                cb.checked = true;
                cb.indeterminate = false;
            });
            updateLiveTokenBadge();
        });

        document.getElementById('deselectAll').addEventListener('click', () => {
            document.querySelectorAll('#folderContainer input[type="checkbox"]').forEach(cb => {
                cb.checked = false;
                cb.indeterminate = false;
            });
            updateLiveTokenBadge();
        });

        document.getElementById('selectOpenTabs').addEventListener('click', () => {
            vscode.postMessage({ type: 'selectOpenTabs' });
        });

        document.getElementById('selectGitModified').addEventListener('click', () => {
            vscode.postMessage({ type: 'selectGitModified' });
        });

        document.getElementById('refreshTree').addEventListener('click', () => {
            vscode.postMessage({ type: 'refreshTree' });
        });

        document.getElementById('btnCopy').addEventListener('click', () => {
            vscode.postMessage(buildMessagePayload('copyContext'));
        });

        document.getElementById('btnCopyStructure').addEventListener('click', () => {
            vscode.postMessage({ type: 'copyStructure', selectedPaths: getSelectedPaths() });
        });

        document.getElementById('btnCopyStructureAndSource').addEventListener('click', () => {
            vscode.postMessage(buildMessagePayload('copyStructureAndSource'));
        });

        document.getElementById('btnApply').addEventListener('click', () => {
            const val = document.getElementById('aiText').value;
            vscode.postMessage({ type: 'applyAiResponse', value: val });
        });

        document.getElementById('btnCopyPatched').addEventListener('click', () => {
            vscode.postMessage({ type: 'copyPatchedFiles' });
        });

        document.getElementById('btnResetPatched').addEventListener('click', () => {
            vscode.postMessage({ type: 'resetPatchedFiles' });
        });
    </script>
</body>
</html>`;
    }
}

function getNonce(): string {
    return crypto.randomBytes(16).toString('base64');
}

export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}