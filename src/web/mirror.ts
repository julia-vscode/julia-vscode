import * as vscode from 'vscode'
import type { JuliaWasm, StartInputs } from './session'

const SKIP = new Set(['.git', 'node_modules', '.vscode-test'])
const MAX_FILE = 16 * 2 ** 20

interface Entry {
    mtime: number
    size: number
}

export function guestRoot(folder: vscode.WorkspaceFolder): string {
    const configured = vscode.workspace.getConfiguration('julia').get<string>('wasm.guestWorkspaceRoot')
    if (configured && folder.index === 0) {
        return configured.replace(/\/+$/, '')
    }
    return `/home/julia/${folder.name}`
}

function relative(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string | null {
    const base = folder.uri.path.replace(/\/+$/, '') + '/'
    if (uri.scheme !== folder.uri.scheme || uri.authority !== folder.uri.authority) {
        return null
    }
    if (!uri.path.startsWith(base)) {
        return null
    }
    const rel = uri.path.slice(base.length)
    return rel.split('/').some((part) => SKIP.has(part)) ? null : rel
}

/** Keeps a copy of each workspace folder under its guest root while Julia runs. */
export class WorkspaceMirror implements vscode.Disposable {
    private known = new Map<string, Entry>()
    private chain: Promise<void> = Promise.resolve()
    private readonly subscriptions: vscode.Disposable[] = []

    constructor(private readonly julia: () => JuliaWasm) {
        const watcher = vscode.workspace.createFileSystemWatcher('**/*')
        this.subscriptions.push(
            watcher,
            watcher.onDidCreate((uri) => this.enqueue(() => this.copy(uri))),
            watcher.onDidChange((uri) => this.enqueue(() => this.copy(uri))),
            watcher.onDidDelete((uri) => this.enqueue(() => this.remove(uri))),
            vscode.workspace.onDidSaveTextDocument((doc) => this.enqueue(() => this.copy(doc.uri)))
        )
    }

    /** Runs `task` after earlier ones; a failure is logged, and also returned to the caller when `report` is set. */
    private enqueue(task: () => Promise<void>, report = false): Promise<void> {
        const next = this.chain.then(task)
        this.chain = next.catch((error) => console.warn('[julia wasm] workspace mirror:', error))
        return report ? next : this.chain
    }

    private locate(uri: vscode.Uri): { guest: string; key: string } | null {
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            const rel = relative(folder, uri)
            if (rel) {
                return { guest: `${guestRoot(folder)}/${rel}`, key: uri.toString() }
            }
        }
        return null
    }

    private async copy(uri: vscode.Uri) {
        const files = this.julia().files
        const target = this.locate(uri)
        if (!files || !target) {
            return
        }
        const stat = await vscode.workspace.fs.stat(uri)
        if (stat.type & vscode.FileType.Directory) {
            return files.mkdir(target.guest)
        }
        if (stat.size > MAX_FILE) {
            return
        }
        await files.writeFile(target.guest, await vscode.workspace.fs.readFile(uri))
        this.known.set(target.key, { mtime: stat.mtime, size: stat.size })
    }

    private async remove(uri: vscode.Uri) {
        const files = this.julia().files
        const target = this.locate(uri)
        if (!files || !target) {
            return
        }
        await files.remove(target.guest)
        for (const key of [...this.known.keys()]) {
            if (key === target.key || key.startsWith(target.key + '/')) {
                this.known.delete(key)
            }
        }
    }

    private async scan(): Promise<Map<string, { uri: vscode.Uri; guest: string; entry: Entry }>> {
        const found = new Map<string, { uri: vscode.Uri; guest: string; entry: Entry }>()
        const walk = async (dir: vscode.Uri, guest: string) => {
            for (const [name, type] of await vscode.workspace.fs.readDirectory(dir)) {
                if (SKIP.has(name)) {
                    continue
                }
                const uri = vscode.Uri.joinPath(dir, name)
                if (type & vscode.FileType.Directory) {
                    await walk(uri, `${guest}/${name}`)
                } else if (type & vscode.FileType.File) {
                    const stat = await vscode.workspace.fs.stat(uri)
                    if (stat.size <= MAX_FILE) {
                        found.set(uri.toString(), {
                            uri,
                            guest: `${guest}/${name}`,
                            entry: { mtime: stat.mtime, size: stat.size },
                        })
                    }
                }
            }
        }
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            await walk(folder.uri, guestRoot(folder))
        }
        return found
    }

    /** The workspace as boot-time guest files, and the REPL's working directory. */
    async snapshot(): Promise<StartInputs> {
        const files: Record<string, Uint8Array> = {}
        this.known.clear()
        for (const [key, { uri, guest, entry }] of await this.scan()) {
            files[guest] = await vscode.workspace.fs.readFile(uri)
            this.known.set(key, entry)
        }
        const first = vscode.workspace.workspaceFolders?.[0]
        const extra = vscode.workspace.getConfiguration('julia').get<Record<string, string>>('wasm.guestFiles', {})
        for (const [guest, source] of Object.entries(extra)) {
            if (!first || !guest.startsWith('/') || source.split(/[\\/]/).includes('..')) {
                continue
            }
            try {
                files[guest] = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(first.uri, source))
            } catch (error) {
                console.warn(`[julia wasm] julia.wasm.guestFiles: cannot read ${source}:`, error)
            }
        }
        return { files, cwd: first ? guestRoot(first) : undefined }
    }

    /** Copies what changed since the last copy, so code run next sees the files as they are now. */
    sync(): Promise<void> {
        return this.enqueue(async () => {
            const files = this.julia().files
            if (!files) {
                return
            }
            const found = await this.scan()
            for (const key of [...this.known.keys()]) {
                if (found.has(key)) {
                    continue
                }
                const target = this.locate(vscode.Uri.parse(key))
                if (target) {
                    await files.remove(target.guest)
                }
                this.known.delete(key)
            }
            for (const [key, { uri, guest, entry }] of found) {
                const old = this.known.get(key)
                if (old && old.mtime === entry.mtime && old.size === entry.size) {
                    continue
                }
                await files.writeFile(guest, await vscode.workspace.fs.readFile(uri))
                this.known.set(key, entry)
            }
        }, true)
    }

    dispose() {
        for (const s of this.subscriptions) {
            s.dispose()
        }
    }
}
