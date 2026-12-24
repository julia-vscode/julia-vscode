import { exists } from 'async-file'
import { Subject } from 'await-notify'
import { ChildProcess, spawn } from 'child_process'
import * as net from 'net'
import * as path from 'path'
import { v4 as uuidv4 } from 'uuid'
import * as vscode from 'vscode'
import {
    CancellationToken,
    createMessageConnection,
    MessageConnection,
    NotificationType,
    RequestType,
    StreamMessageReader,
    StreamMessageWriter,
} from 'vscode-jsonrpc/node'
import { getAbsEnvPath } from '../jlpkgenv'
import { JuliaExecutable } from '../executables'
import { getCrashReportingPipename, handleNewCrashReportFromException } from '../telemetry'
import { generatePipeName, getCustomEnvironmentVariables, inferJuliaNumThreads } from '../utils'
import { hasREPLProgress, onDidChangeREPLProgress } from '../interactive/repl'
import { ProgressReporter, ProgressUpdate } from '../progress'
import { JuliaNotebookFeature } from './notebookFeature'
import { DebugConfigTreeProvider } from '../debugger/debugConfig'

const notifyTypeDisplay = new NotificationType<{
    items: { mimetype: string; data: string }[]
}>('notebook/display')
const notifyTypeStreamoutput = new NotificationType<{
    name: string
    data: string
}>('streamoutput')
interface NotebookProgressUpdate extends ProgressUpdate {
    executionOrder: number
    id: string
}
const notifyTypeProgress = new NotificationType<NotebookProgressUpdate>('notebook/updateProgress')
const requestTypeClaimInterrupt = new RequestType<{ executionOrder: number }, boolean, void>('notebook/claimInterrupt')
const requestTypeRunCell = new RequestType<
    {
        filename: string
        line: number
        column: number
        code: string
        executionOrder: number
        useProgressFrontend: boolean
    },
    { success: boolean; error: { message: string; name: string; stack: string } },
    void
>('notebook/runcell')

// function getDisplayPathName(pathValue: string): string {
//     return pathValue.startsWith(homedir()) ? `~${path.relative(homedir(), pathValue)}` : pathValue
// }

/**
 * The operating system refused to start the kernel process at all: the
 * configured Julia is missing, is not executable, or was blocked from
 * launching — the last of which Windows reports as the bare `spawn UNKNOWN`,
 * typically an antivirus or a broken shim.
 *
 * That describes the user's installation rather than a defect here, and there
 * is nothing in it to act on beyond the message, so it is shown and logged
 * instead of being reported as a crash. This is the same opt-out
 * `JuliaNotFoundError` gets in `executables.ts`.
 */
export class KernelStartError extends Error {
    constructor(command: string, cause: unknown) {
        super(
            `Could not start the Julia notebook kernel with '${command}': ${
                cause instanceof Error ? cause.message : String(cause)
            }`
        )
        this.name = 'KernelStartError'
    }
}

export class JuliaKernel {
    private _localDisposables: vscode.Disposable[] = []

    private _scheduledExecutionRequests: vscode.NotebookCellExecution[] = []
    private currentCell?: {
        execution: vscode.NotebookCellExecution
        cancellation: vscode.CancellationTokenSource
        interruptTimer?: NodeJS.Timeout
    }
    private _processExecutionRequests = new Subject()

    private _kernelProcess: ChildProcess
    private _startFailure: KernelStartError | null = null
    public _msgConnection: MessageConnection
    private _current_request_id: number = 0

    private _onCellRunFinished = new vscode.EventEmitter<void>()
    public onCellRunFinished = this._onCellRunFinished.event

    private _onConnected = new vscode.EventEmitter<void>()
    public onConnected = this._onConnected.event

    private _onStopped = new vscode.EventEmitter<void>()
    public onStopped = this._onStopped.event

    private readonly progress: ProgressReporter
    private _tokenSource = new vscode.CancellationTokenSource()

