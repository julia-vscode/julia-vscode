import * as assert from 'assert'
import { parseCellHeader } from '../../interactive/cellHeaders'

// The default value of `julia.cellDelimiters`
const DELIMITERS = ['^[ \\t]?#[ \\t]#+', '^##(?!#)', '^#([ \\t]?)%%', '^##([ \\t]?)-', '^##([ \\t]?)\\+'].map(
    (delimiter) => new RegExp(delimiter, 'm')
)

function header(lineText: string): [string, number] | undefined {
    const result = parseCellHeader(lineText, 0, DELIMITERS)
    return result === undefined ? undefined : [result.name, result.level]
}

suite('parseCellHeader', () => {
    test('reads the plain title of every default delimiter', () => {
        assert.deepStrictEqual(header('## Load data'), ['Load data', 1])
        assert.deepStrictEqual(header('##Load data'), ['Load data', 1])
        assert.deepStrictEqual(header('# %% Load data'), ['Load data', 1])
        assert.deepStrictEqual(header('#%% Load data'), ['Load data', 1])
        assert.deepStrictEqual(header('##- Load data'), ['Load data', 1])
        assert.deepStrictEqual(header('##+ Load data'), ['Load data', 1])
    })

    test('takes the level from a Markdown header after the delimiter', () => {
        assert.deepStrictEqual(header('## # Load data'), ['Load data', 1])
        assert.deepStrictEqual(header('## ## Load data'), ['Load data', 2])
        assert.deepStrictEqual(header('# %% ### Load data'), ['Load data', 3])
    })

    test('takes the level from a Literate.jl header, which is the delimiter itself', () => {
        assert.deepStrictEqual(header('# # Load data'), ['Load data', 1])
        assert.deepStrictEqual(header('# ### Load data'), ['Load data', 3])
    })

    test('keeps titles that start with a symbol or are not in English', () => {
        assert.deepStrictEqual(header('## (a) Load data'), ['(a) Load data', 1])
        assert.deepStrictEqual(header('## Índice'), ['Índice', 1])
    })

    test('ignores delimiters without a title', () => {
        for (const line of ['##', '## ', '# %%', '##-', '##----------', '## ==========', '## #']) {
            assert.strictEqual(header(line), undefined, line)
        }
    })

    test('ignores lines that are not delimiters', () => {
        for (const line of ['# Load data', '### Load data', 'x = 1 ## Load data', '']) {
            assert.strictEqual(header(line), undefined, line)
        }
    })
})
