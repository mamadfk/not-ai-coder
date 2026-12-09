import * as vscode from 'vscode';
import { SidebarWebviewProvider, errorMessage } from './ui/sidebarProvider';
import {
    generateSmartContext,
    generateProjectStructureOnly,
    generateRequestedFilesContext,
    getRootFolderList,
    formatTokenCount
} from './exporter/contextExporter';
import { parseAndApplyAiResponse } from './patcher/aiPatcher';

export function activate(context: vscode.ExtensionContext) {
    const sidebarProvider = new SidebarWebviewProvider(context.extensionUri);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(SidebarWebviewProvider.viewType, sidebarProvider)
    );

    const copyContextDisposable = vscode.commands.registerCommand('aiDiffAssistant.copyContext', async () => {
        const rootPath = await resolveWorkspaceRoot();
        if (!rootPath) return;

        try {
            const includedFolders = await pickFolders(rootPath);
            if (includedFolders === undefined) return;

            const { context: contextText, summary } = await generateSmartContext(rootPath, {
                mode: 'full',
                selectedPaths: includedFolders,
                compressCode: true,
                includeDependencies: true,
                includeLineNumbers: false,
                includeSystemPrompt: true
            });
            await vscode.env.clipboard.writeText(contextText);
            vscode.window.showInformationMessage(
                `کانتکست بهینه پروژه کپی شد! (~${formatTokenCount(summary.totalTokens)} توکن — ${summary.savedPercentage}% صرفه‌جویی)`
            );
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`خطا در کپی کانتکست: ${errorMessage(err)}`);
        }
    });

    const copyRepoMapDisposable = vscode.commands.registerCommand('aiDiffAssistant.copyRepoMap', async () => {
        const rootPath = await resolveWorkspaceRoot();
        if (!rootPath) return;

        try {
            const includedFolders = await pickFolders(rootPath);
            if (includedFolders === undefined) return;

            const { context: repoMapText, summary } = await generateSmartContext(rootPath, {
                mode: 'skeleton',
                selectedPaths: includedFolders,
                compressCode: true,
                includeLineNumbers: false,
                includeSystemPrompt: true
            });
            await vscode.env.clipboard.writeText(repoMapText);
            vscode.window.showInformationMessage(
                `اسکلت معماری پروژه (Repo Map) در کلیپ‌بورد کپی شد! (~${formatTokenCount(summary.totalTokens)} توکن — ${summary.savedPercentage}% کاهش حجم)`
            );
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`خطا در کپی اسکلت پروژه: ${errorMessage(err)}`);
        }
    });

    const copyStructureDisposable = vscode.commands.registerCommand('aiDiffAssistant.copyStructure', async () => {
        const rootPath = await resolveWorkspaceRoot();
        if (!rootPath) return;

        try {
            const includedFolders = await pickFolders(rootPath);
            if (includedFolders === undefined) return;

            const structureText = await generateProjectStructureOnly(rootPath, includedFolders);
            await vscode.env.clipboard.writeText(structureText);
            vscode.window.showInformationMessage('فقط ساختار درختی پروژه در کلیپ‌بورد کپی شد!');
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`خطا در کپی ساختار: ${errorMessage(err)}`);
        }
    });

    const applyPatchDisposable = vscode.commands.registerCommand('aiDiffAssistant.applyPatch', async () => {
        const rootPath = await resolveWorkspaceRoot();
        if (!rootPath) return;

        const clipboardText = await vscode.env.clipboard.readText();
        if (!clipboardText || !clipboardText.trim()) {
            vscode.window.showWarningMessage('کلیپ‌بورد شما خالی است! لطفاً ابتدا متن پاسخ هوش مصنوعی را کپی کنید.');
            return;
        }

        const { successCount, errors, patchedFiles, neededFiles } = await parseAndApplyAiResponse(clipboardText, rootPath);

        if (neededFiles.length > 0 && successCount === 0) {
            const { context: neededContext, totalTokens, fileCount } = await generateRequestedFilesContext(
                rootPath,
                neededFiles,
                true
            );
            await vscode.env.clipboard.writeText(neededContext);
            vscode.window.showInformationMessage(
                `🔍 فقط سورس کامل ${fileCount} فایل درخواستی هوش مصنوعی (~${formatTokenCount(totalTokens)} توکن) در کلیپ‌بورد کپی شد!`
            );
            return;
        }

        if (patchedFiles.length > 0) {
            sidebarProvider.addPatchedFiles(patchedFiles);
        }

        if (successCount > 0) {
            vscode.window.showInformationMessage(`تغییرات کدهای کپی شده با موفقیت روی ${successCount} بلوک/فایل اعمال شد.`);
        }

        if (errors.length > 0) {
            vscode.window.showErrorMessage(`برخی خطاها هنگام اعمال پچ رخ داد:\n${errors.join('\n')}`);
        }
    });

    context.subscriptions.push(
        copyContextDisposable,
        copyRepoMapDisposable,
        copyStructureDisposable,
        applyPatchDisposable
    );
}

export function deactivate() {}

async function resolveWorkspaceRoot(): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
        vscode.window.showErrorMessage('هیچ پروژه‌ای در VS Code باز نیست!');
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

async function pickFolders(rootPath: string): Promise<string[] | undefined> {
    const rootFolders = await getRootFolderList(rootPath);
    if (rootFolders.length === 0) {
        return [];
    }

    const selected = await vscode.window.showQuickPick(
        rootFolders.map(f => ({ label: `📁 ${f}`, description: f })),
        {
            canPickMany: true,
            placeHolder: 'پوشه‌هایی که می‌خواهید شامل شوند را انتخاب کنید:'
        }
    );

    if (selected === undefined) {
        return undefined;
    }

    return selected.map(s => s.description!);
}