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
 *   parameter, `<arg>`/`<arg_value>` blocks, every bar spelling, stacked or
 *   misspelled close tokens, and a bare `name{json}` call left in the text;
 * - strict: a recovered call must name a tool the request offered and its
 *   arguments must not contradict that tool's schema, markup quoted in code
 *   fences/spans is ignored, and an existing call is never duplicated.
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
/** Text allowed after a bare `name{json}` call on the same line. */
const BARE_CALL_TAIL =
    /^(?:\s|<\/?[^\s<>]{0,40}?(?:DSML[^<>]*|[▁_ ]*calls?[▁_ ]*end)[｜|]?>)*$/iu
/** Guard against a runaway model writing call after call. */
const MAX_CALLS = 32

interface Tag {
    readonly kind:
        | "invoke"
        | "parameter"
        | "structural"
        | "callBegin"
        | "separator"
        | "callEnd"
        | "callCompact"
        | "argument"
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

export interface SalvageTool {
    readonly name: string
    /** JSON Schema for the tool's arguments, when the caller has one. */
    readonly parameters?: unknown
}

function classify(inner: string): Omit<Tag, "index" | "end"> | undefined {
    const closing = inner.trimStart().startsWith("/")
    // Bars become spaces, so `｜DSML｜invoke` and `◥DSML│invoke` classify alike.
    const body = inner.replace(BAR_SPELLINGS, " ").replace(/\s+/gu, " ").replace(/^\s*\/\s*/u, "").trim().toLowerCase()
    if (!body) return undefined
    const name = NAME_ATTRIBUTE.exec(inner)?.[1]
    const stringValue = (STRING_ATTRIBUTE.exec(inner)?.[1] ?? "true") === "true"
    // Envelope tokens, singular and plural, with `▁` or `_` separators.
    if (/^(?:dsml\s+)?tool[▁_]calls(?:[▁_]begin)?$/u.test(body)) return {kind: "structural", closing, stringValue}
    if (/^(?:dsml\s+)?tool[▁_]calls[▁_]end$/u.test(body)) return {kind: "structural", closing: true, stringValue}
    if (/^(?:dsml\s+)?calls$/u.test(body)) return {kind: "structural", closing, stringValue}
    if (/^(?:dsml\s+)?tool$/u.test(body)) return {kind: "structural", closing, stringValue}
    // DeepSeek V3 chat-template tokens: `<｜tool▁call▁begin｜>name<｜tool▁sep｜>{json}<｜tool▁call▁end｜>`
    if (/^(?:dsml\s+)?tool[▁_]call[▁_]begin$/u.test(body)) return {kind: "callBegin", closing: false, stringValue}
    // Compact field spelling: `<｜tool▁call｜>name{"json": "args"}`.
    if (/^(?:dsml\s+)?tool[▁_]call$/u.test(body)) return {kind: "callCompact", closing: false, stringValue}
    if (/^(?:dsml\s+)?tool[▁_]sep/u.test(body)) return {kind: "separator", closing: false, stringValue}
    if (/^(?:dsml\s+)?tool[▁_]call[▁_]end/u.test(body)) return {kind: "callEnd", closing: true, stringValue}
    // XML-ish argument blocks seen in degraded output:
    // `<｜tool▁call>write<arg>{...}</arg><arg>{...}</arg></tool>`.
    if (/^(?:dsml\s+)?(?:arg|arg[▁_]value|argument|arguments?)$/u.test(body)) {
        return {kind: "argument", closing, stringValue}
    }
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
    /**
     * Tools the request offered. A recovered call must name one of them; an
     * empty list is treated as "unknown" rather than a whitelist that rejects
     * every call. Passing schemas lets a degraded `<arg>` block choose the
     * right tool when the model wrote the name only once.
     */
    readonly tools?: readonly (string | SalvageTool)[]
}

/**
 * Tool calls written in `text`, plus the text with their markup removed;
 * `undefined` when the text carries no tool-call markup outside quoted code.
 */
export function salvageDsmlCalls(text: string, options: SalvageOptions = {}): {calls: SalvagedCall[], text: string} | undefined {
    const tags = collectTags(text)
    const specs = (options.tools ?? [])
        .map(tool => typeof tool === "string" ? {name: tool} : tool)
        .filter((tool): tool is SalvageTool => typeof tool?.name === "string" && tool.name.length > 0)
    // An empty list carries no information; treating it as a whitelist would
    // discard every call and leave the turn blank.
    const allowed = specs.length > 0 ? new Set(specs.map(tool => tool.name)) : undefined
    const specByName = new Map(specs.map(tool => [tool.name, tool]))
    const calls: SalvagedCall[] = []
    const consumed: Array<[number, number]> = []
    let start = -1
    let name = ""
    let args: Record<string, unknown> | undefined
    let parameter: {name: string, stringValue: boolean, start: number} | undefined
    let v3: {nameStart: number, argsStart?: number} | undefined
    let lastName = ""
    let skipUntil = -1

    const offered = (candidate: string): boolean =>
        candidate.length > 0 && (allowed === undefined || allowed.has(candidate))

    /**
     * Pick the tool a degraded call belongs to. The model sometimes writes the
     * name once and then emits several full argument objects; the first keeps
     * the explicit name, later ones are matched by schema, then by the common
     * `command`/`path` shapes. Never invent a name that was not offered.
     */
    const resolveName = (preferred: string, value: Record<string, unknown>): string => {
        // An explicit name the request never offered is a hallucination, not a
        // degraded spelling of some other tool. Do not reinterpret it.
        if (preferred && !offered(preferred)) return ""
        if (offered(preferred)) {
            const verdict = schemaVerdict(specByName.get(preferred)?.parameters, value)
            if (verdict === true) return preferred
            if (verdict === undefined) {
                const guessed = guessToolName(value)
                if (guessed && guessed !== preferred && offered(guessed) && specs.length > 0) return guessed
                return preferred
            }
            // The schema says these arguments do not belong to `preferred`.
        }
        const candidates = specs.filter(tool => offered(tool.name) && schemaVerdict(tool.parameters, value) === true)
        if (candidates.length === 1) return candidates[0]!.name
        if (candidates.length > 1) {
            const guessed = guessToolName(value)
            const match = candidates.find(tool => tool.name === guessed)
            if (match) return match.name
            const preferredCandidate = candidates.find(tool => tool.name === preferred)
            if (preferredCandidate) return preferredCandidate.name
        }
        const guessed = guessToolName(value)
        if (guessed && offered(guessed) && schemaVerdict(specByName.get(guessed)?.parameters, value) !== false) {
            return guessed
        }
        return ""
    }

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
        const finalName = resolveName(resolved, args ?? {})
        if (finalName && calls.length < MAX_CALLS) {
            calls.push({name: finalName, args: args ?? {}})
            lastName = finalName
        }
        // The markup is consumed either way: leaving it behind is what makes OMP
        // treat the turn as a leaked call and nudge at all.
        consumed.push([from, Math.max(end, from)])
        start = -1
        name = ""
        args = undefined
        parameter = undefined
        v3 = undefined
    }

