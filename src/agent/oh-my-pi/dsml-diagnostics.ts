import {appendFileSync, mkdirSync, renameSync, statSync} from "node:fs"
import {join} from "node:path"
import {tmpdir} from "node:os"

/**
 * Temporary capture of the raw assistant text behind a DSML leak.
 *
 * The repair only sees the shape it was written for, and a miss is silent: omp
 * strips the markup, the turn looks empty, and the text is gone from the
 * session log. Recording the pre-strip message is the only way to learn which
 * degraded spelling the model actually emits. Remove this once the parser
 * covers the shapes seen in the field.
 */

const DIRECTORY = join(tmpdir(), "agent-core-dsml")
const FILE = join(DIRECTORY, "leaks.jsonl")
const LIMIT_BYTES = 512 * 1024

export interface DsmlLeakRecord {
    readonly model?: string
    readonly provider?: string
    readonly stopReason?: string
    readonly tools?: readonly string[]
    readonly blocks: ReadonlyArray<{type: string, text?: string}>
    /** The turn carried no text and no call at all. */
    readonly empty?: boolean
}

/** Append one leak record; never throws, never blocks the turn. */
export function recordDsmlLeak(record: DsmlLeakRecord): void {
    try {
        mkdirSync(DIRECTORY, {recursive: true})
        try {
            if (statSync(FILE).size > LIMIT_BYTES) renameSync(FILE, `${FILE}.1`)
        } catch {
            // No log yet.
        }
        appendFileSync(FILE, `${JSON.stringify({at: new Date().toISOString(), ...record})}\n`, "utf8")
    } catch {
        // Diagnostics must never affect the turn.
    }
}

/** Whether `text` looks like leaked DSML/template markup worth recording. */
export function looksLikeDsmlLeak(text: string): boolean {
    return text.includes("DSML") || text.includes("▁call") || text.includes("▁calls")
}
