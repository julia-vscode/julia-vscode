import * as vscode from 'vscode'
import { getVersionedParamsAtPosition, onEvent, registerCommand } from '../utils'
import { handleNewCrashReportFromException } from '../telemetry'
import * as modules from './modules'
import * as repl from './repl'
import * as results from './results'
import fastq from 'fastq'

import type { DebugConfigTreeProvider } from '../debugger/debugConfig'

/** Combine multiple events into one event that fires when any of them fire */
function anyEvent<T>(...events: vscode.Event<T>[]): vscode.Event<T> {
    return (listener: (e: T) => unknown, thisArgs?: unknown, disposables?: vscode.Disposable[]) => {
        const disposablesLocal: vscode.Disposable[] = []
        for (const e of events) {
            disposablesLocal.push(e(listener, thisArgs, disposables))
        }
        return vscode.Disposable.from(...disposablesLocal)
    }
}

/** A cell in a Julia document */
interface JuliaCell {
    /** Optional Markdown-style header extracted from a cell delimiter line */
    header?: JuliaCellHeader
    /** Cell ID, starting from 0 */
    id: number
    /**
     * Range of the entire cell, including delimiters.
     * Closed at both ends, even though VS Code displays ranges as [start, end).
     * Therefore:
     * * `vscode.Range.contains` (OK)
     * * `vscode.Range.isEmpty` (DO NOT USE; `cellRange` is never empty)
     */
    cellRange: vscode.Range
    /**
     * Range of the code within the cell, excluding delimiters.
     * Closed at both ends, with the same notes as `cellRange` apply.
     * Undefined if the cell has no code.
     */
    codeRange?: vscode.Range
}

interface JuliaCellHeader {
    /** Document line where this header was found */
    line: number
    /** Header text without the leading `#` marks */
    name: string
    /** Header level inferred from number of `#` marks */
    level: number
}

/** Cells in a Julia document */
interface JuliaDocCells {
    /** Document version when cells were last computed */
    version: number
    /** Language ID of the document */
    languageId: string
    /**
     * Cells in the document.
     *
     * The cells are ordered by appearance in the document,
     * and each cell's `id` matches its index in this array.
     * For regular Julia files, the first cell always starts at the beginning of the document,
     * regardless of whether a delimiter appears at that position,
     * and the last cell always ends at the end of the document.
     */
    cells: JuliaCell[]
}

interface CellContext {
    /** Infimum cell of the current selections, undefined if no cells exist */
    inf?: JuliaCell
    /** All cells intersecting with the current selections, empty if no cells exist */
    current: JuliaCell[]
    /** Supremum cell of the current selections, undefined if no cells exist */
    sup?: JuliaCell
}

class JuliaCellManager implements vscode.Disposable {
    private readonly documentCells = new Map<string, JuliaDocCells>()
    protected readonly onDidChangeCellDelimiters = new vscode.EventEmitter<void>()
    private readonly cellDelimiters: RegExp[] = []

    constructor(protected context: vscode.ExtensionContext) {
        this.updateCellDelimiters()
        this.context.subscriptions.push(
            onEvent(vscode.workspace.onDidChangeTextDocument, this.onDidChangeTextDocument.bind(this)),
            onEvent(vscode.workspace.onDidCloseTextDocument, this.onDidCloseTextDocument.bind(this)),
            onEvent(vscode.workspace.onDidChangeConfiguration, this.onDidChangeConfiguration.bind(this))
        )
    }

    public dispose() {
        this.onDidChangeCellDelimiters.dispose()
    }

    protected onDidChangeConfiguration(event: vscode.ConfigurationChangeEvent) {
        if (event.affectsConfiguration('julia.cellDelimiters')) {
            this.updateCellDelimiters()
            this.clearDocCells()
            this.onDidChangeCellDelimiters.fire()
        }
    }

    protected onDidChangeTextDocument(event: vscode.TextDocumentChangeEvent) {
        this.updateDocCells(event.document)
    }

    protected onDidCloseTextDocument(document: vscode.TextDocument) {
        this.removeDocCells(document)
    }

    protected isJuliaDocument(document: vscode.TextDocument): boolean {
        return document.languageId === 'julia'
    }

    protected isJmdDocument(document: vscode.TextDocument): boolean {
        return document.languageId === 'juliamarkdown' || document.languageId === 'markdown'
    }

    private updateCellDelimiters() {
        const delims = vscode.workspace.getConfiguration('julia').get<string[]>('cellDelimiters')
        if (delims !== undefined) {
            this.cellDelimiters.length = 0
            for (const delim of delims) {
                try {
                    this.cellDelimiters.push(new RegExp(delim, 'm'))
                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                } catch (e) {
                    console.warn(`Invalid cell delimiter regex: ${delim}`)
                }
            }
        }
    }

    protected getDocCells(document?: vscode.TextDocument): JuliaCell[] {
        if (document === undefined) {
            const editor = vscode.window.activeTextEditor
            if (editor === undefined) {
                return []
            }
            document = editor.document
        }
        this.updateDocCells(document)
        const documentKey = document.uri.toString()
        return this.documentCells.get(documentKey)?.cells ?? []
    }

