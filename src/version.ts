import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Read from package.json so the version is never hard-coded. Works from src/ and dist/. */
export const GATEWAY_VERSION: string = (require("../package.json") as { version: string }).version;
