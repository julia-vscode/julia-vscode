import * as vscode from 'vscode'
import type { Display } from '@julialang/juliaw'

const TEXT_MIMES = new Set(['application/vnd.plotly.v1+json', 'image/svg+xml', 'text/html'])

function nonce(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Shows the REPL's rich display frames (Plotly JSON, SVG, PNG, JPEG, HTML). */
export class DisplayPanel implements vscode.Disposable {
    private panel: vscode.WebviewPanel | null = null
    private ready: Promise<void> | null = null
    private count = 0

    constructor(private readonly context: vscode.ExtensionContext) {}

    private open(): Promise<void> {
        if (this.panel && this.ready) {
            return this.ready
        }
        const plotly = vscode.Uri.joinPath(this.context.extensionUri, 'libs', 'plotly')
        const panel = vscode.window.createWebviewPanel(
            'julia-wasm-plots',
            'Julia Plots',
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [plotly] }
        )
        const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(plotly, 'plotly.min.js'))
        const n = nonce()
        panel.webview.html = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${panel.webview.cspSource} data: blob:; style-src 'unsafe-inline'; script-src 'nonce-${n}' ${panel.webview.cspSource}; frame-src data: blob:;">
<style>html,body{height:100%;margin:0}#plot{width:100%;height:100vh}#plot img,#plot iframe{max-width:100%;max-height:100vh;border:0;background:white}#plot iframe{width:100%;height:100vh}</style>
</head><body><div id="plot"></div>
<script nonce="${n}" src="${script}"></script>
<script nonce="${n}">
const vscode = acquireVsCodeApi();
const plot = document.getElementById('plot');
window.addEventListener('message', ({ data }) => {
  if (data.type !== 'display') return;
  Plotly.purge(plot);
  plot.replaceChildren();
  if (data.mime === 'application/vnd.plotly.v1+json') {
    const figure = JSON.parse(data.text);
    Plotly.newPlot(plot, figure.data, { autosize: true, ...figure.layout }, { responsive: true, ...(figure.config || {}) });
  } else if (data.mime === 'text/html') {
    const frame = document.createElement('iframe');
    frame.sandbox = 'allow-scripts';
    frame.srcdoc = data.text;
    plot.append(frame);
  } else {
    const img = document.createElement('img');
    img.src = data.mime === 'image/svg+xml' ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data.text) : URL.createObjectURL(new Blob([data.bytes], { type: data.mime }));
    plot.append(img);
  }
});
vscode.postMessage({ type: 'ready' });
</script></body></html>`
        this.panel = panel
        this.ready = new Promise((resolve) => {
            const sub = panel.webview.onDidReceiveMessage((m) => {
                if (m?.type === 'ready') {
                    resolve()
                }
            })
            panel.onDidDispose(() => {
                sub.dispose()
                this.panel = null
                this.ready = null
            })
        })
        return this.ready
    }

    async show(frame: Display) {
        this.count++
        await this.open()
        this.panel.title = `Julia Plots (${this.count})`
        this.panel.reveal(undefined, true)
        const text = TEXT_MIMES.has(frame.mime) ? new TextDecoder().decode(frame.bytes) : undefined
        await this.panel.webview.postMessage({
            type: 'display',
            mime: frame.mime,
            text,
            bytes: text === undefined ? frame.bytes : undefined,
        })
    }

    dispose() {
        this.panel?.dispose()
    }
}
