/**
 * Adapter ids this build can run. A route may only use these ids, and the
 * ops CLI only queues tasks whose route uses them. Add an id here when its
 * adapter is implemented (Gemini and Arena are not yet; see open items).
 */
export const KNOWN_ADAPTER_IDS: readonly string[] = ['chatgpt'];
