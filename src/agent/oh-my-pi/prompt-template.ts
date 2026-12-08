export type PromptTemplateSection = {
    heading: string
    body: string
}

export type PromptTemplateFiller = (template: PromptTemplate) => void

export class PromptTemplate {
    private readonly sections: PromptTemplateSection[] = []

    addSection(heading: string, body: string): this {
        const normalizedHeading = heading.trim()
        if (normalizedHeading.length === 0 || body.trim().length === 0) return this
        this.sections.push({heading: normalizedHeading, body})
        return this
    }

    get isEmpty(): boolean {
        return this.sections.length === 0
    }

    render(userPrompt: string): string {
        if (this.sections.length === 0) return userPrompt
        const renderedSections = this.sections.map(section => `# ${section.heading}\n\n${section.body}`)
        return `${renderedSections.join("\n\n---\n\n")}\n\n---\n\n${userPrompt}`
    }
}

export function renderPromptTemplate(
    userPrompt: string,
    fillers: readonly PromptTemplateFiller[],
): string {
    const template = new PromptTemplate()
    for (const fill of fillers) {
        fill(template)
    }
    return template.render(userPrompt)
}
