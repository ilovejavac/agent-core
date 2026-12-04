import type {SubmitRequest, UserOperation} from "../../src/index.ts"

export const submission = (operation: UserOperation): SubmitRequest => ({
    session: "test-session",
    options: {
        cwd: ".",
        setting: {
            revision: 1,
            protocol: "openai-responses",
            model: "test",
            contextWindow: 100,
            maxTokens: 100,
            thinkingLevel: "none",
        },
    },
    credentials: {apiKey: ""},
    operation,
})

export const userInput = (prompt: string, session = "race-session", apiKey = ""): SubmitRequest => ({
    session,
    options: {
        cwd: ".",
        setting: {
            revision: 1,
            protocol: "openai-responses",
            model: "test",
            contextWindow: 100,
            maxTokens: 100,
            thinkingLevel: "none",
        },
    },
    credentials: {apiKey},
    operation: {
        kind: "user-input",
        mode: "aside",
        prompt,
        attachments: [],
        mentions: [],
    },
})
