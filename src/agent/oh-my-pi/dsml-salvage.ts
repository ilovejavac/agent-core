import {createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent} from "@oh-my-pi/pi-ai"
import {looksLikeDsmlLeak, recordDsmlLeak} from "./dsml-diagnostics.ts"

/**
 * Recover DeepSeek tool calls that arrive as text before OMP deletes them.
 *
 * ## The failure
 *
 * A DeepSeek-class model on an OpenAI-compatible host sometimes writes its
 * tool call into `content` instead of the structured `tool_calls` field. The
 * `dsml` stream healer only accepts a complete envelope — `<｜DSML｜tool_calls>`,
 * an `invoke` opener carrying the name, then closed parameters. Field output
 * also shows every degraded spelling: the envelope or opener dropped, the tool
 * name on its own line, a parameter never closed, and the close token spelled
 * with `│` (U+2502) or `◥` (U+25E5) instead of `｜` (U+FF5C).
 *
 * The healer emits no call for those shapes, so the markup stays in `content`.
 * `agent-loop` then strips it (`removeDsmlToolMarkupLeak`), sees a turn with no
 * calls, and answers with the "tool call failed" nudge — the wasted round trip
 * users see. That strip runs *before* `transformAssistantMessage`, so the only
 * place a repair can see the text is the provider stream itself.
 *
 * ## The repair
 *
 * {@link installDsmlStreamSalvage} wraps `agent.streamFn` and repairs the final
 * message just before it settles, so the loop sees a turn that already carries
 * real tool calls. {@link salvageDsmlCalls} is deliberately tolerant about
 * structure and deliberately strict about consequences:
 *
 * - tolerant: missing envelope, missing opener, bare tool-name line, unclosed
 *   parameter, every bar spelling, stacked/misspelled close tokens;
 * - strict: a call is only produced when its name is a tool the request
 *   actually offered, markup quoted in code fences/spans is ignored, and a
 *   message that already has calls is never touched. Anything unclear is left
 *   to OMP instead of guessing a call that would fail dispatch.
 */

/** One tag: `<...>` with no nesting. Longer than 120 chars is prose, not a tag. */
const TAG = /<\s*\/?\s*[^<>]{1,120}>/gu
/** Bars the model substitutes for the template's fullwidth `｜` (U+FF5C). */
const BAR_SPELLINGS = /[｜│◥◤|]/gu
const NAME_ATTRIBUTE = /\bname\s*=\s*"([^"]*)"/iu
const STRING_ATTRIBUTE = /\bstring\s*=\s*"(true|false)"/iu
/** Identifier-only line the model writes instead of an `invoke` opener. */
const BARE_TOOL_NAME = /^[ \t]*([A-Za-z_][\w.-]*)[ \t]*$/u
const STRUCTURAL =
    /^(?:dsml\s+)?(?:tool_calls|calls)\b|▁calls▁begin|▁calls▁end|section▁end|end▁of▁sentence/u
