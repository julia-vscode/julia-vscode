import * as vscode from 'vscode'

export interface ProgressUpdate {
    name: string
    fraction: number | null
    done: boolean
}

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

    private fallback?: Meter

    constructor(
        private readonly title: string,
        private readonly interrupt: () => void,
        private visible = true
    ) {}

    // Dismissing the notification list can bring the oldest task to the front.
    // Only show the REPL's generic evaluation task when no named meter is running.
    setFallback(name: string) {
        if (this.fallback) {
            return
        }
        this.fallback = { started: new Date(), update: { name, fraction: null, done: false } }
        if (this.visible && !this.meters.size) {
            this.show(this.fallback)
        }
    }

    update(id: string | number, update: ProgressUpdate) {
        const meter = this.meters.get(id)
        if (update.done) {
            meter?.window?.finish()
            this.meters.delete(id)
            if (meter && this.visible && this.fallback && !this.meters.size) {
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
            if (this.visible) {
                this.show(next)
            }
        }
    }

    setVisible(visible: boolean) {
        if (this.visible === visible) {
            return
        }
        this.visible = visible
        if (visible && this.fallback && !this.meters.size) {
            this.show(this.fallback)
        } else {
            this.fallback?.window?.finish()
        }
        for (const meter of this.meters.values()) {
            if (visible) {
                this.show(meter, true)
            } else {
                meter.window?.finish()
            }
        }
    }

    private show(meter: Meter, restored = false) {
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
        this.fallback?.window?.finish()
        this.fallback = undefined
        for (const meter of this.meters.values()) {
            meter.window?.finish()
        }
        this.meters.clear()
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
