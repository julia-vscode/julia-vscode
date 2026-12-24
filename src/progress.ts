import * as vscode from 'vscode'

export interface ProgressUpdate {
    name: string
    fraction: number | null
    done: boolean
}

type ProgressDisplay = 'window' | 'status' | 'hidden'

interface Meter {
    started: Date
    update: ProgressUpdate
    window?: {
        progress: vscode.Progress<{ message: string; increment?: number }>
        finish: () => void
    }
}

// Each kernel and the REPL own independent progress IDs and cancellation targets.
export class ProgressReporter {
    private readonly meters = new Map<string | number, Meter>()

    private readonly activity = new vscode.EventEmitter<void>()
    readonly onDidChangeActive = this.activity.event
    private fallback?: Meter
    private display: ProgressDisplay = 'window'
    private status?: NotebookProgressStatus

    get active() {
        return this.meters.size > 0 || !!this.fallback
    }

    constructor(
        private readonly title: string,
        private readonly interrupt: () => void
    ) {}

    // Dismissing the notification list can bring the oldest task to the front.
    // Only show the REPL's generic evaluation task when no named meter is running.
    setFallback(name: string) {
        if (this.fallback) {
            return
        }
        this.fallback = { started: new Date(), update: { name, fraction: null, done: false } }
        if (!this.meters.size) {
            this.show(this.fallback)
            this.activity.fire()
        }
    }

    update(id: string | number, update: ProgressUpdate) {
        const wasActive = this.active
        const meter = this.meters.get(id)
        if (update.done) {
            meter?.window?.finish()
            this.meters.delete(id)
            if (meter && this.fallback && !this.meters.size) {
                this.show(this.fallback)
            }
        } else if (meter) {
            const previous = meter.update.fraction
            meter.update = update
            meter.window?.progress.report(progressReport(update, meter.started, previous))
        } else {
            this.fallback?.window?.finish()
            const next = { started: new Date(), update }
            this.meters.set(id, next)
            this.show(next)
        }
        if (this.display === 'status') {
            this.renderStatus(!meter && !update.done)
        }
        if (wasActive !== this.active) {
            this.activity.fire()
        }
    }

    setDisplay(display: ProgressDisplay) {
        if (this.display === display) {
            return
        }
        this.hide()
        this.display = display
        if (display === 'window') {
            if (!this.meters.size && this.fallback) {
                this.show(this.fallback)
            }
            for (const meter of this.meters.values()) {
                this.show(meter, true)
            }
        } else if (display === 'status') {
            this.renderStatus()
        }
    }

    private renderStatus(initial = false) {
        const meter = Array.from(this.meters.values()).at(-1)
        if (!meter) {
            this.hide()
            return
        }
        this.status ??= new NotebookProgressStatus()
        const { message } = progressReport(meter.update, initial ? undefined : meter.started)
        this.status.label.text = message ? `${this.title}: ${message}` : this.title
    }

    private hide() {
        this.status?.dispose()
        this.status = undefined
        this.fallback?.window?.finish()
        for (const meter of this.meters.values()) {
            meter.window?.finish()
        }
    }

    private show(meter: Meter, restored = false) {
        if (this.display !== 'window') {
            return
        }
        // One native progress task keeps the spinner running across message updates.
        void vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: this.title, cancellable: true },
            (progress, token) =>
                new Promise<void>((resolve) => {
                    const cancellation = token.onCancellationRequested(this.interrupt)
                    meter.window = {
                        progress,
                        finish: () => {
                            meter.window = undefined
                            cancellation.dispose()
                            resolve()
                        },
                    }
                    progress.report(progressReport(meter.update, restored ? meter.started : undefined))
                })
        )
    }

    clear() {
        if (this.active) {
            this.hide()
            this.fallback = undefined
            this.meters.clear()
            this.activity.fire()
        }
    }
}

// Updating a status item's text recreates all its icons. Keep the spinner in
// a static item next to the changing label so that its animation can continue.
class NotebookProgressStatus implements vscode.Disposable {
    private readonly spinner = vscode.window.createStatusBarItem(
        'notebookProgressIcon',
        vscode.StatusBarAlignment.Left,
        101
    )
    readonly label = vscode.window.createStatusBarItem('notebookProgress', vscode.StatusBarAlignment.Left, 100)

    constructor() {
        this.spinner.text = '$(loading~spin)'
        this.spinner.name = 'Julia Notebook Progress Icon'
        this.label.name = 'Julia Notebook Progress'
        for (const item of [this.spinner, this.label]) {
            item.tooltip = 'Show notebook cancellation options'
            item.command = 'language-julia.showNotebookProgress'
            item.show()
        }
    }

    dispose() {
        this.spinner.dispose()
        this.label.dispose()
    }
}

function progressReport({ name, fraction }: ProgressUpdate, started?: Date, previous: number | null = 0) {
    if (fraction === null || !(0 <= fraction && fraction <= 1)) {
        return { message: name }
    }
    let details = `${(fraction * 100).toFixed(1)}%`
    if (started && fraction > 0) {
        const elapsed = (Date.now() - started.getTime()) / 1000
        const remaining = (1 / fraction - 1) * elapsed
        if (isFinite(remaining)) {
            details += ` - ${formattedTimePeriod(remaining)} remaining`
        }
    }
    return {
        message: name.trim() ? `${name} (${details})` : details,
        increment: (fraction - (previous ?? 0)) * 100,
    }
}

function formattedTimePeriod(t: number): string {
    const seconds = Math.floor(t % 60)
    const minutes = Math.floor((t / 60) % 60)
    const hours = Math.floor(t / 60 / 60)
    let out = ''
    if (hours > 0) {
        out += `${hours}h, `
    }
    if (minutes > 0) {
        out += `${minutes}min, `
    }
    out += `${seconds}s`
    return out
}
