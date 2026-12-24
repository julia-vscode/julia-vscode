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

    constructor(
        private readonly title: string,
        private readonly interrupt: () => void
    ) {}

    update(id: string | number, update: ProgressUpdate) {
        const meter = this.meters.get(id)
        if (update.done) {
            meter?.window?.finish()
            this.meters.delete(id)
        } else if (meter) {
            const previous = meter.update.fraction
            meter.update = update
            meter.window?.progress.report(progressReport(update, meter.started, previous))
        } else {
            const next = { started: new Date(), update }
            this.meters.set(id, next)
            this.show(next)
        }
    }

    private show(meter: Meter) {
        // One native progress task keeps the spinner running across message updates.
        void vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: this.title, cancellable: true },
            (progress, token) =>
                new Promise<void>((resolve) => {
                    const cancellation = token.onCancellationRequested(this.interrupt)
                    meter.window = {
                        progress,
                        finish: () => {
                            cancellation.dispose()
                            resolve()
                        },
                    }
                    progress.report(progressReport(meter.update))
                })
        )
    }

    clear() {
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
