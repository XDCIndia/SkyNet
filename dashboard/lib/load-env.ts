/**
 * #349: standalone tsx servers (ws-server.ts, ethstats-server.ts, ...) run
 * outside Next.js, so they never get Next's automatic .env.local loading and
 * fail at startup with e.g. "DATABASE_URL environment variable is required".
 *
 * Import this module FIRST (`import './lib/load-env';`) so process.env is
 * populated before any other imported module reads it (lib/logger reads
 * LOG_LEVEL at module load).
 *
 * Precedence mirrors Next.js: real environment > .env.local > .env
 * (dotenv never overrides an already-set variable, so .env.local is loaded
 * first). Missing files are ignored silently.
 */

import path from 'path';
import { config } from 'dotenv';

const root = process.cwd();

config({ path: path.join(root, '.env.local') });
config({ path: path.join(root, '.env') });
