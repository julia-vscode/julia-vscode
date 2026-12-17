import * as vscode from 'vscode'
import { DisplayPanel } from './display'
import { GuestFileSystem } from './guestfs'
import { WorkspaceMirror, guestRoot } from './mirror'
import { JuliaWasm, juliaString, type RunOptions } from './session'
import { ReplTerminal } from './terminal'

const SUPPORTED_LANGUAGE_IDS = ['julia', 'juliamarkdown', 'markdown']

let julia: JuliaWasm

function guestPathOf(uri: vscode.Uri): string | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    if (!folder) {
        return undefined
    }
    const base = folder.uri.path.replace(/\/+$/, '')
    return guestRoot(folder) + uri.path.slice(base.length).replace(/\/+$/, '')
}

function paragraphAt(document: vscode.TextDocument, line: number): vscode.Range {
    let start = line
    let end = line
    while (start > 0 && !document.lineAt(start - 1).isEmptyOrWhitespace) {
        start--
    }
    while (end < document.lineCount - 1 && !document.lineAt(end + 1).isEmptyOrWhitespace) {
        end++
    }
    return new vscode.Range(start, 0, end, document.lineAt(end).text.length)
}

function cellAt(document: vscode.TextDocument, line: number): vscode.Range {
    const patterns = vscode.workspace
        .getConfiguration('julia')
        .get<string[]>('cellDelimiters', ['^##(?!#)'])
        .map((p) => new RegExp(p))
    const isDelimiter = (n: number) => patterns.some((re) => re.test(document.lineAt(n).text))
    let start = line
    while (start > 0 && !isDelimiter(start)) {
        start--
    }
    if (isDelimiter(start) && start < document.lineCount - 1) {
        start++
    }
    let end = line
    while (end < document.lineCount - 1 && !isDelimiter(end + 1)) {
        end++
    }
    return new vscode.Range(start, 0, end, document.lineAt(end).text.length)
}

async function runRange(editor: vscode.TextEditor, range: vscode.Range, move: boolean) {
    const code = editor.document.getText(range)
    if (move) {
        const next = Math.min(range.end.line + 1, editor.document.lineCount - 1)
        const position = new vscode.Position(next, 0)
        editor.selection = new vscode.Selection(position, position)
        editor.revealRange(new vscode.Range(position, position))
    }
    if (code.trim().length === 0) {
        return
    }
    const uri = editor.document.uri
    await execute(code, {
        filename: guestPathOf(uri) ?? uri.path,
        line: range.start.line,
        column: range.start.character,
    })
}

let terminal: ReplTerminal
let mirror: WorkspaceMirror

async function startREPL(preserveFocus = true) {
    terminal.show(preserveFocus)
    await julia.start()
}

async function execute(code: string, options: RunOptions = {}) {
    terminal.show(true)
    try {
        return await julia.execute(code, options)
    } catch (error) {
        vscode.window.showErrorMessage(`Julia (WebAssembly): ${error instanceof Error ? error.message : String(error)}`)
        throw error
    }
}

function executeSelection(move: boolean) {
    const editor = vscode.window.activeTextEditor
    if (!editor) {
        return
    }
    const range = editor.selection.isEmpty
        ? paragraphAt(editor.document, editor.selection.active.line)
        : editor.selection
    return runRange(editor, range, move)
}

function executeLineOrSelection() {
    const editor = vscode.window.activeTextEditor
    if (!editor) {
        return
    }
    const line = editor.document.lineAt(editor.selection.active.line)
    return runRange(editor, editor.selection.isEmpty ? line.range : editor.selection, editor.selection.isEmpty)
}

function executeCell(move: boolean) {
    const editor = vscode.window.activeTextEditor
    if (!editor) {
        return
    }
    return runRange(editor, cellAt(editor.document, editor.selection.active.line), move)
}

function executeCellsFrom(below: boolean) {
    const editor = vscode.window.activeTextEditor
    if (!editor) {
        return
    }
    const cell = cellAt(editor.document, editor.selection.active.line)
    const last = editor.document.lineCount - 1
    const range = below
        ? new vscode.Range(cell.start.line, 0, last, editor.document.lineAt(last).text.length)
        : new vscode.Range(0, 0, cell.start.line, 0)
    return runRange(editor, range, false)
}

