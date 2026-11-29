/**
 * Loads `.env` from the backend root when it exists.
 *
 * Uses Node's built-in loader (20.12+) instead of a dotenv dependency. Missing
 * files are ignored so CI, Vercel and Render keep using injected variables, and
 * variables already present in the environment are not overridden.
 */
import { fileURLToPath } from 'node:url';

try {
  process.loadEnvFile?.(fileURLToPath(new URL('../.env', import.meta.url)));
} catch {
  // No .env file — use the environment as provided.
}
