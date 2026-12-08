import type {ImageContent, Model} from "@oh-my-pi/pi-ai"
import {webpExclusionForModel} from "@oh-my-pi/pi-coding-agent/utils/image-input"
import {loadImageInput} from "@oh-my-pi/pi-coding-agent/utils/image-loading"
import {tagImageAttachmentSource} from "@oh-my-pi/pi-coding-agent/utils/image-source"
import type {UserAttachment} from "../../model.ts"

export type PrepareOhMyPiAttachmentsOptions = {
    cwd: string
    model?: Pick<Model, "provider" | "api" | "input">
}

const NATIVE_IMAGE_MIMES = new Set([
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/gif",
    "image/webp",
])

export function isNativeImageAttachment(attachment: Pick<UserAttachment, "mime">): boolean {
    const mediaType = attachment.mime.split(";", 1)[0]?.trim().toLowerCase() ?? ""
    return NATIVE_IMAGE_MIMES.has(mediaType)
}

export async function prepareOhMyPiAttachments(
    attachments: readonly UserAttachment[] | undefined,
    options: PrepareOhMyPiAttachmentsOptions,
): Promise<ImageContent[]> {
    if (!attachments?.length || (options.model && !options.model.input.includes("image"))) return []

    const sorted = [...attachments].sort((left, right) => left.index - right.index)
    const excludeWebP = webpExclusionForModel(options.model)
    const images: ImageContent[] = []

    for (const attachment of sorted) {
        if (!isNativeImageAttachment(attachment)) continue
        const loaded = await tryLoadNativeImage(attachment, options.cwd, excludeWebP)
        if (loaded) images.push(loaded)
    }

    return images
}

async function tryLoadNativeImage(
    attachment: UserAttachment,
    cwd: string,
    excludeWebP: true | undefined,
): Promise<ImageContent | undefined> {
    if (!attachment.path.trim()) return undefined
    try {
        const loaded = await loadImageInput({
            path: attachment.path,
            cwd,
            autoResize: false,
            excludeWebP,
        })
        if (!loaded) return undefined
        return tagImageAttachmentSource(
            {type: "image", data: loaded.data, mimeType: loaded.mimeType},
            loaded.resolvedPath,
            "image",
        )
    } catch {
        return undefined
    }
}

