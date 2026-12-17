import * as vscode from 'vscode'
import { createJulia, type Display, type Options, type Session } from '@julialang/juliaw'
import helperSource from './VSCodeWasm.jl'

const HELPER_PATH = '/home/julia/.vscode-wasm/VSCodeWasm.jl'
const PUBLIC_MIRROR = 'https://wasm-dist.julialang.workers.dev/'
const PUBLIC_RELEASE = {
    name: 'julia-repl',
    version: '2026.12.16-rc1',
    size: 40478,
    sha256: '6874fbd3b04882cc0a4d66e1fdc2d5f8aba5d61e783881fbfa4fdb34e592a5cc',
}
const REQUESTS = '/tmp/vscode-wasm'
const MARK = '\x1b]5158;'
// eslint-disable-next-line no-control-regex
const RUNNING = /\x1b\]133;C(?:\x07|\x1b\\)/
const MAX_HIDDEN = 1 << 16
const MAX_MARKER = 1 << 26

export interface Frame {
    path: string
    line: number
    msg?: string
}

export interface ReturnResult {
    inline: string
    all: string
    stackframe: null | Frame[]
}

export interface RunOptions {
    filename?: string
    line?: number
    column?: number
    mod?: string
    showCodeInREPL?: boolean
    showResultInREPL?: boolean
    showErrorInREPL?: boolean
    softscope?: boolean
}

export interface StartInputs {
    files: Record<string, Uint8Array>
    cwd?: string
}

/** A directory serving `distribution.json` and its files, or else the public release, whose mirror stores files by SHA-256. */
function distribution(): Pick<Options, 'distribution' | 'mirror'> {
    const base = vscode.workspace.getConfiguration('julia').get<string>('wasm.distributionURL', '')
    if (base) {
        const mirror = new URL(base.endsWith('/') ? base : base + '/').href
        return { distribution: new URL('distribution.json', mirror).href, mirror }
    }
    const { name, version, size, sha256 } = PUBLIC_RELEASE
    return {
        distribution: {
            url: `${PUBLIC_MIRROR}v1/releases/${name}/${version}/${sha256}/distribution.json`,
            size,
            sha256,
        },
        mirror: (file) => `${PUBLIC_MIRROR}v1/sha256/${file.sha256}.${file.path.split('.').at(-1)}`,
    }
}

/** A Julia string literal: JSON escapes are valid in Julia, and `$` must not interpolate. */
export function juliaString(text: string): string {
    return JSON.stringify(text).replace(/\$/g, '\\$')
}

function decodeBase64(text: string): string {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
    return new TextDecoder().decode(bytes)
}

function parseFrames(text: string): Frame[] {
    return text
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => {
            const [path, lineNumber, msg] = line.split('\t')
            return { path, line: Number(lineNumber), msg }
        })
}

/** Splits terminal output into text and the helper's result markers, which may span chunks. */
class MarkerFilter {
    private pending = ''

    push(chunk: string, onMarker: (body: string) => void): string {
        let text = this.pending + chunk
        this.pending = ''
        let out = ''
        for (;;) {
            const start = text.indexOf(MARK)
            if (start < 0) {
                break
            }
            const end = text.indexOf('\x07', start)
            if (end < 0 && text.length - start > MAX_MARKER) {
                out += text.slice(0, start + MARK.length)
                text = text.slice(start + MARK.length)
                continue
            }
            if (end < 0) {
                out += text.slice(0, start)
                this.pending = text.slice(start)
                return out
            }
            out += text.slice(0, start)
            onMarker(text.slice(start + MARK.length, end))
            text = text.slice(end + 1)
        }
        for (let n = Math.min(MARK.length - 1, text.length); n > 0; n--) {
            if (MARK.startsWith(text.slice(text.length - n))) {
                this.pending = text.slice(text.length - n)
                return out + text.slice(0, text.length - n)
            }
        }
        return out + text
    }
}

