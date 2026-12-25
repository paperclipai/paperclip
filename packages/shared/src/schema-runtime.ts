import { z } from "zod";

/**
 * Validate without generated code. Zod otherwise probes for `new Function`
 * support, which a Content-Security-Policy without `'unsafe-eval'` reports as
 * a violation before Zod falls back to this same mode.
 */
export function disableSchemaCodeGeneration(): void {
  z.config({ jitless: true });
}