/** Deliberately quoted text: a code fence or inline span, which is never a call. */
const QUOTED = /(```|~~~)[\s\S]*?(?:\1|$)|`[^`\n]*`/gu
/** Guard against a runaway model writing call after call. */
const MAX_CALLS = 32

interface Tag {
    readonly kind: "invoke" | "parameter" | "structural" | "callBegin" | "separator" | "callEnd" | "callCompact"
    readonly closing: boolean
    readonly index: number
    readonly end: number
    readonly name?: string
    readonly stringValue: boolean
}

export interface SalvagedCall {
    readonly name: string
    readonly args: Record<string, unknown>
}

function classify(inner: string): Omit<Tag, "index" | "end"> | undefined {
    const closing = inner.trimStart().startsWith("/")
    // Bars become spaces, so `｜DSML｜invoke` and `◥DSML│invoke` classify alike.
    const body = inner.replace(BAR_SPELLINGS, " ").replace(/\s+/gu, " ").replace(/^\s*\/\s*/u, "").trim().toLowerCase()
    if (!body) return undefined
    const name = NAME_ATTRIBUTE.exec(inner)?.[1]
    const stringValue = (STRING_ATTRIBUTE.exec(inner)?.[1] ?? "true") === "true"
    // DeepSeek V3 chat-template tokens: `<｜tool▁call▁begin｜>name<｜tool▁sep｜>{json}<｜tool▁call▁end｜>`
    if (/^(?:dsml\s+)?tool▁call▁begin/u.test(body)) return {kind: "callBegin", closing: false, stringValue}
    // Compact field spelling: `<｜tool▁call｜>name{"json": "args"}`.
    if (/^(?:dsml\s+)?tool▁call$/u.test(body)) return {kind: "callCompact", closing: false, stringValue}
    if (/^(?:dsml\s+)?tool▁sep/u.test(body)) return {kind: "separator", closing: false, stringValue}
    if (/^(?:dsml\s+)?tool▁call▁end/u.test(body)) return {kind: "callEnd", closing: true, stringValue}
    if (/^(?:dsml\s+)?invoke\b/u.test(body)) return {kind: "invoke", closing, name, stringValue}
    if (/^(?:dsml\s+)?parameter\b/u.test(body)) return {kind: "parameter", closing, name, stringValue}
    if (STRUCTURAL.test(body)) return {kind: "structural", closing, stringValue}
    return undefined
}

function quotedRanges(text: string): Array<[number, number]> {
    return [...text.matchAll(QUOTED)].map(match => [match.index, match.index + match[0].length])
}

function collectTags(text: string): Tag[] {
    const quoted = quotedRanges(text)
    const tags: Tag[] = []
    for (const match of text.matchAll(TAG)) {
        const index = match.index
        if (quoted.some(([from, to]) => index >= from && index < to)) continue
        const classified = classify(match[0].slice(1, -1))
        if (!classified) continue
        tags.push({...classified, index, end: index + match[0].length})
    }
    return tags
}

function toArgumentValue(raw: string, stringValue: boolean): unknown {
    if (stringValue) return raw
    const trimmed = raw.trim()
    try {
        return JSON.parse(trimmed)
    } catch {
        return trimmed
    }
}

export interface SalvageOptions {
    /** Tool names the request offered; a recovered call must be one of them. */
    readonly tools?: readonly string[]
}

/**
 * Tool calls written in `text`, plus the text with their markup removed;
 * `undefined` when the text carries no tool-call markup outside quoted code.
 */
export function salvageDsmlCalls(text: string, options: SalvageOptions = {}): {calls: SalvagedCall[], text: string} | undefined {
    const tags = collectTags(text)
    if (tags.length === 0) return undefined

    // An empty list carries no information; treating it as a whitelist would
    // discard every call and leave the turn blank.
    const allowed = options.tools && options.tools.length > 0 ? new Set(options.tools) : undefined
    const calls: SalvagedCall[] = []
    const consumed: Array<[number, number]> = []
    let start = -1
    let name = ""
    let args: Record<string, unknown> | undefined
    let parameter: {name: string, stringValue: boolean, start: number} | undefined
    let v3: {nameStart: number, argsStart?: number} | undefined

    const endParameter = (end: number): void => {
        if (parameter && args) args[parameter.name] = toArgumentValue(text.slice(parameter.start, end), parameter.stringValue)
        parameter = undefined
    }
    const finish = (end: number): void => {
        endParameter(end)
        if (start === -1) return
        let from = start
        let resolved = name
        if (!resolved) {
            const bare = bareNameBefore(from)
            if (bare) {
                resolved = bare.name
                from = bare.start
            }
        }
        const offered = resolved.length > 0 && (allowed === undefined || allowed.has(resolved))
        if (offered && calls.length < MAX_CALLS) calls.push({name: resolved, args: args ?? {}})
        // The markup is consumed either way: leaving it behind is what makes OMP
        // treat the turn as a leaked call and nudge at all.
        consumed.push([from, Math.max(end, from)])
        start = -1
        args = undefined
        parameter = undefined
        v3 = undefined
    }

    for (const tag of tags) {
        if (tag.kind === "callBegin") {
            finish(tag.index)
            start = tag.index
            name = ""
            args = {}
            v3 = {nameStart: tag.end}
            continue
        }
        if (tag.kind === "separator" && v3) {
            name = text.slice(v3.nameStart, tag.index).trim()
            v3.argsStart = tag.end
            continue
        }
        if (tag.kind === "callEnd") {
            if (v3) {
                const raw = v3.argsStart === undefined ? "" : text.slice(v3.argsStart, tag.index).trim()
                if (raw) args = jsonObject(raw) ?? args
                finish(tag.end)
                continue
            }
            finish(tag.index)
            consumed.push([tag.index, tag.end])
            continue
        }
        if (tag.kind === "callCompact") {
            finish(tag.index)
            const compact = compactCallAt(tag.end)
            if (compact) {
                if ((allowed === undefined || allowed.has(compact.name)) && calls.length < MAX_CALLS) {
                    calls.push({name: compact.name, args: compact.args})
                }
                consumed.push([tag.index, compact.end])
            } else {
                consumed.push([tag.index, tag.end])
            }
            continue
        }
        if (tag.kind === "structural") {
            finish(tag.index)
            consumed.push([tag.index, tag.end])
            continue
        }
        if (tag.kind === "invoke") {
            finish(tag.index)
            if (tag.closing) {
                consumed.push([tag.index, tag.end])
                continue
            }
            start = tag.index
            name = tag.name ?? ""
            args = {}
            continue
        }
        if (!args) {
            if (tag.closing) {
                consumed.push([tag.index, tag.end])
                continue
            }
            // `invoke` opener dropped: the first parameter opens the call.
            start = start === -1 ? tag.index : start
            args = {}
        }
        endParameter(tag.index)
        if (!tag.closing && tag.name) parameter = {name: tag.name, stringValue: tag.stringValue, start: tag.end}
    }
    finish(text.length)

    let remaining = ""
    let cursor = 0
    for (const [from, to] of consumed.sort((left, right) => left[0] - right[0])) {
        if (from > cursor) remaining += text.slice(cursor, from)
        cursor = Math.max(cursor, to)
    }
    remaining += text.slice(cursor)
    return {calls, text: remaining}

    function bareNameBefore(from: number): {name: string, start: number} | undefined {
        const before = text.slice(0, from).trimEnd()
        const lineStart = before.lastIndexOf("\n") + 1
        const candidate = BARE_TOOL_NAME.exec(before.slice(lineStart))?.[1]
        return candidate ? {name: candidate, start: lineStart} : undefined
    }

    /** `<｜tool▁call｜>name{json}`: name and a brace-delimited argument object. */
    function compactCallAt(from: number): {name: string, args: Record<string, unknown>, end: number} | undefined {
        const match = /^\s*([A-Za-z_][\w.-]*)\s*/u.exec(text.slice(from))
        if (!match?.[1]) return undefined
        const name = match[1]
        const after = from + match[0].length
        const parsed = jsonObjectAt(after)
        return {name, args: parsed?.value ?? {}, end: parsed?.end ?? after}
    }

    /** The JSON object starting at/after `from`, with the offset just past it. */
    function jsonObjectAt(from: number): {value: Record<string, unknown>, end: number} | undefined {
        const start = text.indexOf("{", from)
        if (start === -1) return undefined
        let depth = 0
        let inString = false
        let escaped = false
        for (let index = start; index < text.length; index++) {
            const char = text[index]!
            if (inString) {
                if (escaped) escaped = false
                else if (char === "\\") escaped = true
                else if (char === "\"") inString = false
                continue
            }
            if (char === "\"") inString = true
            else if (char === "{") depth++
            else if (char === "}") {
                depth--
                if (depth === 0) {
                    const value = jsonObject(text.slice(start, index + 1))
                    return value ? {value, end: index + 1} : undefined
                }
            }
        }
        return undefined
    }
}

/** A JSON object argument body; `undefined` when the text is not one. */
function jsonObject(raw: string): Record<string, unknown> | undefined {
    try {
        const parsed: unknown = JSON.parse(raw)
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : undefined
    } catch {
        return undefined
    }
}

function newToolCallId(): string {
    const bytes = new Uint8Array(12)
    globalThis.crypto.getRandomValues(bytes)
    return `call_${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`
}

/**
 * Turn salvaged calls into real tool-call blocks on `message`; `false` when the
 * message already carries calls or nothing usable could be recovered.
 */
export function salvageAssistantMessage(message: AssistantMessage, options: SalvageOptions = {}): boolean {
    // A truncated or failed turn has no complete call to recover; dispatching a
    // half-written one would run the wrong thing.
    if (message.stopReason !== "stop") return false
    if (message.content.some(block => block.type === "toolCall")) return false
    const content: AssistantMessage["content"] = []
    let recovered = 0
    for (const block of message.content) {
        if (block.type !== "text") {
            content.push(block)
            continue
        }
        const salvaged = salvageDsmlCalls(block.text, options)
        if (!salvaged || salvaged.calls.length === 0) {
            content.push(block)
            continue
        }
        const rest = salvaged.text.trim()
        if (rest) content.push({...block, text: rest})
        for (const call of salvaged.calls) {
            content.push({type: "toolCall", id: newToolCallId(), name: call.name, arguments: call.args})
            recovered++
        }
    }
    if (recovered === 0) return false
    message.content = content
    message.stopReason = "toolUse"
    return true
}

type SalvageableStream = AsyncIterable<AssistantMessageEvent> & {
    result(): Promise<AssistantMessage>
}

/** The subset of `streamFn`'s inputs this wrapper reads. */
interface StreamFnModel {
    readonly identity?: {readonly class?: string}
    readonly compat?: {readonly streamMarkupHealingPattern?: string}
}

interface StreamFnContext {
    readonly tools?: ReadonlyArray<{readonly name: string}>
}

type SalvageableStreamFn = (model: StreamFnModel, context: StreamFnContext, options: unknown) => SalvageableStream

type MaybeAsync<T> = T | Promise<T>

function speaksDsml(model: StreamFnModel | undefined): boolean {
    return model?.compat?.streamMarkupHealingPattern === "dsml" || model?.identity?.class === "deepseek"
}

/**
 * Wrap the agent's provider stream so a degraded DSML turn is repaired on its
 * way out of the provider, before `agent-loop` strips the markup and concludes
 * the turn had no tool calls. Non-DeepSeek models are passed through untouched.
 */
export function installDsmlStreamSalvage(agent: {streamFn: unknown}): () => void {
    const original = agent.streamFn as (...args: never[]) => MaybeAsync<SalvageableStream>
    const wrapped = (model: StreamFnModel, context: StreamFnContext, options: unknown): MaybeAsync<SalvageableStream> => {
        const inner = original(model as never, context as never, options as never)
        if (!speaksDsml(model)) return inner
        // Only a non-empty list is a whitelist. An empty one would silently
        // discard every recovered call and leave the turn blank.
        const names = context?.tools
            ?.map(tool => tool?.name)
            .filter((name): name is string => typeof name === "string" && name.length > 0)
        const tools = names && names.length > 0 ? names : undefined
        const out = createAssistantMessageEventStream()
        void (async () => {
            try {
                for await (const event of await inner) {
                    if (event.type === "done") {
                        try {
                            recordLeak(event.message, tools)
                            salvageAssistantMessage(event.message, tools ? {tools} : {})
                        } catch {
                            // Salvage is best-effort; the turn still ends normally.
                        }
                    }
                    out.push(event)
                }
                out.end()
            } catch (error) {
                out.fail(error)
            }
        })()
        return out as SalvageableStream
    }
    agent.streamFn = wrapped
    return () => {
        agent.streamFn = original
    }
}

/** Capture the pre-strip text once, so an unmatched shape is diagnosable. */
function recordLeak(message: AssistantMessage, tools: readonly string[] | undefined): void {
    if (message.content.some(block => block.type === "toolCall")) return
    const empty = !message.content.some(block => block.type === "text" && block.text.length > 0)
    const blocks = message.content
        .filter(block => block.type === "text" || block.type === "thinking")
        .map(block => ({type: block.type, text: block.type === "text" ? block.text : block.thinking}))
    if (!empty && !blocks.some(block => looksLikeDsmlLeak(block.text))) return
    recordDsmlLeak({
        model: message.model,
        provider: message.provider,
        stopReason: message.stopReason,
        tools,
        blocks: blocks.map(block => ({type: block.type, text: block.text.slice(0, 20_000)})),
        empty,
    })
}
