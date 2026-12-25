// WORKAROUND: VS Code's GPU renderer (`editor.experimentalGpuAcceleration`) doesn't draw `before`/`after` content
// that has a background or border. Delete this file and its uses in `results.ts` once that is fixed upstream.
import * as vscode from 'vscode'

const SETTING = 'editor.experimentalGpuAcceleration'

export function affectsGpuRenderer(event: vscode.ConfigurationChangeEvent) {
    return event.affectsConfiguration(SETTING)
}

const EMOJI = /\p{Emoji_Presentation}|\ufe0f/u
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303e\uff01-\uff60]/u

/** Estimated width in columns; the factors are measured, since fallback fonts don't use exactly two columns. */
function estimateColumns(text: string) {
    const graphemes = Array.from(new Intl.Segmenter().segment(text), (s) => s.segment)
    return Math.ceil(graphemes.reduce((sum, g) => sum + (EMOJI.test(g) ? 2.1 : CJK.test(g) ? 1.7 : 1), 0))
}

/** Redraws the background and accent border of an inline result as block characters underneath its text. */
export function splitForGpuRenderer(decoration: vscode.DecorationRenderOptions): vscode.DecorationRenderOptions[] {
    const { before, rangeBehavior } = decoration
    if (!before?.contentText || vscode.workspace.getConfiguration().get(SETTING, 'off') === 'off') {
        return [decoration]
    }

    const width = estimateColumns(before.contentText) + 1
    // Zero net width, because the order of `before` contents at the same position isn't stable.
    const layer = (contentText: string, columns: number, color: vscode.DecorationRenderOptions['color']) => ({
        contentText,
        color,
        margin: `0 calc(-${columns}ch - 10px) 0 10px`,
    })

    return [
        {
            before: layer('█'.repeat(width), width, before.backgroundColor),
            after: {
                contentText: before.contentText,
                color: before.color,
                margin: '0 0 0 calc(0.5ch + 10px)',
                textDecoration: 'none; white-space: pre',
            },
            rangeBehavior,
        },
        { before: layer('▎', 1, before.borderColor), rangeBehavior },
    ]
}
