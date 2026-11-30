export function forkSession(parentContext: any, newSessionId: string): any {
    const childContext = JSON.parse(JSON.stringify(parentContext));
    childContext.sessionId = newSessionId;
    childContext.parentSessionId = parentContext.sessionId;
    return childContext;
}