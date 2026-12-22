import type { Context } from "hono";
import type { z } from "zod";
import { badRequest } from "./errors.js";
import { resolveDate } from "./time.js";

const CODES: Record<string, string> = { after: "INVALID_TIME", date: "INVALID_DATE", limit: "INVALID_LIMIT", direction: "INVALID_DIRECTION" };

/**
 * The hook for every `zValidator`, so invalid input gets our error shape: `zValidator("query", schema, validationHook)`.
 * The code names the first bad parameter (INVALID_TIME, INVALID_DATE, INVALID_LIMIT, INVALID_DIRECTION), else INVALID_REQUEST.
 */
export const validationHook = (result: { success: boolean; error?: unknown }, c: Context) => {
  if (!result.success) {
    const issues = (result.error as z.ZodError).issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    const { path = "", message = "Invalid request." } = issues[0] ?? {};
    const code = CODES[path] ?? "INVALID_REQUEST";
    return c.json({ error: { code, message: message.includes(path) ? message : `${path}: ${message}`, details: { issues } } }, 400);
  }
};

/** `resolveDate` for request parameters: a bad date is a 400, not a 500. */
export function dateParam(input: string | undefined, now: number): string {
  try {
    return resolveDate(input, now);
  } catch (e) {
    throw badRequest("INVALID_DATE", (e as Error).message);
  }
}
