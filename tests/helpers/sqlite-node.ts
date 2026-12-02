/**
 * Loads node:sqlite without a static `node:sqlite` import: vitest's
 * Vite transform cannot resolve that specifier, while a CJS require
 * through createRequire reaches Node's native module directly.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
