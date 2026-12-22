# apps/web

The public site: a landing page with a waitlist, and a viewer for real judge reports. Next.js (App
Router) as a fully static export. No server code; Netlify serves `apps/web/out`.

```sh
pnpm --filter @epiq/web dev              # http://localhost:3000
pnpm --filter @epiq/web build            # static export to apps/web/out
pnpm --filter @epiq/web export-reports   # refresh src/data/reports.json from .epiq/runs
```

## Deploy

[`netlify.toml`](../../netlify.toml) at the repo root builds this app on every push to `main`. The judge
itself (Docker sandboxes) does not run on Netlify.

## Waitlist

Netlify Forms, no backend. Netlify detects the form from the static copy in
[`public/__forms.html`](public/__forms.html); [`WaitlistForm.tsx`](src/components/WaitlistForm.tsx)
posts the same fields to that file. Keep the two in sync. Submissions appear in the Netlify dashboard
under **Forms**. If form detection is off for the site, turn it on there, then redeploy.

## Report data

`.epiq/` is gitignored, so the site can't read runs directly.
[`scripts/export-reports.ts`](scripts/export-reports.ts) picks one run per verdict type and writes a
whitelisted view (`src/lib/types.ts`) to `src/data/reports.json`, which is committed. It drops
provenance, host details and check steps, scrubs internal hostnames and addresses, and keeps
request/response evidence only for checks that failed, so the public site doesn't publish a problem's
whole hidden exploit suite. It refuses to write if anything host-like survives.
