/** Title of a cell, read from its delimiter line */
export interface JuliaCellHeader {
    /** Document line where this header was found */
    line: number
    /** Title text without the delimiter and the leading `#` marks */
    name: string
    /** Nesting level in the outline, starting from 1 */
    level: number
}

/**
 * Reads the title of a cell from its delimiter line.
 *
 * The level comes from the `#` marks that precede the title:
 * * `## # Title` and `# %% # Title`: the Markdown header after the delimiter (here 1).
 * * `# ## Title`: the Markdown header that is part of the delimiter, as in Literate.jl (here 2).
 * * `## Title` and `# %% Title`: no Markdown header, so the cell is at level 1.
 *
 * Returns undefined when the line is not a delimiter or has no title, such as `##` or `## -----`.
 */
export function parseCellHeader(
    lineText: string,
    line: number,
    cellDelimiters: readonly RegExp[]
): JuliaCellHeader | undefined {
    // Delimiters can overlap (`##` and `##-`): the longest one leaves no part of itself in the title.
    let delimiter: string | undefined
    for (const regex of cellDelimiters) {
        const match = regex.exec(lineText)
        if (match?.index === 0 && (delimiter === undefined || match[0].length > delimiter.length)) {
            delimiter = match[0]
        }
    }
    if (delimiter === undefined) {
        return undefined
    }

    const remainder = lineText.slice(delimiter.length)
    const markdownHeader = /^\s*(#+)\s+(.*)$/.exec(remainder)
    const name = (markdownHeader?.[2] ?? remainder).trim()
    if (!/[\p{L}\p{N}]/u.test(name)) {
        return undefined
    }

    const marks = markdownHeader?.[1] ?? /\s(#+)$/.exec(delimiter)?.[1]
    return { line, name, level: marks?.length ?? 1 }
}
