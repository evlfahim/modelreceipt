/** Ambient declarations for the Cursor hook script (plain JS, no types shipped). */
declare module "*/scripts/cursor-hook.mjs" {
  export function cursorEventToEmitPayload(event: unknown): Record<string, unknown> | null;
}