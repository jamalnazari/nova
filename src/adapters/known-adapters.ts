/**
 * Adapter ids this build can run. A route may only use these ids, and the
 * ops CLI only queues tasks whose route uses them. Each id here has an adapter
 * class in src/adapters/<id>/.
 */
export const KNOWN_ADAPTER_IDS: readonly string[] = [
  'chatgpt',
  'gemini',
  'arena',
  'telegram-web',
  'rubika-web',
  'eitaa-web',
];
