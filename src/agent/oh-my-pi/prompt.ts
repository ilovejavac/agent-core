import {readFile} from "node:fs/promises"
import {resolve} from "node:path"

export type PromptSource = string | {path: string}

export type PromptOptions = {
    replace?: PromptSource
    append?: PromptSource
    title?: string
}

export type ResolvedPromptOptions = {
    replace?: string
    append?: string
}

export async function resolvePromptOptions(
    options: PromptOptions | undefined,
    cwd: string,
): Promise<ResolvedPromptOptions | undefined> {
    if (!options) return undefined
    return {
        replace: await resolvePromptSource(options.replace, cwd),
        append: await resolvePromptSource(options.append, cwd),
    }
}

async function resolvePromptSource(source: PromptSource | undefined, cwd: string): Promise<string | undefined> {
    if (source === undefined) return undefined
    if (typeof source === "string") return source
    if (!source.path.trim()) throw new Error("提示词文件路径不能为空")
    return (await readFile(resolve(cwd, source.path), "utf8")).trim()
}

export function composeSystemPrompt(
    defaultPrompt: string[],
    options: ResolvedPromptOptions | undefined,
): string[] {
    const base = options?.replace === undefined ? defaultPrompt : [options.replace]
    return [...base, options?.append]
        .filter((section): section is string => section !== undefined && section.trim().length > 0)
}
