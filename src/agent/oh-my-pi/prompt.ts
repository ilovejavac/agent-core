import {readFile} from "node:fs/promises"
import {resolveConfigPath} from "../config-path.ts"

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
    agentDir?: string,
): Promise<ResolvedPromptOptions | undefined> {
    if (!options) return undefined
    return {
        replace: await resolvePromptSource(options.replace, cwd, agentDir),
        append: await resolvePromptSource(options.append, cwd, agentDir),
    }
}

async function resolvePromptSource(
    source: PromptSource | undefined,
    cwd: string,
    agentDir: string | undefined,
): Promise<string | undefined> {
    if (source === undefined) return undefined
    if (typeof source === "string") return source
    if (!source.path.trim()) throw new Error("提示词文件路径不能为空")
    return (await readFile(await resolveConfigPath(source.path, {agentDir, cwd}), "utf8")).trim()
}

export function composeSystemPrompt(
    defaultPrompt: string[],
    options: ResolvedPromptOptions | undefined,
): string[] {
    const base = options?.replace === undefined ? defaultPrompt : [options.replace]
    return [...base, options?.append]
        .filter((section): section is string => section !== undefined && section.trim().length > 0)
}
