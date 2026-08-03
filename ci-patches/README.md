# ci-patches

Patches for `.github/workflows/` that **cannot be pushed from this repo's automation**.

## Why these are files instead of commits

The push token in use lacks the GitHub `workflow` scope. A push containing any change
under `.github/workflows/` is rejected **in its entirety** — not just that file — so a
commit touching a workflow takes the whole branch down with it. Keeping the changes as
patch files under `ci-patches/` lets them be reviewed, versioned, and applied by someone
holding a `workflow`-scoped token, without blocking unrelated work.

## Applying them

From the repository root, with a `workflow`-scoped token:

```bash
# check first — every patch here is verified to apply cleanly to main at the
# time it was added, but main moves
for p in ci-patches/*.patch; do git apply --check "$p" || echo "STALE: $p"; done

git apply ci-patches/*.patch
git add .github/workflows/
git commit -m "ci: apply pending workflow patches (#971, #985, #1020)"
```

If a patch has gone stale, regenerate it rather than force-applying: edit
`.github/workflows/` in a scratch worktree, `git diff > ci-patches/NNNN-*.patch`, then
`git checkout --` the workflow file so the change is never committed from here.

## Contents

| patch | issue | what it does |
|---|---|---|
| `0001-ci-yml-pin-actions-permissions-concurrency.patch` | #971 | pins action versions, adds least-privilege `permissions:`, adds `concurrency:` |
| `0002-ci-yml-add-go-and-e2e-jobs.patch` | #971, #985 | adds the Go agent build/test job and the e2e job |
| `0003-pr-scope-yml-pin-permissions-concurrency.patch` | #971 | same hardening for `pr-scope.yml` |
| `0004-ci-yml-fail-closed-readiness-loops.patch` | #1020 | makes both "Wait for dashboard to be ready" loops fail instead of passing silently |

### On 0004 specifically

Both readiness loops looked like this:

```bash
for i in $(seq 1 30); do
  if curl -sf http://localhost:3005/ > /dev/null 2>&1; then
    echo "Dashboard is up."
    break
  fi
  sleep 2
done
```

After 30 failed attempts the loop simply ends, and because the last command succeeded the
step **exits 0**. A dashboard that never started therefore produced a green readiness step,
and the `axe` a11y job and Lighthouse job then ran against a server that was not there —
reporting either a vacuous pass or a failure whose real cause was two steps upstream.

The patch records whether the server actually answered and exits 1 if it did not, emitting
a `::error::` annotation and dumping `server.log` so the real cause is visible in the run
summary rather than needing to be inferred.

Verified: the patched `ci.yml` parses as valid YAML (8 jobs) and the patch applies cleanly
to `main` as of 2026-08-03.
