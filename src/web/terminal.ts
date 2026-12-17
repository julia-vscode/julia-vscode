import * as vscode from 'vscode'
import type { JuliaWasm } from './session'

const MAX_BUFFER = 1 << 20

export class ReplTerminal implements vscode.Disposable {
    private terminal: vscode.Terminal | null = null
    private opened = false
    private buffer = ''
    private readonly writeEmitter = new vscode.EventEmitter<string>()
    private readonly subscriptions: vscode.Disposable[] = []

    constructor(private readonly julia: JuliaWasm) {
        this.subscriptions.push(
            julia.onOutput((text) => this.write(text)),
            vscode.window.onDidCloseTerminal((closed) => {
                if (closed !== this.terminal) {
                    return
                }
                this.terminal = null
                this.opened = false
                void this.julia.stop()
            })
        )
    }

    private write(output: string) {
        const text = output.replace(/(?<!\r)\n/g, '\r\n')
        if (this.opened) {
            this.writeEmitter.fire(text)
        } else {
            this.buffer = (this.buffer + text).slice(-MAX_BUFFER)
        }
    }

    show(preserveFocus = true) {
        if (!this.terminal) {
            const pty: vscode.Pseudoterminal = {
                onDidWrite: this.writeEmitter.event,
                open: (dimensions) => {
                    this.opened = true
                    if (dimensions) {
                        this.julia.resize(dimensions.columns, dimensions.rows)
                    }
                    if (this.buffer) {
                        this.writeEmitter.fire(this.buffer)
                        this.buffer = ''
                    }
                },
                close: () => {
                    this.opened = false
                },
                handleInput: (data) => {
                    if (this.julia.running) {
                        void this.julia.input(data)
                    }
                },
                setDimensions: (dimensions) => this.julia.resize(dimensions.columns, dimensions.rows),
            }
            this.terminal = vscode.window.createTerminal({
                name: 'Julia REPL (wasm)',
                pty,
                iconPath: new vscode.ThemeIcon('julia'),
                isTransient: true,
            })
        }
        this.terminal.show(preserveFocus)
    }

    dispose() {
        this.terminal?.dispose()
        this.writeEmitter.dispose()
        for (const s of this.subscriptions) {
            s.dispose()
        }
    }
}