export class JuliaWasm implements vscode.Disposable {
    private session: Session | null = null
    private starting: Promise<void> | null = null
    private workerURL: string | null = null
    private nextId = 0
    private generation = 0
    private queue: Promise<unknown> = Promise.resolve()
    private waiting = new Map<number, { resolve: (r: ReturnResult) => void; reject: (e: Error) => void }>()
    private size = { cols: 80, rows: 24 }
    private hidingEcho = false
    private hidden = ''

    private readonly outputEmitter = new vscode.EventEmitter<string>()
    private readonly displayEmitter = new vscode.EventEmitter<Display>()
    private readonly stateEmitter = new vscode.EventEmitter<'started' | 'ended'>()
    readonly onOutput = this.outputEmitter.event
    readonly onDisplay = this.displayEmitter.event
    readonly onState = this.stateEmitter.event

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly prepare: () => Promise<StartInputs>,
        private readonly beforeRun: () => Promise<void>
    ) {}

    get running(): boolean {
        return this.session !== null
    }

    get files() {
        return this.session?.fs ?? null
    }

    get version(): string {
        return this.session?.distribution?.julia.version ?? ''
    }

    start(): Promise<void> {
        this.starting ??= this.boot().catch((error) => {
            this.starting = null
            throw error
        })
        return this.starting
    }

    private async loadWorker(): Promise<string> {
        if (!this.workerURL) {
            const file = vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'web', 'juliaw-worker.js')
            const bytes = await vscode.workspace.fs.readFile(file)
            this.workerURL = URL.createObjectURL(
                new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'text/javascript' })
            )
        }
        return this.workerURL
    }

    private async boot(): Promise<void> {
        const generation = this.generation
        const workerURL = await this.loadWorker()
        const inputs = await this.prepare()
        if (generation !== this.generation) {
            throw new Error('Julia was stopped while starting')
        }
        const session = createJulia({
            ...distribution(),
            args: ['-L', HELPER_PATH],
            env: inputs.cwd ? { VSCODE_WASM_CWD: inputs.cwd } : {},
            files: { ...inputs.files, [HELPER_PATH]: helperSource },
            terminal: this.size,
            richDisplay: true,
            worker: () => new Worker(workerURL, { name: 'julia' }),
        })
        const decoder = new TextDecoder()
        const filter = new MarkerFilter()
        session.on('output', ({ bytes }) => {
            const text = this.unechoed(
                filter.push(decoder.decode(bytes, { stream: true }), (body) => this.settle(body))
            )
            if (text) {
                this.outputEmitter.fire(text)
            }
        })
        session.on('display', (frame) => this.displayEmitter.fire(frame))
        session.on('end', (end) => {
            if (this.session !== session) {
                return
            }
            this.session = null
            this.starting = null
            const why = end.kind === 'crash' ? `Julia crashed: ${end.error.message}` : 'Julia exited'
            this.outputEmitter.fire(`\r\n\x1b[33m[${why}]\x1b[0m\r\n`)
            for (const { reject } of this.waiting.values()) {
                reject(new Error(why))
            }
            this.waiting.clear()
            this.stateEmitter.fire('ended')
        })
        const firstPrompt = new Promise<void>((resolve) => {
            const stop = session.on('prompt', () => {
                stop()
                resolve()
            })
        })
        this.session = session
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Starting Julia (WebAssembly)' },
            async (progress) => {
                let reported = 0
                const stop = session.on('progress', ({ phase, loaded, total }) => {
                    const percent = total ? Math.floor((100 * loaded) / total) : 0
                    const message =
                        phase === 'fetch'
                            ? `downloading ${Math.round(loaded / 2 ** 20)} of ${Math.round(total / 2 ** 20)} MiB`
                            : phase
                    progress.report({ message, increment: Math.max(0, percent - reported) })
                    reported = Math.max(reported, percent)
                })
                try {
                    await session.boot()
                    progress.report({ message: 'starting the REPL' })
                    await Promise.race([
                        firstPrompt,
                        session.done.then((end) => Promise.reject(new Error(`Julia ended during start: ${end.kind}`))),
                    ])
                } catch (error) {
                    if (this.session === session) {
                        this.session = null
                    }
                    throw error
                } finally {
                    stop()
                }
            }
        )
        this.stateEmitter.fire('started')
    }

    resize(cols: number, rows: number) {
        this.size = { cols, rows }
        this.session?.resize(this.size)
    }

    async input(data: string) {
        await this.session?.stdin.write(data)
    }

    interrupt() {
        this.session?.interrupt()
    }

    async stop() {
        this.generation++
        const session = this.session
        if (!session) {
            return
        }
        await session.close({ timeoutMs: 3000 })
    }

    /** Drops the REPL's echo of a submitted helper call: everything up to the OSC 133;C that starts its evaluation. */
    private unechoed(text: string): string {
        if (!this.hidingEcho) {
            return text
        }
        this.hidden += text
        const match = RUNNING.exec(this.hidden)
        if (match) {
            const rest = this.hidden.slice(match.index + match[0].length)
            this.hidingEcho = false
            this.hidden = ''
            return rest
        }
        if (this.hidden.length > MAX_HIDDEN) {
            const all = this.hidden
            this.hidingEcho = false
            this.hidden = ''
            return all
        }
        return ''
    }

    private settle(body: string) {
        const [id, status, inline, all, frames] = body.split(';')
        const waiter = this.waiting.get(Number(id))
        if (!waiter) {
            return
        }
        this.waiting.delete(Number(id))
        try {
            waiter.resolve({
                inline: decodeBase64(inline ?? ''),
                all: decodeBase64(all ?? ''),
                stackframe: status === 'ok' ? null : parseFrames(decodeBase64(frames ?? '')),
            })
        } catch (error) {
            waiter.reject(new Error(`Unreadable result from Julia: ${error}`))
        }
    }

    /** Evaluates `code` in the REPL; resolves when it finishes, with `stackframe` set when it threw. */
    execute(code: string, options: RunOptions = {}): Promise<ReturnResult> {
        const generation = this.generation
        const run = this.queue.then(() => {
            if (generation !== this.generation) {
                throw new Error('Julia was stopped before this code ran')
            }
            return this.run(code, options)
        })
        this.queue = run.catch(() => undefined)
        return run
    }

    private async run(code: string, options: RunOptions): Promise<ReturnResult> {
        await this.start()
        await this.beforeRun()
        const session = this.session
        if (!session) {
            throw new Error('Julia is not running')
        }
        const id = ++this.nextId
        const {
            filename = 'code',
            line = 0,
            mod = 'Main',
            showCodeInREPL = true,
            showResultInREPL = true,
            showErrorInREPL = false,
            softscope = true,
        } = options
        const result = new Promise<ReturnResult>((resolve, reject) => this.waiting.set(id, { resolve, reject }))
        const call = `VSCodeWasm.run(${id}, ${juliaString(mod)}, ${juliaString(filename)}, ${line}, ${showCodeInREPL}, ${showResultInREPL}, ${showErrorInREPL}, ${softscope})`
        try {
            await session.fs.writeFile(`${REQUESTS}/${id}.jl`, code)
            this.hidingEcho = true
            this.hidden = ''
            await session.stdin.write(`\x1b[200~${call}\x1b[201~\r`)
        } catch (error) {
            this.waiting.delete(id)
            this.hidingEcho = false
            throw error
        }
        void vscode.commands.executeCommand('setContext', 'julia.isEvaluating', true)
        return result.finally(() => void vscode.commands.executeCommand('setContext', 'julia.isEvaluating', false))
    }

    dispose() {
        this.generation++
        void this.session?.terminate()
        if (this.workerURL) {
            URL.revokeObjectURL(this.workerURL)
        }
        this.outputEmitter.dispose()
        this.displayEmitter.dispose()
        this.stateEmitter.dispose()
    }
}