async function executeFile(uri?: vscode.Uri) {
    const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri
    if (!target) {
        return
    }
    const document = await vscode.workspace.openTextDocument(target)
    if (document.isDirty) {
        await document.save()
    }
    const guest = guestPathOf(target)
    if (guest && !document.isUntitled) {
        return execute(`include(${juliaString(guest)})`, { filename: guest })
    }
    return execute(document.getText(), { filename: target.path })
}

function unavailable(command: string, title: string) {
    return () => {
        vscode.window.showInformationMessage(
            `"${title}" is not available in the browser build of the Julia extension, which runs Julia as WebAssembly without a language server, debugger, profiler or plot pane.`
        )
        console.log(`[julia wasm] unavailable command: ${command}`)
    }
}

export function activate(context: vscode.ExtensionContext) {
    mirror = new WorkspaceMirror(() => julia)
    julia = new JuliaWasm(
        context,
        () => mirror.snapshot(),
        () => mirror.sync()
    )
    terminal = new ReplTerminal(julia)
    const display = new DisplayPanel(context)
    context.subscriptions.push(
        mirror,
        julia,
        terminal,
        display,
        julia.onDisplay((frame) => void display.show(frame)),
        vscode.workspace.registerFileSystemProvider('juliaguest', new GuestFileSystem(julia), {
            isReadonly: true,
            isCaseSensitive: true,
        })
    )
    void vscode.commands.executeCommand('setContext', 'julia.supportedLanguageIds', SUPPORTED_LANGUAGE_IDS)

    const implemented: Record<string, (...args: unknown[]) => unknown> = {
        'language-julia.startREPL': () => startREPL(false),
        'language-julia.stopREPL': () => julia.stop(),
        'language-julia.restartREPL': async () => {
            await julia.stop()
            await startREPL(false)
        },
        'language-julia.interrupt': () => julia.interrupt(),
        'language-julia.executeCodeBlockOrSelection': () => executeSelection(false),
        'language-julia.executeCodeBlockOrSelectionAndMove': () => executeSelection(true),
        'language-julia.executeJuliaCodeInREPL': () => executeLineOrSelection(),
        'language-julia.executeCell': () => executeCell(false),
        'language-julia.executeCellAndMove': () => executeCell(true),
        'language-julia.executeCurrentAndBelowCells': () => executeCellsFrom(true),
        'language-julia.executeAboveCells': () => executeCellsFrom(false),
        'language-julia.executeFile': (uri) => executeFile(uri as vscode.Uri),
        'language-julia.executeActiveFile': () => executeFile(),
        'language-julia.runEditorContents': (uri) => executeFile(uri as vscode.Uri),
        'language-julia.newJuliaFile': async () => {
            const document = await vscode.workspace.openTextDocument({ language: 'julia' })
            await vscode.window.showTextDocument(document)
        },
    }
    for (const [command, handler] of Object.entries(implemented)) {
        context.subscriptions.push(vscode.commands.registerCommand(command, handler))
    }
    for (const { command, title } of context.extension.packageJSON.contributes.commands as {
        command: string
        title: string
    }[]) {
        if (command in implemented) {
            continue
        }
        context.subscriptions.push(vscode.commands.registerCommand(command, unavailable(command, title)))
    }

    return {
        version: 6,
        async getEnvironment() {
            return undefined
        },
        async getJuliaupExecutable() {
            return undefined
        },
        async getJuliaExecutable() {
            return { command: 'julia-wasm', file: 'julia-wasm', args: [], version: julia.version || '1.14.0' }
        },
        async getJuliaPath() {
            return 'julia-wasm'
        },
        getPkgServer() {
            return vscode.workspace.getConfiguration('julia').get('packageServer')
        },
        async installJuliaOrJuliaup() {
            unavailable('installJuliaOrJuliaup', 'Install Julia')()
        },
        executeInREPL: (code: string, options?: RunOptions) => execute(code, options),
        getGuestPath: (uri: vscode.Uri | string) => guestPathOf(typeof uri === 'string' ? vscode.Uri.parse(uri) : uri),
    }
}

export function deactivate() {
    return julia?.stop()
}
