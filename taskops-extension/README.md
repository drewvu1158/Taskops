# TaskOps extension

The extension uses the same Supabase account and `public.workspaces` table as the website. The table, RLS policies, and `updated_at` trigger from the website storage setup must exist. AI generation still uses the AWS endpoint, which must accept Supabase access tokens.

## Configuration

- `config.js`: existing AWS endpoint and API key. Copy `config.example.js` if missing.
- `supabase-config.js`: copy `supabase-config.example.js` and supply the website's Supabase URL and publishable key. Never use a service-role/secret key.
- Optional `dashboardUrl` selects the website URL for email links; otherwise Supabase uses its configured Site URL. The URL must be allowed in Supabase Authentication > URL Configuration. For local recovery links, run `py -m http.server 3000` from the project root and use `http://localhost:3000/taskops_dashboard.html`.

The local Supabase configuration was copied from the website during this migration. AWS deploys may rewrite `config.js`, but do not replace `supabase-config.js`.

## Firefox testing

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on** and select this directory's `manifest.json`.
3. Open or refresh an ordinary website or the local TaskOps website. Restricted pages such as `about:` pages and the Firefox Add-ons site cannot host the overlay.
4. Open the extensions puzzle menu and click **TaskOps Overlay**. Grant site access if requested. Pin the action if desired.
5. Sign in with your existing Supabase account. Website and extension sessions are separate.

Temporary installation lasts until Firefox restarts. Load it again afterward. Use **Reload** on the debugging page after editing files, then refresh the target webpage. A permanent install in standard Firefox requires a Mozilla-signed package.

The manifest includes Firefox event-page scripts and a Chrome service worker. `worker.js` loads local configuration and background logic in Chrome; Firefox loads the same files via `background.scripts`. No remotely hosted JavaScript is used.

## Chrome testing

Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select this directory. Reload the extension and refresh target webpages after changes.

## Accounts and data

Signup and password reset now use typed email codes in both clients. Configure custom SMTP in Supabase and change both **Confirm sign up** and **Reset password** email templates to contain `{{ .Token }}` with no verification link. Keep Confirm email enabled. This works on Supabase Free. The code forms accept 6–10 numeric digits to support the project's configured OTP length.

Signup verifies `/auth/v1/verify` with type `email` and stores the returned session. Reset verifies with type `recovery`, changes the password through `/auth/v1/user`, and signs out the recovery session. If the password is rejected after code verification, the short-lived recovery session allows retrying without consuming the code again. SMTP credentials belong only in Supabase's dashboard, never extension files. Configure the provider before testing these forms; default link-only emails do not supply a visible code.

Opening the overlay reloads cloud data. New workflows are added to the latest cloud workspace. The dashboard checks for changes when it gains focus and every 10 seconds while visible and idle. Sign in to both with the same account. Reopen the overlay if a step edit or deletion conflicts with a change from another tab. To recover a missing workflow, import the extension backup from the dashboard's Settings.

Cloud errors are displayed. Cached data is available for viewing when a read fails; reopen online before editing. Failed saves retain a separate recovery copy in extension storage. **Download extension backup** exports old Cognito caches and recovery records without tokens. It is a recovery archive: extract the desired record's `tasks` and `profile` into a website backup object before importing. Old data is preserved, not automatically assigned to a new Supabase user.

## Verification

Run `node --test taskops-extension/test/background.test.cjs taskops-extension/test/website-auth.test.cjs` from the project root. These tests mock the browser and HTTP services; also test sign-in, a checkbox save, cloud reload, and AI generation against your real project in Firefox.
