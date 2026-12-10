import {stat} from "node:fs/promises"
import {isAbsolute, resolve} from "node:path"

export type ConfigPathOptions = {
    agentDir?: string
    cwd?: string
}

/**
 * Resolve a configured file or directory path.
 *
 * Absolute paths are used directly. Relative paths are resolved against the
 * agent data directory when it exists, falling back to the session working
 * directory (or process cwd when no session cwd is available).
 */
export async function resolveConfigPath(path: string, options: ConfigPathOptions = {}): Promise<string> {
    if (isAbsolute(path)) return resolve(path)
    if (options.agentDir && await isDirectory(options.agentDir)) {
        return resolve(options.agentDir, path)
    }
    return resolve(options.cwd ?? process.cwd(), path)
}

async function isDirectory(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isDirectory()
    } catch {
        return false
    }
}
