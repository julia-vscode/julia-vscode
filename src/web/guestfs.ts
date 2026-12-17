import * as vscode from 'vscode'
import type { JuliaWasm } from './session'

const TYPES: Record<string, vscode.FileType> = {
    file: vscode.FileType.File,
    directory: vscode.FileType.Directory,
    symlink: vscode.FileType.SymbolicLink,
}

/** `juliaguest:/abs/path`: the running WebAssembly Julia's file system, read-only; reading starts Julia. */
export class GuestFileSystem implements vscode.FileSystemProvider {
    private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>()
    readonly onDidChangeFile = this.changes.event

    constructor(private readonly julia: JuliaWasm) {}

    private async files() {
        await this.julia.start()
        const files = this.julia.files
        if (!files) {
            throw vscode.FileSystemError.Unavailable('Julia is not running')
        }
        return files
    }

    watch(): vscode.Disposable {
        return new vscode.Disposable(() => undefined)
    }

    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const stat = await (await this.files()).stat(uri.path)
        if (!stat) {
            throw vscode.FileSystemError.FileNotFound(uri)
        }
        return {
            type: TYPES[stat.type] ?? vscode.FileType.Unknown,
            ctime: stat.mtimeMs,
            mtime: stat.mtimeMs,
            size: stat.size,
            permissions: vscode.FilePermission.Readonly,
        }
    }

    async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        const entries = await (await this.files()).readdir(uri.path)
        if (!entries) {
            throw vscode.FileSystemError.FileNotFound(uri)
        }
        return entries.map(([name, type]) => [name, TYPES[type] ?? vscode.FileType.Unknown])
    }

    async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        const bytes = await (await this.files()).readFile(uri.path)
        if (!bytes) {
            throw vscode.FileSystemError.FileNotFound(uri)
        }
        return bytes
    }

    createDirectory(uri: vscode.Uri): never {
        throw vscode.FileSystemError.NoPermissions(uri)
    }

    writeFile(uri: vscode.Uri): never {
        throw vscode.FileSystemError.NoPermissions(uri)
    }

    delete(uri: vscode.Uri): never {
        throw vscode.FileSystemError.NoPermissions(uri)
    }

    rename(uri: vscode.Uri): never {
        throw vscode.FileSystemError.NoPermissions(uri)
    }
}