    for (const tag of tags) {
        if (tag.index < skipUntil) continue
        if (tag.kind === "argument") {
            if (tag.closing) {
                consumed.push([tag.index, tag.end])
                continue
            }
            endParameter(tag.index)
            const parsed = jsonObjectStartingAt(text, tag.end)
            if (!parsed) {
                consumed.push([tag.index, tag.end])
                continue
            }
            let from = tag.index
            let preferred = name || lastName
            if (start !== -1 && args && Object.keys(args).length === 0) {
                // `<｜DSML｜invoke name="...">` directly followed by `<arg>`.
                from = start
            } else if (start !== -1) {
                finish(tag.index)
                preferred = lastName
            } else if (!preferred) {
                const bare = bareNameBefore(tag.index)
                if (bare) {
                    preferred = bare.name
                    from = bare.start
                }
            }
            const finalName = resolveName(preferred, parsed.value)
            let end = parsed.end
            // Consume the matching close tag when it follows the JSON directly.
            const close = /^\s*<\s*\/\s*arg(?:[▁_]value|uments?)?\s*>/iu.exec(text.slice(end))
            if (close) end += close[0].length
            if (finalName && calls.length < MAX_CALLS) {
                calls.push({name: finalName, args: parsed.value})
                lastName = finalName
            }
            consumed.push([from, Math.max(end, from)])
            skipUntil = end
            start = -1
            name = ""
            args = undefined
            parameter = undefined
            v3 = undefined
            continue
        }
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
                if (compact.hasArgs) {
                    const finalName = resolveName(compact.name, compact.args)
                    if (finalName && calls.length < MAX_CALLS) {
                        calls.push({name: finalName, args: compact.args})
                        lastName = finalName
                    }
                } else {
                    // `<｜tool▁call>name<arg>...` — the name belongs to the
                    // argument block that follows.
                    lastName = compact.name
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

    const bare = salvageBareCalls(remaining)
    if (bare.calls.length > 0) {
        for (const call of bare.calls) {
            if (calls.length >= MAX_CALLS) break
            if (!calls.some(existing => sameCall(existing, call))) calls.push(call)
        }
        remaining = bare.text
    }
    if (calls.length === 0 && tags.length === 0 && consumed.length === 0) return undefined
    return {calls, text: remaining}

    function bareNameBefore(from: number): {name: string, start: number} | undefined {
        const before = text.slice(0, from).trimEnd()
        const lineStart = before.lastIndexOf("\n") + 1
        const candidate = BARE_TOOL_NAME.exec(before.slice(lineStart))?.[1]
        return candidate ? {name: candidate, start: lineStart} : undefined
    }

    /** `<｜tool▁call｜>name{json}`: name and a brace-delimited argument object. */
    function compactCallAt(from: number): {
        name: string,
        args: Record<string, unknown>,
        end: number,
        hasArgs: boolean,
    } | undefined {
        const match = /^\s*([A-Za-z_][\w.-]*)\s*/u.exec(text.slice(from))
        if (!match?.[1]) return undefined
        const name = match[1]
        const after = from + match[0].length
        if (!/^\s*\{/u.test(text.slice(after))) return {name, args: {}, end: after, hasArgs: false}
        const parsed = jsonObjectStartingAt(text, after)
        return parsed
            ? {name, args: parsed.value, end: parsed.end, hasArgs: true}
            : {name, args: {}, end: after, hasArgs: false}
    }

    /** The JSON object starting at/after `from`, with the offset just past it. */
    function jsonObjectStartingAt(source: string, from: number): {value: Record<string, unknown>, end: number} | undefined {
        let start = from
        while (start < source.length && /\s/u.test(source[start]!)) start++
        if (source[start] !== "{") return undefined
        let depth = 0
        let inString = false
        let escaped = false
        for (let index = start; index < source.length; index++) {
            const char = source[index]!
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
                    const value = jsonObject(source.slice(start, index + 1))
                    return value ? {value, end: index + 1} : undefined
                }
            }
        }
        return undefined
    }

    /**
     * A healed turn can leave a second call as bare `name{json}` text after the
     * structured call. Recover it only when the name was offered, the line is
     * exactly the call, and the JSON matches the tool's schema.
     */
    function salvageBareCalls(source: string): {calls: SalvagedCall[], text: string} {
        if (!allowed) return {calls: [], text: source}
        const quoted = quotedRanges(source)
        const ranges: Array<[number, number]> = []
        const found: SalvagedCall[] = []
        for (const match of source.matchAll(/^[ \t]*([A-Za-z_][\w.-]*)[ \t]*(?=\{)/gmu)) {
            const index = match.index
            if (quoted.some(([from, to]) => index >= from && index < to)) continue
            const candidate = match[1]!
            if (!allowed.has(candidate)) continue
            const parsed = jsonObjectStartingAt(source, index + match[0].length)
            if (!parsed) continue
            const lineEnd = source.indexOf("\n", parsed.end)
            const tail = source.slice(parsed.end, lineEnd === -1 ? source.length : lineEnd)
            if (!BARE_CALL_TAIL.test(tail)) continue
            const finalName = resolveName(candidate, parsed.value)
            if (!finalName) continue
            const call = {name: finalName, args: parsed.value}
            if (found.some(existing => sameCall(existing, call))) continue
            found.push(call)
            ranges.push([index, parsed.end])
            if (found.length >= MAX_CALLS) break
        }
        if (found.length === 0) return {calls: [], text: source}
        let out = ""
        let cursor = 0
        for (const [from, to] of ranges.sort((left, right) => left[0] - right[0])) {
            if (from > cursor) out += source.slice(cursor, from)
            cursor = Math.max(cursor, to)
        }
        out += source.slice(cursor)
        return {calls: found, text: out}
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

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Whether `args` satisfies the tool schema's object shape; `undefined` if unknown. */
function schemaVerdict(schema: unknown, args: Record<string, unknown>): boolean | undefined {
    if (!isRecord(schema)) return undefined
    const properties = isRecord(schema.properties) ? schema.properties : undefined
    if (!properties) return undefined
    const required = Array.isArray(schema.required)
        ? schema.required.filter((key): key is string => typeof key === "string")
        : []
    if (!required.every(key => key in args)) return false
    const keys = Object.keys(args)
    if (schema.additionalProperties === false && keys.some(key => !(key in properties))) return false
    if (keys.length > 0 && keys.every(key => !(key in properties)) && schema.additionalProperties !== true) return false
    for (const key of keys) {
        const property = properties[key]
        if (!isRecord(property)) continue
        const type = property.type
        if (typeof type === "string" && !matchesSchemaType(type, args[key])) return false
        if (Array.isArray(type) && !type.some(entry => typeof entry === "string" && matchesSchemaType(entry, args[key]))) {
            return false
        }
    }
    return true
}

function matchesSchemaType(type: string, value: unknown): boolean {
    switch (type) {
        case "string": return typeof value === "string"
        case "number": return typeof value === "number" && Number.isFinite(value)
        case "integer": return typeof value === "number" && Number.isInteger(value)
        case "boolean": return typeof value === "boolean"
        case "object": return isRecord(value)
        case "array": return Array.isArray(value)
        case "null": return value === null
        default: return true
    }
}

/** Common argument shapes used when the caller did not pass tool schemas. */
function guessToolName(args: Record<string, unknown>): string | undefined {
    const keys = Object.keys(args)
    if ("command" in args) return "bash"
    if ("path" in args && ("content" in args || "file_text" in args)) return "write"
    if ("path" in args && ("old_string" in args || "old_str" in args || "oldText" in args)) return "edit"
    if ("path" in args && keys.length === 1) return "read"
    if ("pattern" in args) return "grep"
    return undefined
}

function stableValue(value: unknown): string {
    if (value === undefined) return "undefined"
    if (value === null || typeof value !== "object") {
        try {
            return JSON.stringify(value) ?? String(value)
        } catch {
            return String(value)
        }
    }
    if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableValue(record[key])}`).join(",")}}`
}

function sameCall(left: SalvagedCall, right: SalvagedCall): boolean {
    return left.name === right.name && stableValue(left.args) === stableValue(right.args)
}

function callSignature(name: string, args: unknown): string {
    return `${name}\u0000${stableValue(args)}`
}

function newToolCallId(): string {
    const bytes = new Uint8Array(12)
    globalThis.crypto.getRandomValues(bytes)
    return `call_${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`
}

/**
 * Turn salvaged calls into real tool-call blocks on `message`; `false` when
 * nothing new could be recovered. A message that already carries calls may be
 * extended, but a recovered call identical to an existing one is dropped.
 */
export function salvageAssistantMessage(message: AssistantMessage, options: SalvageOptions = {}): boolean {
    // A truncated or failed turn has no complete call to recover; dispatching a
    // half-written one would run the wrong thing.
    if (message.stopReason !== "stop" && message.stopReason !== "toolUse") return false
    const existing = new Set<string>()
    for (const block of message.content) {
        if (block.type === "toolCall") existing.add(callSignature(block.name, block.arguments))
    }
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
        const fresh = salvaged.calls.filter(call => {
            const signature = callSignature(call.name, call.args)
            if (existing.has(signature)) return false
            existing.add(signature)
            return true
        })
        if (fresh.length === 0) {
            content.push(block)
            continue
        }
        const rest = salvaged.text.trim()
        if (rest) content.push({...block, text: rest})
        for (const call of fresh) {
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
    readonly tools?: ReadonlyArray<{readonly name: string, readonly parameters?: unknown}>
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
        const specs = context?.tools
            ?.filter(tool => typeof tool?.name === "string" && tool.name.length > 0)
            .map(tool => ({name: tool.name, parameters: tool.parameters}))
        const tools = specs && specs.length > 0 ? specs : undefined
        const out = createAssistantMessageEventStream()
        void (async () => {
            try {
                for await (const event of await inner) {
                    if (event.type === "done") {
                        try {
                            recordLeak(event.message, tools?.map(tool => tool.name))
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