    private debuggerPipename: string | null
    public activeDebugSession: vscode.DebugSession | null
    public stopDebugSessionAfterExecution: boolean

    constructor(
        private extensionPath: string,
        public controller: vscode.NotebookController,
        public notebook: vscode.NotebookDocument,
        public juliaExecutable: JuliaExecutable,
        private outputChannel: vscode.OutputChannel,
        private notebookFeature: JuliaNotebookFeature,
        private compiledProvider: DebugConfigTreeProvider
    ) {
        // VS Code has one native window progress slot. Reserve it for the REPL
        // while both the REPL and the focused notebook are running.
        this.progress = new ProgressReporter('Notebook', () => this.interrupt())
        const updateDisplay = () => {
            const active = vscode.window.activeNotebookEditor?.notebook.uri.toString() === this.notebook.uri.toString()
            this.progress.setDisplay(!active ? 'hidden' : hasREPLProgress() ? 'status' : 'window')
        }
        updateDisplay()
        this._localDisposables.push(
            vscode.window.onDidChangeActiveNotebookEditor(updateDisplay),
            onDidChangeREPLProgress(updateDisplay)
        )
        this.run(this._tokenSource.token)
    }

    public dispose() {
        this.stop()
        this._localDisposables.forEach((d) => d.dispose())
    }

    public mapCellToPath(uri: string) {
        const cellUri = vscode.Uri.parse(uri, true)

        // find cell in document by matching its URI
        const cell = this.notebook.getCells().find((c) => c.document.uri.toString() === uri)

        const cellPath = path.join(
            path.dirname(cellUri.fsPath),
            `jl_notebook_cell_df34fa98e69747e1a8f8a730347b8e2f_${cellUri.fragment}.jl`
        )

        this.notebookFeature.pathToCell.set(cellPath, cell)

        return cellPath
    }

    public async queueCell(cell: vscode.NotebookCell): Promise<void> {
        // First clear output
        const clearOutputExecution = this.controller.createNotebookCellExecution(cell)
        clearOutputExecution.start()
        await clearOutputExecution.clearOutput()
        clearOutputExecution.end(undefined)

        // Now create execution object that actually will run the code
        const execution = this.controller.createNotebookCellExecution(cell)
        execution.token.onCancellationRequested(() => {
            if (execution === this.currentCell?.execution) {
                this.interrupt()
            } else {
                execution.end(undefined)
            }
        })
        this._scheduledExecutionRequests.push(execution)

        this._processExecutionRequests.notify()
    }

    private async messageLoop(token: CancellationToken) {
        while (true) {
            if (token.isCancellationRequested) {
                return
            }

            while (this._scheduledExecutionRequests.length > 0) {
                const execution = this._scheduledExecutionRequests.shift()
                if (!execution.token.isCancellationRequested) {
                    await this.runCell(execution)
                }

                this._onCellRunFinished.fire()

                if (token.isCancellationRequested) {
                    return
                }
            }

            await this._processExecutionRequests.wait()
        }
    }

