import { z } from "zod";

/** The name of an environment variable that holds a secret, so the support file never holds one. */
export const envName = z.string().regex(/^[A-Z][A-Z0-9_]*$/, "an environment variable name, not the secret itself");
