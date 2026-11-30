export class SessionPreparation {
    prepare(systemPrompt: string, history: any[]): any {
        const messages = [{ role: 'system', content: systemPrompt }, ...history];
        return { messages, timestamp: Date.now() };
    }
}