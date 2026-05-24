# S-04 — Command injection via `execSync` in incidents/github route

**CWE-78** OS Command Injection — **P0** — **VERIFIED at file:line**

## Where

`dashboard/app/api/v1/incidents/github/route.ts`:

- Line 174 `execSync(searchCmd, ...)` — shell-string built from
  `incident.fingerprint` (partially node-controlled).
- Line 181 `execSync(viewCmd, ...)` — same.
- Line 216 `execSync(commentCmd, ...)` — body string includes incident data.
- Line 225 `execSync(labelCmd, ...)` — labels from playbook (partially
  user-controlled in the long tail).
- Line 245 `execSync(createCmd, ...)` — title/body include incident data.

The file imports `execSync` from `child_process` (line 3) and uses the
template-literal pattern.

## Why this is a P0

The incident fingerprint is derived from heartbeat input that any registered
node can shape. The dashboard then runs `gh ...` shell commands that
interpolate that string. A crafted fingerprint can break out into shell
syntax and run arbitrary commands as the dashboard user.

## Fix (ADR-005)

Swap `execSync` → `execFile` with the **arg-array form**, which does not
invoke a shell:

```ts
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

const { stdout } = await exec('gh', [
  'issue', 'list',
  '--repo', repo,
  '--search', searchQuery,
  '--json', 'number,title',
  '--limit', '5',
]);
```

Plus an ESLint rule that fails any new `execSync` / `exec` with a template
literal anywhere under `dashboard/app/**`.

## Acceptance criteria

- `grep -nE "execSync|require\\('child_process'\\)" dashboard/app` returns no
  matches.
- The ESLint config bans `execSync` in route handlers.
- A unit test simulates a malicious fingerprint and verifies the underlying
  `gh` invocation receives it as a single argument (not interpolated).