    private async runCell(execution: vscode.NotebookCellExecution) {
        const executionOrder = ++this._current_request_id
        execution.executionOrder = executionOrder
        const filename = this.mapCellToPath(execution.cell.document.uri.toString())
        execution.start(Date.now())

        const cancellation = new vscode.CancellationTokenSource()
        this.currentCell = { execution, cancellation }
        try {
            const result = await this._msgConnection.sendRequest(
                requestTypeRunCell,
                {
                    filename,
                    line: 0,
                    column: 0,
                    code: execution.cell.document.getText(),
                    executionOrder,
                    useProgressFrontend: vscode.workspace.getConfiguration('julia').get<boolean>('useProgressFrontend'),
                },
                cancellation.token
            )

            if (this.stopDebugSessionAfterExecution && this.activeDebugSession) {
                vscode.debug.stopDebugging(this.activeDebugSession)
            }

            if (!result.success) {
                execution.appendOutput(
                    new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error(result.error)])
                )
            }
            execution.end(execution.token.isCancellationRequested ? undefined : result.success, Date.now())
        } finally {
            this.clearCurrentCell()
        }
    }

    private clearCurrentCell() {
        clearTimeout(this.currentCell?.interruptTimer)
        this.currentCell?.cancellation.dispose()
        this.currentCell = undefined
        this.progress.clear()
    }

    public async toggleDebugging() {
        if (this.activeDebugSession) {
            vscode.debug.stopDebugging(this.activeDebugSession)
        } else {
            this.stopDebugSessionAfterExecution = false
            await vscode.debug.startDebugging(undefined, {
                type: 'julia',
                request: 'attach',
                name: 'Julia Notebook',
                pipename: this.debuggerPipename,
                stopOnEntry: false,
                compiledModulesOrFunctions: this.compiledProvider.getCompiledItems(),
                compiledMode: this.compiledProvider.compiledMode,
            })
        }
    }

    private async containsJuliaEnv(folder: string) {
        return (
            ((await exists(path.join(folder, 'Project.toml'))) && (await exists(path.join(folder, 'Manifest.toml')))) ||
            ((await exists(path.join(folder, 'JuliaProject.toml'))) &&
                (await exists(path.join(folder, 'JuliaManifest.toml'))))
        )
    }

    private async getAbsEnvPathForNotebook() {
        if (this.notebook.isUntitled) {
            // We don't know the location of the notebook, so just use the default env
            return await getAbsEnvPath()
        } else {
            // First, figure out whether the notebook is in the workspace
            if (
                this.notebook.uri.scheme === 'file' &&
                vscode.workspace.getWorkspaceFolder(this.notebook.uri) !== undefined
            ) {
                let currentFolder = path.dirname(vscode.Uri.parse(this.notebook.uri.toString()).fsPath)

                // We run this loop until we are looking at a folder that is no longer part of the workspace
                while (vscode.workspace.getWorkspaceFolder(vscode.Uri.file(currentFolder)) !== undefined) {
                    if (await this.containsJuliaEnv(currentFolder)) {
                        return currentFolder
                    }

                    currentFolder = path.normalize(path.join(currentFolder, '..'))
                }

                // We did not find anything in the workspace, so return default
                return await getAbsEnvPath()
            } else {
                // Notebook is not inside the workspace, so just use the default env
                return await getAbsEnvPath()
            }
        }
    }

    private async getCwdPathForNotebook() {
        if (this.notebook.isUntitled) {
            if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
                return vscode.workspace.workspaceFolders[0].uri.fsPath
            } else {
                return await this.getAbsEnvPathForNotebook()
            }
        }

        if (this.notebook.uri.scheme === 'file') {
            return path.dirname(this.notebook.uri.fsPath)
        } else {
            return await getAbsEnvPath()
        }
    }

    private async run(token: CancellationToken) {
        try {
            const connectedPromise = new Subject()
            const serverListeningPromise = new Subject()

            const pn = generatePipeName(uuidv4(), 'vscjl-nbk')

            const server = net.createServer((socket) => {
                this._msgConnection = createMessageConnection(
                    new StreamMessageReader(socket),
                    new StreamMessageWriter(socket)
                )

                this._msgConnection.onNotification(notifyTypeDisplay, ({ items }) => {
                    const execution = this.currentCell?.execution
                    if (execution) {
                        execution.appendOutput(
                            new vscode.NotebookCellOutput(
                                items.map((item) => {
                                    if (item.mimetype === 'image/png' || item.mimetype === 'image/jpeg') {
                                        return new vscode.NotebookCellOutputItem(
                                            Buffer.from(item.data, 'base64'),
                                            item.mimetype
                                        )
                                    } else if (item.mimetype.endsWith('+json')) {
                                        return vscode.NotebookCellOutputItem.json(item.data, item.mimetype)
                                    } else {
                                        return vscode.NotebookCellOutputItem.text(item.data, item.mimetype)
                                    }
                                })
                            )
                        )
                    }
                })

                const outputsPerExecution = new WeakMap<
                    vscode.NotebookCellExecution,
                    { output: vscode.NotebookCellOutput | undefined; name: 'stdout' | 'stderr' }
                >()
                this._msgConnection.onNotification(notifyTypeStreamoutput, ({ name, data }) => {
                    const execution = this.currentCell?.execution
                    if (!execution) {
                        return
                    }
                    if (name === 'stdout' || name === 'stderr') {
                        // Ensure \r is in a seprate line.
                        data.split(/(\r)/).forEach((line) => {
                            const previousOutput = outputsPerExecution.get(execution)
                            if (previousOutput?.name === name) {
                                execution.appendOutputItems(
                                    [vscode.NotebookCellOutputItem[name](line)],
                                    previousOutput.output
                                )
                            } else {
                                const output = new vscode.NotebookCellOutput([
                                    vscode.NotebookCellOutputItem[name](line),
                                ])
                                execution.appendOutput([output])
                                outputsPerExecution.set(execution, { output, name })
                            }
                        })
                    } else {
                        throw new Error('Unknown stream type.')
                    }
                })

                this._msgConnection.onNotification(notifyTypeProgress, (update) => {
                    // A task can outlive the cell and reuse the same progress ID as a rerun.
                    const cell = this.currentCell
                    if (
                        cell &&
                        cell.execution.executionOrder === update.executionOrder &&
                        !cell.cancellation.token.isCancellationRequested
                    ) {
                        this.progress.update(update.id, update)
                    }
                })
                this._msgConnection.onRequest(requestTypeClaimInterrupt, ({ executionOrder }) => {
                    // Only one path can claim an interrupt. Once SIGINT has fired, a queued
                    // RPC cancellation must not interrupt a yielding catch or finally block.
                    const cell = this.currentCell
                    if (!cell?.interruptTimer || cell.execution.executionOrder !== executionOrder) {
                        return false
                    }
                    clearTimeout(cell.interruptTimer)
                    cell.interruptTimer = undefined
                    return true
                })
                this._msgConnection.listen()

                this._onConnected.fire(null)

                connectedPromise.notify()
            })

            server.listen(pn, () => {
                serverListeningPromise.notify()
            })

            this.outputChannel.appendLine(`Pre 'await serverListeningPromise.wait()'`)
            await serverListeningPromise.wait()
            this.outputChannel.appendLine(`Post 'await serverListeningPromise.wait()'`)

            const pkgenvpath = await this.getAbsEnvPathForNotebook()
            this.outputChannel.appendLine(`Post 'const pkgenvpath = await this.getAbsEnvPathForNotebook()'`)
            const cwdPath = await this.getCwdPathForNotebook()
            this.outputChannel.appendLine(`Post 'const cwdPath = await this.getCwdPathForNotebook()'`)

            const nthreads = inferJuliaNumThreads()

            const args = ['--color=yes', `--project=${pkgenvpath}`, '--history-file=no']

            const env = {
                ...process.env,
                ...getCustomEnvironmentVariables(),
            }

            if (nthreads === 'auto') {
                args.push('--threads=auto')
            } else if (nthreads !== undefined) {
                env['JULIA_NUM_THREADS'] = nthreads
            }

            this.outputChannel.appendLine(
                `Now starting the kernel process from the extension with '${this.juliaExecutable.command}', '${args}'.`
            )

            this.debuggerPipename = generatePipeName(uuidv4(), 'vsc-jl-repldbg')

            this.notebookFeature.debugPipenameToKernel.set(this.debuggerPipename, this)

            try {
                this._kernelProcess = spawn(
                    this.juliaExecutable.command,
                    [
                        ...this.juliaExecutable.args,
                        ...args,
                        path.join(this.extensionPath, 'scripts', 'notebook', 'notebook.jl'),
                        pn,
                        this.debuggerPipename,
                        getCrashReportingPipename(),
                    ],
                    {
                        env,
                        cwd: cwdPath,
                    }
                )
            } catch (err) {
                // Node raises some spawn failures synchronously from here, and reports
                // the rest through the `'error'` event handled below.
                throw new KernelStartError(this.juliaExecutable.command, err)
            }

            // Without this listener Node turns an asynchronous spawn failure into an
            // unhandled `'error'` event. Recording it and releasing the wait below lets
            // it be handled in one place.
            this._kernelProcess.on('error', (err) => {
                this._startFailure = new KernelStartError(this.juliaExecutable.command, err)
                connectedPromise.notify()
            })

            this.outputChannel.appendLine('Successfully started the kernel process from the extension.')

            const outputChannel = this.outputChannel

            this._kernelProcess.stdout.on('data', function (data) {
                outputChannel.append(String(data))
            })
            this._kernelProcess.stderr.on('data', function (data) {
                outputChannel.append(String(data))
            })
            const tokenSource = this._tokenSource
            const processExecutionRequests = this._processExecutionRequests

            this._kernelProcess.on('close', async (code) => {
                tokenSource.cancel()
                processExecutionRequests.notify()

                this._onCellRunFinished.fire()
                this._onStopped.fire(undefined)
                outputChannel.appendLine(`Kernel closed with ${code}.`)
                this._kernelProcess = undefined

                this.dispose()
            })

            this.outputChannel.appendLine(`Pre 'await connectedPromise.wait()'`)
            await connectedPromise.wait()
            this.outputChannel.appendLine(`Post 'await connectedPromise.wait()'`)

            if (this._startFailure) {
                throw this._startFailure
            }

            await this.messageLoop(token)

            this._onStopped.fire(undefined)

            this.dispose()
        } catch (err) {
            // `run` is started from the constructor and nobody awaits it, so rethrowing
            // here only produced an unhandled rejection. The kernel is torn down instead,
            // which is what the caller would have had to do anyway.
            if (err instanceof KernelStartError) {
                this.outputChannel.appendLine(err.message)
                vscode.window.showErrorMessage(err.message)
            } else {
                handleNewCrashReportFromException(err, 'Extension')
            }

            this._tokenSource.cancel()
            this._processExecutionRequests.notify()
            this._onCellRunFinished.fire()
            this._onStopped.fire(undefined)
            this.dispose()
        }
    }

    public async stop() {
        this.clearCurrentCell()
        if (this._kernelProcess) {
            this._kernelProcess.kill()
            this._kernelProcess = undefined
        }
    }

    public async restart() {
        this.notebookFeature.restart(this)
    }

    public async showProgress() {
        const cell = this.currentCell
        if (!cell || !this.progress.active) {
            return
        }
        const choice = await vscode.window.showQuickPick(['Cancel notebook cell'], {
            title: `Julia: ${path.basename(this.notebook.uri.fsPath)}`,
        })
        if (choice && cell === this.currentCell && !cell.cancellation.token.isCancellationRequested) {
            await this.interrupt()
        }
    }

    public async interrupt() {
        const cell = this.currentCell
        if (!cell) {
            return
        }
        this.progress.clear()
        if (cell.cancellation.token.isCancellationRequested) {
            clearTimeout(cell.interruptTimer)
            cell.interruptTimer = undefined
            this._kernelProcess?.kill('SIGINT')
            return
        }

        // A CPU-bound cell may never yield to the RPC reader. Escalate only if this
        // request is still running and Julia hasn't acknowledged the interrupt.
        cell.cancellation.cancel()
        cell.interruptTimer = setTimeout(() => {
            cell.interruptTimer = undefined
            if (this.currentCell === cell) {
                this._kernelProcess?.kill('SIGINT')
            }
        }, 1000)
    }
}