    private updateDocCells(document: vscode.TextDocument) {
        if (!this.isJuliaDocument(document) && !this.isJmdDocument(document)) {
            return
        }
        const documentKey = document.uri.toString()
        const version = document.version
        const languageId = document.languageId

        const docCells = this.documentCells.get(documentKey)
        if (docCells === undefined || docCells.version !== version || docCells.languageId !== languageId) {
            this.documentCells.set(documentKey, {
                version,
                languageId,
                cells: this.buildDocCells(document),
            })
        }
    }

    private removeDocCells(document: vscode.TextDocument) {
        const documentKey = document.uri.toString()
        this.documentCells.delete(documentKey)
    }

    private clearDocCells() {
        this.documentCells.clear()
    }

    private getCellHeader(lineText: string, line: number): JuliaCellHeader | undefined {
        for (const regex of this.cellDelimiters) {
            const delimiterMatch = lineText.match(regex)
            if (delimiterMatch === null || delimiterMatch.index !== 0) {
                continue
            }
            const remainder = lineText.slice(delimiterMatch[0].length)
            const headerMatch = remainder.match(/^\s*(#+)\s+(.*)$/)
            if (headerMatch === null) {
                return undefined
            }
            const name = headerMatch[2].trim()
            if (name.length === 0) {
                return undefined
            }
            return {
                line,
                name,
                level: headerMatch[1].length,
            }
        }
        return undefined
    }

    private buildDocCells(document: vscode.TextDocument): JuliaCell[] {
        if (this.isJmdDocument(document)) {
            return this.buildJmdDocCells(document)
        }
        const indexes: number[] = []
        if (this.cellDelimiters.length !== 0) {
            const regex = new RegExp(this.cellDelimiters.map((d) => d.source).join('|'), 'gm')
            const text = document.getText()
            let matches: RegExpExecArray | null
            while ((matches = regex.exec(text)) !== null) {
                indexes.push(matches.index)
            }
        }
        let hasDelimiterAtStart = true
        if (indexes[0] !== 0) {
            // No delimiter or first delimiter not at start
            hasDelimiterAtStart = false
            indexes.unshift(0)
        }
        const endPosition = document.lineAt(document.lineCount - 1).range.end
        indexes.push(document.offsetAt(endPosition) + 1) // End with the end of the document
        const docCells: JuliaCell[] = []
        for (let id = 0; id < indexes.length - 1; id++) {
            const cellRangeStart = document.positionAt(indexes[id])
            const cellRangeEnd = document.positionAt(indexes[id + 1] - 1)
            const cellRange = new vscode.Range(cellRangeStart, cellRangeEnd)
            const codeRangeStart = id === 0 && !hasDelimiterAtStart ? cellRangeStart : cellRangeStart.translate(1, 0)
            const codeRangeEnd = cellRangeEnd
            const codeRange =
                id === 0
                    ? codeRangeEnd.isBeforeOrEqual(codeRangeStart)
                        ? undefined
                        : new vscode.Range(codeRangeStart, codeRangeEnd)
                    : codeRangeEnd.isBefore(codeRangeStart)
                      ? undefined
                      : new vscode.Range(codeRangeStart, codeRangeEnd)
            const header = this.getCellHeader(document.lineAt(cellRangeStart.line).text, cellRangeStart.line)
            docCells.push({
                id,
                cellRange,
                codeRange,
                header,
            })
        }
        return docCells
    }

    private buildJmdDocCells(document: vscode.TextDocument): JuliaCell[] {
        const startRegex = /^```(?:{?julia|@example|@setup|@repl)/gm
        const endRegex = /^```(?!\w)/gm
        const text = document.getText()
        const docCells: JuliaCell[] = []
        let startMatch: RegExpExecArray | null
        for (let id = 0; (startMatch = startRegex.exec(text)) !== null; id++) {
            const cellRangeStart = document.positionAt(startMatch.index)
            endRegex.lastIndex = startMatch.index + startMatch[0].length
            const endMatch = endRegex.exec(text)
            const cellRangeEnd = endMatch
                ? document.positionAt(endMatch.index + endMatch[0].length - 1)
                : document.positionAt(text.length)
            const codeRangeStart = cellRangeStart.translate(1, 0)
            const codeRangeEnd = endMatch ? document.positionAt(endMatch.index - 1) : cellRangeEnd
            let header = this.getCellHeader(document.lineAt(cellRangeStart.line).text, cellRangeStart.line)
            if (
                header === undefined &&
                codeRangeStart.line < document.lineCount &&
                codeRangeStart.line <= cellRangeEnd.line
            ) {
                header = this.getCellHeader(document.lineAt(codeRangeStart.line).text, codeRangeStart.line)
            }
            docCells.push({
                id,
                cellRange: new vscode.Range(cellRangeStart, cellRangeEnd),
                codeRange: new vscode.Range(codeRangeStart, codeRangeEnd),
                header,
            })
            if (!endMatch) {
                break
            }
            startRegex.lastIndex = endMatch.index + endMatch[0].length
        }
        return docCells
    }

    protected getSelectionsCellContext(
        docCells: readonly JuliaCell[] = this.getDocCells(),
        selections: readonly vscode.Selection[] = vscode.window.activeTextEditor?.selections.slice() ?? []
    ): CellContext {
        if (docCells.length === 0 || selections.length === 0) {
            return {
                inf: undefined,
                current: [],
                sup: undefined,
            }
        }
        const sortedSelections = selections.slice().sort((a, b) => a.start.compareTo(b.start))
        const firstPos = sortedSelections[0].start
        const infIndex = this._findSortedInfCellIndex(docCells, firstPos, 0)
        let inf: JuliaCell
        if (infIndex === -1) {
            inf = docCells[docCells.length - 1]
        } else if (firstPos.isBefore(docCells[infIndex].cellRange.start)) {
            inf = infIndex === 0 ? docCells[0] : docCells[infIndex - 1]
        } else {
            inf = docCells[infIndex]
        }
        const currentCells = new Set<JuliaCell>()
        // We use `searchHintIndex` to optimize the search.
        let searchHintIndex = infIndex !== -1 ? infIndex : docCells.length
        let maxEnd = sortedSelections[0].end
        for (const selection of sortedSelections) {
            // Update maxEnd if this selection extends further than any previous one.
            // This handles overlapping cases like selA=[0,100], selB=[10,20].
            if (selection.end.isAfter(maxEnd)) {
                maxEnd = selection.end
            }
            let idx = this._findSortedInfCellIndex(docCells, selection.start, searchHintIndex)
            if (idx === -1) {
                searchHintIndex = docCells.length
                continue
            }
            searchHintIndex = idx
            while (idx < docCells.length) {
                const cell = docCells[idx]
                if (cell.cellRange.start.isAfter(selection.end)) {
                    break
                }
                if (selection.intersection(cell.cellRange)) {
                    currentCells.add(cell)
                } else if (selection.isEmpty && cell.cellRange.contains(selection.active)) {
                    currentCells.add(cell)
                }
                idx++
            }
        }
        const supIndex = this._findSortedInfCellIndex(docCells, maxEnd, infIndex)
        let sup: JuliaCell
        if (supIndex === -1) {
            sup = docCells[docCells.length - 1]
        } else if (maxEnd.isBefore(docCells[supIndex].cellRange.end)) {
            sup = docCells[supIndex]
        } else {
            sup = supIndex + 1 < docCells.length ? docCells[supIndex + 1] : docCells[docCells.length - 1]
        }
        return {
            inf,
            current: Array.from(currentCells).sort((a, b) => a.id - b.id),
            sup,
        }
    }

    /**
     * Binary search to find the index of the first cell whose end is >= position
     *
     * @param docCells - Array of JuliaCell, assumed to be sorted by cellRange.start
     * @param position - The Position to search for
     * @param searchStartIdx - Optimization: The index to start searching from
     * @returns The index of the first cell whose end is >= position, or -1 if none found
     */
    private _findSortedInfCellIndex(
        docCells: readonly JuliaCell[],
        position: vscode.Position,
        searchStartIdx: number = 0
    ): number {
        let low = Math.max(0, searchStartIdx)
        let high = docCells.length - 1
        let result = -1
        while (low <= high) {
            const mid = (low + high) >> 1
            const cell = docCells[mid]
            if (position.isBeforeOrEqual(cell.cellRange.end)) {
                result = mid
                high = mid - 1
            } else {
                low = mid + 1
            }
        }
        return result
    }
}

interface EvaluateRangeByLineTask {
    editor: vscode.TextEditor
    range: vscode.Range
    module: string
}

/** Extracts only explicitly declared string keys, omitting wildcard index signatures. */
type KnownKeys<T> = {
    [K in keyof T as string extends K ? never : K]: T[K]
}

interface InlineDebugConfiguration extends KnownKeys<vscode.DebugConfiguration> {
    pipename?: string
    stopOnEntry: boolean
    /** Names of modules or functions to precompile before running the code */
    compiledModulesOrFunctions: string[]
    /** Whether to run in compiled mode */
    compiledMode: boolean
    /** Path of the Julia file to launch or attach to */
    program: string
    /** Newline-padded inline code to run instead of loading from the file on disk */
    code: string
    /** Internal flag marking this configuration as an inline debug session */
    __juliaInlineDebug: boolean
}

class CodeCellExecutionFeature extends JuliaCellManager {
    private readonly evaluationByLineQueue = fastq.promise<unknown, EvaluateRangeByLineTask>(
        this._evaluateRangeByLine.bind(this),
        1
    )
    private readonly PENDING_SIGN = ' ⟳ '
    private shouldSaveOnEval: boolean
    private inlineResultsForCellEvaluation: boolean
    private inlineDebugSession: vscode.DebugSession | undefined

    constructor(
        context: vscode.ExtensionContext,
        private compilerProvider: DebugConfigTreeProvider
    ) {
        super(context)
        this.updateSaveOnEval()
        this.updateInlineResultsForCellEvaluation()
        this.context.subscriptions.push(
            registerCommand('language-julia.moveCellUp', async () => this.moveCell('up')),
            registerCommand('language-julia.moveCellDown', async () => this.moveCell('down')),
            registerCommand('language-julia.selectCell', async () => this.selectCell()),
            registerCommand('language-julia.executeCell', async (cell?: JuliaCell) => await this.executeCell(cell)),
            registerCommand('language-julia.executeCellAndMove', async () => await this.executeCellAndMove('down')),
            registerCommand(
                'language-julia.executeCurrentAndBelowCells',
                async (cell?: JuliaCell, docCells?: JuliaCell[]) =>
                    await this.executeCurrentAndBelowCells(cell, docCells)
            ),
            registerCommand(
                'language-julia.executeAboveCells',
                async (cell?: JuliaCell, docCells?: JuliaCell[]) => await this.executeAboveCells(cell, docCells)
            ),
            registerCommand(
                'language-julia.debugCell',
                async (cell?: JuliaCell, docCells?: JuliaCell[]) => await this.debugCell(cell, docCells)
            )
        )

        this.context.subscriptions.push(
            onEvent(vscode.debug.onDidStartDebugSession, (session) => {
                if (
                    session.type === 'julia' &&
                    (session.configuration as InlineDebugConfiguration).__juliaInlineDebug === true
                ) {
                    this.inlineDebugSession = session
                }
            }),
            onEvent(vscode.debug.onDidTerminateDebugSession, (session) => {
                if (this.inlineDebugSession && session.id === this.inlineDebugSession.id) {
                    this.inlineDebugSession = undefined
                }
            })
        )
    }

    public override dispose() {
        super.dispose()
        this.evaluationByLineQueue.killAndDrain()
    }

    protected override onDidChangeConfiguration(event: vscode.ConfigurationChangeEvent) {
        super.onDidChangeConfiguration(event)
        if (event.affectsConfiguration('julia.execution.saveOnEval')) {
            this.updateSaveOnEval()
        }
        if (event.affectsConfiguration('julia.execution.inlineResultsForCellEvaluation')) {
            this.updateInlineResultsForCellEvaluation()
        }
    }

    private updateSaveOnEval() {
        this.shouldSaveOnEval = vscode.workspace.getConfiguration('julia').get<boolean>('execution.saveOnEval', false)
    }

    private updateInlineResultsForCellEvaluation() {
        this.inlineResultsForCellEvaluation = vscode.workspace
            .getConfiguration('julia')
            .get<boolean>('execution.inlineResultsForCellEvaluation', false)
    }

    /** Get previous valid cell which contains code */
    private _getPreviousCell(cellContext: CellContext, docCells: readonly JuliaCell[]): JuliaCell | undefined {
        if (cellContext.inf === undefined || docCells.length === 0) {
            return undefined
        }
        const isClosedInterval = cellContext.current[0].id === cellContext.inf.id
        const startIdx = isClosedInterval ? cellContext.inf.id - 1 : cellContext.inf.id
        for (let i = startIdx; i >= 0; i--) {
            const cell = docCells[i]
            if (cell.codeRange !== undefined) {
                return cell
            }
        }
        return docCells[0]
    }

    /** Get next valid cell which contains code */
    private _getNextCell(cellContext: CellContext, docCells: readonly JuliaCell[]): JuliaCell | undefined {
        if (cellContext.sup === undefined || docCells.length === 0) {
            return undefined
        }
        const isClosedInterval = cellContext.current.at(-1).id === cellContext.sup.id
        const startIdx = isClosedInterval ? cellContext.sup.id + 1 : cellContext.sup.id
        for (let i = startIdx; i < docCells.length; i++) {
            const cell = docCells[i]
            if (cell.codeRange !== undefined) {
                return cell
            }
        }
        return docCells.at(-1)
    }

    private _moveCell(
        editor: vscode.TextEditor,
        cellContext: CellContext,
        direction: 'down' | 'up',
        docCells: readonly JuliaCell[]
    ) {
        const nextCell =
            direction === 'down'
                ? this._getNextCell(cellContext, docCells)
                : this._getPreviousCell(cellContext, docCells)
        if (nextCell === undefined) {
            return
        }
        const newPosition = nextCell.codeRange?.start ?? nextCell.cellRange.start
        repl.validateMoveAndReveal(editor, newPosition, newPosition)
    }

    /** Move the specified cell, or the cell or cells intersecting with the current selections */
    private moveCell(
        direction: 'down' | 'up',
        cell?: JuliaCell,
        docCells: readonly JuliaCell[] = this.getDocCells()
    ): boolean {
        const editor = vscode.window.activeTextEditor
        if (editor === undefined) {
            return false
        }
        const cellContext = cell
            ? ({
                  inf: cell,
                  current: [cell],
                  sup: cell,
              } satisfies CellContext)
            : this.getSelectionsCellContext(docCells)
        this._moveCell(editor, cellContext, direction, docCells)
        return true
    }

    /** Select the specified cell, or the cell intersecting with the current active selection */
    private selectCell(cell?: JuliaCell, docCells: readonly JuliaCell[] = this.getDocCells()) {
        const editor = vscode.window.activeTextEditor
        if (editor === undefined) {
            return
        }
        const selections = [new vscode.Selection(editor.selection.active, editor.selection.active)]
        cell ??= this.getSelectionsCellContext(docCells, selections).current[0]
        const start_pos = cell.codeRange?.start ?? cell.cellRange.start
        const end_pos = cell.codeRange?.end ?? cell.cellRange.end
        repl.validateMoveAndReveal(editor, start_pos, end_pos)
    }

    private async _commandCommonSave(editor: vscode.TextEditor): Promise<boolean> {
        if (editor === undefined) {
            return false
        }
        if (this.shouldSaveOnEval) {
            await editor.document.save()
        }
        return true
    }

    private async _executeCells(editor: vscode.TextEditor, cells: readonly JuliaCell[]): Promise<boolean> {
        const document = editor.document
        const codeRanges: vscode.Range[] = cells.map((cell) => cell.codeRange).filter((cr) => cr !== undefined)
        if (codeRanges.length === 0) {
            return false
        }
        const cellPendings: results.Result[] = codeRanges.map((codeRange) =>
            results.addResult(editor, codeRange, this.PENDING_SIGN, '')
        )
        const isInline = this.inlineResultsForCellEvaluation
        const { module } = await modules.getModuleForEditor(document, codeRanges[0].start)
        await repl.startREPL(true, false)
        for (const codeRange of codeRanges) {
            cellPendings.shift().remove(true)
            if (isInline) {
                const r = Promise.race([
                    this.evaluationByLineQueue.push({
                        editor,
                        range: codeRange,
                        module,
                    }),
                    repl.g_evalQueue.drained(),
                ])
                if (!r) {
                    this.evaluationByLineQueue.kill()
                    cellPendings.map((cr) => cr.remove(true))
                    return false
                }
            } else {
                const code = document.getText(codeRange)
                const success: boolean = await repl.evaluate(editor, codeRange, code, module)
                if (success === false) {
                    cellPendings.map((cr) => cr.remove(true))
                    return false
                }
            }
        }
        return true
    }

    private async _evaluateRangeByLine({ editor, range, module }: EvaluateRangeByLineTask): Promise<boolean> {
        const document = editor.document
        let currentPos = range.start
        let lastRange = new vscode.Range(0, 0, 0, 0)
        while (currentPos.line <= range.end.line) {
            const [startPos, endPos, nextPos] = await repl.getBlockRange(
                getVersionedParamsAtPosition(document, currentPos)
            )
            const lineEndPos = document.lineAt(endPos.line).range.end
            const curRange = range.intersection(new vscode.Range(startPos, lineEndPos))
            if (curRange === undefined || curRange.isEqual(lastRange)) {
                break
            }
            lastRange = curRange
            if (curRange.isEmpty) {
                continue
            }
            currentPos = document.validatePosition(nextPos)
            const code = document.getText(curRange)
            repl.evaluate(editor, curRange, code, module)
        }
        return true
    }

    /** Execute the specified cell, or the cell or cells intersecting with the current selections in document order */
    private async executeCell(cell?: JuliaCell): Promise<boolean> {
        const editor = vscode.window.activeTextEditor
        if ((await this._commandCommonSave(editor)) === false) {
            return false
        }
        let cells: JuliaCell[]
        if (cell !== undefined) {
            cells = [cell]
        } else {
            const cellContext = this.getSelectionsCellContext(this.getDocCells(editor.document))
            cells = cellContext.current
        }
        return await this._executeCells(editor, cells)
    }

    /** Execute the specified cell, or the cell or cells intersecting with the current selections, then move */
    private async executeCellAndMove(
        direction: 'down' | 'up',
        cell?: JuliaCell,
        docCells: readonly JuliaCell[] = this.getDocCells()
    ): Promise<boolean> {
        const editor = vscode.window.activeTextEditor
        if ((await this._commandCommonSave(editor)) === false) {
            return false
        }
        const cellContext = cell
            ? ({
                  inf: cell,
                  current: [cell],
                  sup: cell,
              } satisfies CellContext)
            : this.getSelectionsCellContext(docCells)
        if (cellContext.current.length === 0) {
            return false
        }
        this._moveCell(editor, cellContext, direction, docCells)
        return await this._executeCells(editor, cellContext.current)
    }

    /** Execute the current specified cell, or cells intersecting with the current selections, and all cells below */
    private async executeCurrentAndBelowCells(
        cell?: JuliaCell,
        docCells: readonly JuliaCell[] = this.getDocCells()
    ): Promise<boolean> {
        const editor = vscode.window.activeTextEditor
        if ((await this._commandCommonSave(editor)) === false) {
            return false
        }
        let beginId: number
        if (cell !== undefined) {
            beginId = cell.id
        } else {
            const cellContext = this.getSelectionsCellContext(docCells)
            if (cellContext.current.length === 0) {
                beginId = cellContext.sup?.id ?? docCells.length
            } else {
                beginId = cellContext.current[0].id
            }
        }
        return await this._executeCells(editor, docCells.slice(beginId, docCells.length))
    }

    /** Execute all cells above the specified cell, or above the current selections */
    private async executeAboveCells(
        cell?: JuliaCell,
        docCells: readonly JuliaCell[] = this.getDocCells()
    ): Promise<boolean> {
        const editor = vscode.window.activeTextEditor
        if ((await this._commandCommonSave(editor)) === false) {
            return false
        }
        let endId: number
        if (cell !== undefined) {
            endId = cell.id
        } else {
            const cellContext = this.getSelectionsCellContext(docCells)
            if (cellContext.current.length === 0) {
                endId = cellContext.inf?.id ?? 0
            } else {
                endId = cellContext.current[0].id
            }
        }
        return await this._executeCells(editor, docCells.slice(0, endId))
    }

    private async ensureInlineDebugSession(document: vscode.TextDocument, inlineCode?: string): Promise<boolean> {
        if (this.inlineDebugSession) {
            await vscode.debug.stopDebugging(this.inlineDebugSession)
            this.inlineDebugSession = undefined
        }
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri) ?? undefined
        // Prefer attaching to the running REPL so globals are shared
        await repl.startREPL(true, false)
        const debugConfig: InlineDebugConfiguration = {
            type: 'julia',
            name: 'Debug Julia Cell',
            request: 'attach',
            pipename: repl.g_replDebugPipename,
            stopOnEntry: false,
            compiledModulesOrFunctions: this.compilerProvider.getCompiledItems(),
            compiledMode: this.compilerProvider.compiledMode,
            program: document.fileName,
            code: inlineCode,
            __juliaInlineDebug: true,
        }
        const success = await vscode.debug.startDebugging(workspaceFolder, debugConfig)
        return success
    }

    /** Build inline code from the given cells to be used for debugging */
    private _buildInlineCode(document: vscode.TextDocument, cells: readonly JuliaCell[]): string {
        let inlineCode = ''
        let currentLine = 0
        for (const cell of cells) {
            if (cell.codeRange === undefined) {
                continue
            }
            const codeRange = cell.codeRange
            // Add newlines to preserve line numbers
            while (currentLine < codeRange.start.line) {
                inlineCode += '\n'
                currentLine++
            }
            inlineCode += document.getText(codeRange) + '\n'
            currentLine = codeRange.end.line + 1
        }
        return inlineCode
    }

    /** Ensure a debug session is running for the current file */
    private async debugCell(cell?: JuliaCell, docCells: readonly JuliaCell[] = this.getDocCells()): Promise<boolean> {
        const editor = vscode.window.activeTextEditor
        // Debugging always saves the file
        if (editor === undefined) {
            return false
        }
        const cellContext = cell
            ? ({
                  inf: cell,
                  current: [cell],
                  sup: cell,
              } satisfies CellContext)
            : this.getSelectionsCellContext(docCells)
        const cells = cellContext.current // in document order
        if (cells.length === 0) {
            return true
        }
        try {
            const document = editor.document
            const inlineCode = this._buildInlineCode(document, cells)
            const success = await this.ensureInlineDebugSession(document, inlineCode)
            if (!success) {
                vscode.window.showWarningMessage(
                    'Could not start debug session for the selected Julia cell. Please try to start a Julia REPL first.'
                )
            }
            return success
        } catch (err) {
            // Connection-teardown errors are filtered centrally; anything else
            // is an internal bug worth reporting.
            handleNewCrashReportFromException(err, 'Extension')
            console.error(err)
            vscode.window.showErrorMessage('Failed to prepare debug session for the selected Julia cell.')
            return false
        }
    }
}

export class CodeCellFeature
    extends CodeCellExecutionFeature
    implements vscode.CodeLensProvider, vscode.DocumentSymbolProvider
{
    private readonly onDidChangeCodeLensConfiguration = new vscode.EventEmitter<void>()
    public readonly onDidChangeCodeLenses = anyEvent(
        this.onDidChangeCellDelimiters.event,
        this.onDidChangeCodeLensConfiguration.event
    )
    public readonly onDidChangeFoldingRanges = this.onDidChangeCellDelimiters.event

    private useCodeLens: boolean
    private useCodeLensRun: boolean
    private useCodeLensAbove: boolean
    private useCodeLensBelow: boolean
    private useCodeLensDebug: boolean
    private useCellHighlighting: boolean
    private useOutlineContents: boolean
    private outlineSymbolProviderRegistration?: vscode.Disposable

    private readonly decoration = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
        isWholeLine: true,
    })
    private readonly currentCellTop = vscode.window.createTextEditorDecorationType({
        borderColor: new vscode.ThemeColor('interactive.activeCodeBorder'),
        borderWidth: '1px 0px 0px 0px',
        borderStyle: 'solid',
        isWholeLine: true,
    })
    private readonly currentCellBottom = vscode.window.createTextEditorDecorationType({
        borderColor: new vscode.ThemeColor('interactive.activeCodeBorder'),
        borderWidth: '0px 0px 1px 0px',
        borderStyle: 'solid',
        isWholeLine: true,
    })

    constructor(context: vscode.ExtensionContext, compilerProvider: DebugConfigTreeProvider) {
        super(context, compilerProvider)
        this.updateUseCodeLens()
        this.updateUseCellHighlighting()
        this.updateUseOutlineContents()
        this.context.subscriptions.push(
            vscode.languages.registerCodeLensProvider(['julia', 'juliamarkdown'], this),
            onEvent(vscode.window.onDidChangeTextEditorSelection, this.onDidChangeTextEditorSelection.bind(this))
        )
        this.updateOutlineSymbolProviderRegistration()
    }

    public override dispose() {
        super.dispose()
        this.onDidChangeCodeLensConfiguration.dispose()
        this.outlineSymbolProviderRegistration?.dispose()
        this.decoration.dispose()
        this.currentCellTop.dispose()
        this.currentCellBottom.dispose()
    }

    private updateUseCodeLens() {
        this.useCodeLens = vscode.workspace.getConfiguration('julia').get<boolean>('useCodeLens', true)
        this.useCodeLensRun = vscode.workspace.getConfiguration('julia').get<boolean>('cellCodeLens.run', true)
        this.useCodeLensAbove = vscode.workspace.getConfiguration('julia').get<boolean>('cellCodeLens.above', true)
        this.useCodeLensBelow = vscode.workspace.getConfiguration('julia').get<boolean>('cellCodeLens.below', true)
        this.useCodeLensDebug = vscode.workspace.getConfiguration('julia').get<boolean>('cellCodeLens.debug', true)
    }

    private updateUseCellHighlighting() {
        this.useCellHighlighting = vscode.workspace.getConfiguration('julia').get<boolean>('useCellHighlighting', true)
    }

    private updateUseOutlineContents() {
        this.useOutlineContents = vscode.workspace
            .getConfiguration('julia')
            .get<boolean>('outline.contents.enabled', false)
    }

    private updateOutlineSymbolProviderRegistration() {
        if (this.useOutlineContents) {
            if (this.outlineSymbolProviderRegistration === undefined) {
                this.outlineSymbolProviderRegistration = vscode.languages.registerDocumentSymbolProvider(
                    ['julia', 'juliamarkdown'],
                    this,
                    { label: 'Contents' }
                )
            }
            return
        }
        this.outlineSymbolProviderRegistration?.dispose()
        this.outlineSymbolProviderRegistration = undefined
    }

    private getJmdMarkdownHeaders(document: vscode.TextDocument): JuliaCellHeader[] {
        const headers: JuliaCellHeader[] = []
        let inFence = false
        for (let line = 0; line < document.lineCount; line++) {
            const lineText = document.lineAt(line).text
            const trimmed = lineText.trim()

            if (/^```/.test(trimmed)) {
                if (inFence) {
                    if (/^```(?!\w)/.test(trimmed)) {
                        inFence = false
                    }
                } else {
                    inFence = true
                }
                continue
            }

            if (inFence) {
                continue
            }

            const match = lineText.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/)
            if (match === null) {
                continue
            }

            const name = match[2].trim()
            if (name.length === 0) {
                continue
            }

            headers.push({
                line,
                name,
                level: match[1].length,
            })
        }
        return headers
    }

    protected override onDidChangeConfiguration(event: vscode.ConfigurationChangeEvent) {
        super.onDidChangeConfiguration(event)
        if (
            event.affectsConfiguration('julia.useCodeLens') ||
            event.affectsConfiguration('julia.cellCodeLens.run') ||
            event.affectsConfiguration('julia.cellCodeLens.above') ||
            event.affectsConfiguration('julia.cellCodeLens.below') ||
            event.affectsConfiguration('julia.cellCodeLens.debug')
        ) {
            this.updateUseCodeLens()
            this.onDidChangeCellDelimiters.fire()
        }
        if (event.affectsConfiguration('julia.useCellHighlighting')) {
            this.updateUseCellHighlighting()
            this.onDidChangeCellDelimiters.fire()
        }
        if (event.affectsConfiguration('julia.outline.contents.enabled')) {
            this.updateUseOutlineContents()
            this.updateOutlineSymbolProviderRegistration()
        }
    }

    public provideCodeLenses(
        document: vscode.TextDocument,
        // prettier-ignore
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.CodeLens[]> {
        const codeLenses: vscode.CodeLens[] = []
        const editor = vscode.window.activeTextEditor
        if (editor === undefined || editor.document !== document) {
            return codeLenses
        }
        if (!this.useCellHighlighting) {
            this.unhighlight(editor)
        }
        if (!this.useCodeLens) {
            return codeLenses
        }
        const docCells = this.getDocCells(document)
        if (docCells.length <= 1) {
            this.unhighlight(editor)
            return codeLenses
        }
        const selections = [new vscode.Selection(editor.selection.active, editor.selection.active)]
        this.highlight(editor, docCells, selections)

        for (const cell of docCells.slice()) {
            if (cell.codeRange === undefined) {
                continue
            }
            if (this.useCodeLensRun) {
                codeLenses.push(
                    new vscode.CodeLens(cell.cellRange, {
                        title: '$(run) Run',
                        tooltip: 'Execute the cell in the Julia REPL',
                        command: 'language-julia.executeCell',
                        arguments: [cell, docCells],
                    })
                )
            }
            if (this.useCodeLensAbove) {
                codeLenses.push(
                    new vscode.CodeLens(cell.cellRange, {
                        title: '$(run-above) Above',
                        tooltip: 'Execute all cells above in the Julia REPL',
                        command: 'language-julia.executeAboveCells',
                        arguments: [cell, docCells],
                    })
                )
            }
            if (this.useCodeLensBelow) {
                codeLenses.push(
                    new vscode.CodeLens(cell.cellRange, {
                        title: '$(run-below) Below',
                        tooltip: 'Execute this and the cells below in the Julia REPL',
                        command: 'language-julia.executeCurrentAndBelowCells',
                        arguments: [cell, docCells],
                    })
                )
            }
            if (this.useCodeLensDebug) {
                codeLenses.push(
                    new vscode.CodeLens(cell.cellRange, {
                        title: '$(debug-alt) Debug',
                        tooltip: 'Debug the cell in the Julia REPL',
                        command: 'language-julia.debugCell',
                        arguments: [cell, docCells],
                    })
                )
            }
        }
        return codeLenses
    }

    public provideDocumentSymbols(
        document: vscode.TextDocument,
        // prettier-ignore
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.DocumentSymbol[]> {
        if (!this.useOutlineContents) {
            return []
        }
        const headers: JuliaCellHeader[] = this.isJmdDocument(document)
            ? this.getJmdMarkdownHeaders(document)
            : this.getDocCells(document)
                  .map((cell) => cell.header)
                  .filter((header): header is JuliaCellHeader => header !== undefined)
        if (headers.length === 0) {
            return []
        }

        const rootSymbols: vscode.DocumentSymbol[] = []
        const stack: Array<{ level: number; symbol: vscode.DocumentSymbol }> = []
        const lastLine = document.lineCount - 1

        for (let i = 0; i < headers.length; i++) {
            const header = headers[i]
            let endLine = lastLine
            for (let j = i + 1; j < headers.length; j++) {
                if (headers[j].level <= header.level) {
                    endLine = Math.max(header.line, headers[j].line - 1)
                    break
                }
            }

            const headerLine = header.line
            const endChar = document.lineAt(endLine).text.length
            const range = new vscode.Range(headerLine, 0, endLine, endChar)
            const selectionRange = new vscode.Range(headerLine, 0, headerLine, document.lineAt(headerLine).text.length)
            const symbol = new vscode.DocumentSymbol(
                header.name,
                `Markdown H${header.level}`,
                vscode.SymbolKind.Namespace,
                range,
                selectionRange
            )

            while (stack.length > 0 && header.level <= stack[stack.length - 1].level) {
                stack.pop()
            }

            if (stack.length === 0) {
                rootSymbols.push(symbol)
            } else {
                stack[stack.length - 1].symbol.children.push(symbol)
            }

            stack.push({ level: header.level, symbol })
        }

        return rootSymbols
    }

    private onDidChangeTextEditorSelection(event: vscode.TextEditorSelectionChangeEvent) {
        const editor = event.textEditor
        const document = editor.document
        if (!this.isJuliaDocument(document)) {
            return
        }
        const docCells = this.getDocCells(document)
        if (docCells.length <= 1) {
            return
        }
        const selections = [new vscode.Selection(event.selections[0].active, event.selections[0].active)]
        this.highlight(editor, docCells, selections)
    }

    private highlightCells(editor: vscode.TextEditor, docCells: readonly JuliaCell[]) {
        const cellRanges = docCells.map((cell) => cell.cellRange).slice(1)
        editor.setDecorations(this.decoration, cellRanges)
    }

    private highlightCurrentCell(editor: vscode.TextEditor, cellContext: CellContext) {
        const cells = cellContext.current
        if (cells.length !== 1) {
            return
        }
        const cell = cells[0]
        editor.setDecorations(this.currentCellTop, [new vscode.Range(cell.cellRange.start, cell.cellRange.start)])
        editor.setDecorations(this.currentCellBottom, [new vscode.Range(cell.cellRange.end, cell.cellRange.end)])
    }

    private highlight(
        editor: vscode.TextEditor,
        docCells: readonly JuliaCell[],
        selections?: readonly vscode.Selection[]
    ) {
        if (!this.useCellHighlighting) {
            return
        }
        if (this.isJmdDocument(editor.document)) {
            this.highlightCells(editor, docCells)
            return
        }
        if (selections !== undefined) {
            const cellContext = this.getSelectionsCellContext(docCells, selections)
            this.highlightCurrentCell(editor, cellContext)
        }
    }

    private unhighlight(editor: vscode.TextEditor) {
        editor.setDecorations(this.decoration, [])
        editor.setDecorations(this.currentCellTop, [])
        editor.setDecorations(this.currentCellBottom, [])
    }
}
