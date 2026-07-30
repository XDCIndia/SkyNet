/**
 * #884 — typed vitest `provide()`/`inject()` context for the integration
 * tier. Populated once in global-setup.ts (migrated-to-head disposable
 * database, shared by every *.integration.test.ts file) and read back via
 * `inject(...)` from 'vitest' in env-setup.ts and any test that needs the raw
 * connection details directly (most tests just go through `@/lib/db`, which
 * picks up DATABASE_URL from process.env — see env-setup.ts).
 */
declare module 'vitest' {
  export interface ProvidedContext {
    itestDatabaseUrl: string;
    itestDatabaseName: string;
    itestApiKey: string;
  }
}

export {};
