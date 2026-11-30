# Research: how a RetroBB plugin route reaches the live forum

Ticket: [#4](https://github.com/techwiz18/techwiz-dad-hub/issues/4). Read-only
research against `techwiz18/retrobb` (`main` = `34ab535`, `live` = `37c1485`)
and this hub worktree's `workers/forum-proxy.js` (branch `main`).

Target shape: `RetroBB` posts `POST https://techwiz.dad/forum/release-hook`
with a shared secret; a plugin calls `Topic::create()` as TechWiz18 in forum
`f2` (RetroBB) or `f7` (OpenCredits).

## 1. How a plugin is enabled on the live board

There are two distinct steps: **deploy the files**, then **click enable**.

- A plugin is a directory under `plugins/` containing `plugin.json` and
  `bootstrap.php`. The manifest `id` must equal the folder name, and
  `bootstrap.php` must exist (`core/Plugins.php:36-75`; id/folder check at
  `64-69`, bootstrap check at `70-73`).
- Every request calls `Plugins::load()` before routing
  (`public/index.php:121`). It loads only directories that are both valid and
  enabled (`core/Plugins.php:171-191`). An invalid or disabled plugin's
  `routes` hook never runs, so its route simply does not exist (404).
- Enabled state is the `plugins` table (`migrations/001_init.sql:59-62`),
  read by `Plugins::states()` (`core/Plugins.php:89-102`) and
  `Plugins::isEnabled()` (`117-123`). Once the one-time
  `plugins_backfill_done` marker exists, a directory with no row is
  **disabled** (`117-121`). `bin/migrate.php:54-57` writes that marker via
  `Plugins::backfill()` (`core/Plugins.php:154-169`), which only inserted rows
  for directories present when it ran. A newly deployed plugin therefore
  stages off.
- Enabling is an AdminCP click, not a deploy: `POST /admin/plugin/{name}`
  (`public/index.php:237`) → `PluginsAdminController::pluginToggle`
  (`controllers/Admin/PluginsAdminController.php:42-69`), super-admin only
  plus CSRF, atomic flip in `Plugins::toggle()` (`core/Plugins.php:135-148`),
  and it fires the `plugin_enabled` hook. The Plugins page is
  `GET /admin/plugins` (`public/index.php:236`).
- Deploying files is the `live` branch flow: push `live`, then cPanel
  **Update from Remote → Deploy**. The cPanel task archives `plugins` from
  `HEAD` into the docroot (`live:.cpanel.yml:13-16`), so a plugin merged to
  `live` lands on disk; it still needs the AdminCP enable click.
- Migrations are only needed if the plugin owns tables. Plugin migrations
  live in `plugins/<name>/migrations/*.sql`, are tracked in
  `plugin_migrations`, and run for every valid plugin directory — even a
  disabled one — during `bin/migrate.php` (`bin/migrate.php:59-87`). On live
  that is AdminCP → Run database updates
  (`controllers/Admin/MaintenanceAdminController.php:486-507`). The minimal
  release-hook needs no table and therefore no migration.

**Answer: enabling is a click (super-admin), but the code only exists after a
deploy. Two operator actions, in that order.**

## 2. Where the shared secret can live, and rotation

### Primary: `config.php` + `config_value()`

`config.php` is a plain PHP array required at boot
(`public/index.php:110`) and read by `config_value()`
(`core/helpers.php:138-150`). It accepts any key:

```php
'release_hook_secret' => '<random 32 bytes, hex>',
'release_hook_user'   => 'TechWiz18',
```

A plugin reads it with `config_value('release_hook_secret', '')`. Unknown keys
are inert to core: `config_value()` just indexes the array.

`config.php` is gitignored and explicitly excluded from the cPanel deploy
(`live:.cpanel.yml:16`, `DEPLOY.md` "Never commit here"), so adding a key
cannot leak into git and a deploy never overwrites it.

**Rotation without a redeploy:** edit
`/home/taylerseye/forum.techwiz.dad/config.php` in cPanel File Manager (the
docroot named at `live:.cpanel.yml:15`) and change the value. The next PHP
request re-reads the file; `config_value()`'s static cache is per-request only
(`core/helpers.php:140-149`). Caveats:

- If the host runs opcache with `opcache.validate_timestamps=0`, the compiled
  `config.php` is stale until PHP is restarted; the default (validate on,
  ~2 s revalidate) picks the edit up by itself. Verify before relying on it.
- To rotate with no failed window, accept two values in the plugin: current
  `release_hook_secret` and `release_hook_secret_prev`, both via
  `hash_equals`.

### Secondary: `settings` / `plugin_setting()`

`plugin_setting('release-hook', 'secret')` reads the `settings` row
`release-hook.secret` (`core/helpers.php:70-73`), and unknown keys pass
through `Settings::coerce()` untouched (`core/Settings.php:85-90`). It is
rotatable with SQL or a plugin-built admin form, but **no stock AdminCP page
can write it**: settings forms only write the page's `DEFS` keys
(`core/Settings.php:61-64`). That means raw SQL (cPanel phpMyAdmin) or extra
plugin code. Use `config.php` unless a UI is wanted.

### Do not reuse the proxy credential

`X-Hub-Worker` carries `HUB_PROXY_SECRET` and the Worker adds it to **every**
request, including anonymous visitors (`workers/forum-proxy.js:46-51`). It
authenticates the Worker to the origin, not the caller to the plugin. The
release hook needs its own header and secret.

## 3. Does the Worker forward the POST body and custom headers?

Yes, effectively unchanged, with three deliberate overwrites.

`workers/forum-proxy.js` (on `main`):

- `/forum/<rest>` → `/<rest>`, `/forum` → `/` (`29-34`);
- copies every client header (`const fwdHeaders = new Headers(req.headers)`,
  `48`);
- overwrites `X-Forwarded-Host` with the public host, `X-Forwarded-Proto`,
  and `X-Hub-Worker` with the proxy secret (`49-51`, comment at `46-47`);
- forwards the method (`54`), the body as a stream (`body: req.body`, `56`),
  and `redirect: 'manual'` (`57`).

So a custom header such as `X-Release-Secret` and a JSON POST body arrive at
the origin intact, provided the header is not one of those three. The caller
cannot spoof `X-Hub-Worker` (it is overwritten), but also cannot rely on it
for authentication (see above).

The Worker only owns `techwiz.dad/forum/*` (`wrangler.toml:5-7`). A request to
`forum.techwiz.dad/release-hook` bypasses the Worker and hits the origin
directly — which then fails the canonical-host check (section 6).

Cloudflare limits that could matter:

- Incoming request body: 100 MB on Free/Pro, 200 MB Business, up to 5 GB
  Enterprise; total request headers 128 KB
  (<https://developers.cloudflare.com/workers/platform/limits/>, "Request and
  response limits"). A release announcement is orders of magnitude smaller;
  PHP's `post_max_size` is the tighter limit.
- Free-plan CPU is 10 ms per request, irrelevant for a streaming proxy.
- The Worker streams the body rather than buffering it, so a large body is
  not held in the 128 MB isolate.

## 4. CSRF on a plugin POST route

A plugin POST route **bypasses CSRF by default**. The dispatch path never
checks a token:

- `public/index.php:317` calls `Hooks::do_action('routes', $r)`, then
  `319` calls `$r->dispatch(...)`.
- `Router::dispatch()` matches method + regex and invokes the handler
  (`core/Router.php:40-82`); there is no CSRF call in the Router.
- CSRF is opt-in inside each handler: core controllers call
  `Guard::csrf()` themselves (`core/Guard.php:126-148`), which verifies a
  session token (`core/Csrf.php:22-30`).
- The security docs say the same: plugin routes run after the core table and
  "the plugin owns its route's authorization"
  (`docs/security/route-matrix.md:184-186`).

A machine caller cannot pass session CSRF anyway: `Csrf::verify()` fails
closed when there is no session (`core/Csrf.php:22-30`). Authenticate with a
dedicated shared secret in a header and a constant-time compare:

```php
$secret = (string) config_value('release_hook_secret', '');
$sent   = (string) ($_SERVER['HTTP_X_RELEASE_SECRET'] ?? '');
if ($secret === '' || !hash_equals($secret, $sent)) {
    http_response_code(403);
    echo '{"ok":false,"error":"forbidden"}';
    return;
}
```

Do not put the secret in the query string (it lands in access logs). Return a
small JSON error, not `Guard::forbidden()`, because the shared guard renders
the HTML 403 page (`core/Guard.php:94-99`).

## 5. Minimal plugin skeleton

Register the route **bare** (`/release-hook`), not `/forum/release-hook`.
`Router::dispatch()` tries the base-stripped path first
(`core/Router.php:31-38, 40-61`), so through the Worker the path is already
`/release-hook`; on a direct origin hit it strips `/forum` to
`/release-hook`; on a normal install `base_path` is empty and the bare path
matches. Core routes are registered before the plugin's `routes` hook and win
collisions (`public/index.php:313-317`).

`plugins/release-hook/plugin.json`:

```json
{
  "id": "release-hook",
  "name": "release-hook",
  "version": "0.1.0",
  "description": "Authenticated endpoint for release announcements.",
  "author": "techwiz.dad"
}
```

`plugins/release-hook/bootstrap.php`:

```php
<?php
declare(strict_types=1);

use RetroBB\Core\Hooks;
use RetroBB\Core\Slug;
use RetroBB\Models\Topic;
use RetroBB\Models\User;

Hooks::add_action('routes', static function ($r): void {
    $r->post('#^/release-hook$#', static function (): void {
        header('Content-Type: application/json; charset=utf-8');

        $secret = (string) config_value('release_hook_secret', '');
        $sent   = (string) ($_SERVER['HTTP_X_RELEASE_SECRET'] ?? '');
        if ($secret === '' || !hash_equals($secret, $sent)) {
            http_response_code(403);
            echo '{"ok":false,"error":"forbidden"}';
            return;
        }

        $in = json_decode((string) file_get_contents('php://input'), true);
        $project = is_array($in) ? (string) ($in['project'] ?? '') : '';
        $forumId = ['retrobb' => 2, 'open-credits' => 7][$project] ?? 0;
        $title = is_array($in) ? trim((string) ($in['title'] ?? '')) : '';
        $body  = is_array($in) ? trim((string) ($in['body'] ?? '')) : '';
        if ($forumId === 0 || $title === '' || $body === '') {
            http_response_code(422);
            echo '{"ok":false,"error":"project, title and body are required"}';
            return;
        }

        $user = User::findByUsername((string) config_value('release_hook_user', 'TechWiz18'));
        if ($user === null) {
            http_response_code(500);
            echo '{"ok":false,"error":"poster account missing"}';
            return;
        }

        $created = Topic::create($forumId, (int) $user['id'], $title, $body);
        if (empty($created['ok'])) {
            http_response_code(409);
            echo json_encode(['ok' => false, 'error' => (string) ($created['error'] ?? 'create failed')]);
            return;
        }

        echo json_encode([
            'ok' => true,
            'topic_id' => (int) $created['topic']['id'],
            'url' => Slug::topicUrl($created['topic']),
        ]);
    });
});
```

Model signatures and details:

- `Topic::create(int $forumId, int $userId, string $title, string $bbcode):
  array` (`models/Topic.php:53-84`). Returns
  `['ok' => true, 'topic' => $row]` or `['ok' => false, 'error' => ...]`.
  Title must be 3–120 chars, body 2–20,000 chars (`models/Topic.php:60-65`);
  it inserts the topic and first post, bumps forum/user counters, fires
  `topic_created`, and resolves mentions (`models/Topic.php:70-83`).
- Forum id is the authoritative identifier: URLs are
  `<slug>.f<id>` and `Slug::forumUrl()` takes the row's `id`
  (`core/Slug.php:28-31`). `forums.slug` exists
  (`migrations/001_init.sql:17-28`) but may be empty; `rowSlug()` falls back to
  the name (`core/Slug.php:43-48`). The fixed map `retrobb => 2`,
  `open-credits => 7` is simpler and stable. If a slug lookup is wanted:
  `SELECT id FROM forums WHERE slug=?` — then still verify it is 2 or 7.
- Fixed user: `User::findByUsername(string $username): ?array`
  (`models/User.php:62-68`) resolves TechWiz18 at request time, so no id is
  baked into the repo.
- Topic URL: `Slug::topicUrl($row)` (`core/Slug.php:33-36`) goes through
  `url()`, which applies `base_path()` (`core/helpers.php:386-399`) — so it
  returns `/forum/topic/...` on live. Do not build URLs from
  `$_SERVER['HTTP_HOST']`: the origin host is `forum.techwiz.dad`, not the
  public `techwiz.dad`.

`Topic::create()` already enforces the body cap, so the endpoint need not
duplicate it. Reading `php://input` for JSON is correct: PHP only populates
`$_POST` for form-encoded/multipart requests.

## 6. Interaction with `live`, `hub-shell`, and the canonical host

`git fetch origin live` shows `live` = `main` + four site-only files:
`.cpanel.yml`, `DEPLOY.md`, `plugins/hub-shell/plugin.json`,
`plugins/hub-shell/bootstrap.php` (`git diff --stat origin/main..origin/live`).
`plugins/hub-shell` registers display hooks (`head`, `header`, `footer`) only
and never touches the `routes` hook, so it cannot collide with
`/release-hook`. It is a separate plugin with its own enabled row; enabling
`release-hook` does not disturb it.

The canonical-host exemption is the thing that lets the POST reach PHP at all.
The live board runs `base_path=/forum`, `force_board_host=true`,
`trusted_proxy_header=X-Forwarded-Host`, plus the proxy credential
(`docs/ops/proxy-cutover.md` steps 2-3). `public/index.php:144-151` compares
`HTTP_HOST` with `board_url` and, when they differ, 301s unless
`canonical_host_exempt()` passes. That helper requires the forwarded host to
equal `board_url`'s host **and** a valid proxy credential or trusted peer
(`core/helpers.php:305-344`). The Worker supplies both
(`workers/forum-proxy.js:49-51`).

Consequences:

- Call `https://techwiz.dad/forum/release-hook` (through the Worker).
- Calling `https://forum.techwiz.dad/release-hook` directly gets a **301**,
  and a 301 turns the POST into a GET, which then 404s.
- Using the wrong worker secret (or an unset origin secret) also 301s every
  proxied request, so the hook fails the same way.

A plugin route is trusted code once installed; the docs require it to
document its own tier and test it (`docs/security/route-matrix.md:184-186`).
Add a short note to the plugin's own docs (or the PR body) saying: POST only,
shared-secret header, no session.

## 7. What would break this design

1. **Flood wait on the fixed user.** `Topic::create()` calls
   `floodWait($userId, Auth::isMod())` (`models/Topic.php:66-69`). A webhook
   has no session, so `Auth::isMod()` is false (`core/Auth.php:165-169`) even
   though TechWiz18 is an admin. `flood_seconds` (default 30,
   `core/Settings.php:28`) therefore applies to the poster account. Two
   announcements inside 30 s — e.g. RetroBB and OpenCredits releasing
   together — make the second return `ok=false` with "Slow down". The
   detector must treat 409 as retryable and retry after the reported wait (or
   the spec must space posts). Do not "fix" this by setting the board-wide
   `flood_seconds` to 0.
2. **No dedupe key.** There is no unique index on `(forum_id, title)`
   (`migrations/001_init.sql:29-44`). Every retry after a timeout duplicates
   the topic unless the caller is idempotent or the plugin checks for an
   existing topic first. GitHub-style delivery retries make this likely.
3. **Disabled or invalid plugin returns 404, not 401/403.** `Plugins::load()`
   skips it (`core/Plugins.php:178-190`) and the Router falls through to the
   shared 404 (`core/Router.php:81`). Monitoring must distinguish "route
   absent" (enable/deploy problem) from 403 (secret problem).
4. **Wrong URL / host returns 301 → GET → 404** (section 6). Pin the detector
   to the public URL and never follow redirects on POST.
5. **Route prefix mistakes.** Registering `/forum/release-hook` works through
   the Worker (second dispatch candidate) but not on a bare install; the bare
   `/release-hook` is the one shape that works everywhere. Core routes win
   collisions, but no core route is named `release-hook`.
6. **Body size.** Cloudflare allows 100 MB; PHP's `post_max_size` (often 8 MB)
   is the real ceiling, and `Topic::create()` rejects bodies over 20,000
   chars. Build the announcement from release notes and truncate before
   sending rather than relying on a 413/409.
7. **Secret rotation and opcache.** Editing `config.php` is live without a
   deploy unless opcache has `validate_timestamps=0` (section 2).
8. **Secret leakage.** Return generic JSON errors, never echo the submitted
   or configured secret, and do not log request headers.
9. **`config_value()` does not consult env for custom keys.** Unlike
   `base_path()`/proxy settings, `config_value('release_hook_secret')` reads
   only `config.php`. If an env var is preferred, the plugin must call
   `getenv()` itself; cPanel's PHP-FPM environment is not a reliable place to
   put it.

## What this changes about the plan

- **Rollout is three operator steps, not one:** merge the plugin to `main`,
  merge `main` → `live`, push `live`, click cPanel **Deploy**, then click
  **AdminCP → Plugins → enable**. The secret is a fourth, independent
  `config.php` edit that needs no deploy.
- **Kill switch is cheap:** clear `release_hook_secret` (all calls 403
  immediately) or disable the plugin in AdminCP (route disappears). No deploy
  for either.
- **Auth is a dedicated header** (`X-Release-Secret`), never `X-Hub-Worker`.
  The Worker's credential is present on every public request and cannot
  authenticate the caller.
- **The endpoint URL is fixed to the public origin:**
  `POST https://techwiz.dad/forum/release-hook`. The origin subdomain is not a
  valid target because of the 301.
- **The caller owns idempotency and spacing.** The plugin has no unique key
  and `Topic::create()` enforces the board flood window; the spec should
  define a retry policy (retry 409 after the wait) and a dedupe key (e.g.
  release tag, checked before POST).
- **No migration, no table, no AdminCP UI required for v1.** That keeps the
  first deploy a pure file copy. A dedupe/audit table can come later; if it
  does, it must be added before the enable click because plugin migrations
  only run during the database-update step.
- **Posting as TechWiz18 works, but is not privileged.** The fixed account is
  subject to member flood rules in a cookie-less request. If announcements
  ever need to bypass that, the design needs a different write path (e.g. a
  plugin-owned insert that replicates `Topic::create()` minus the flood
  check), not a different account.

## Sources

- RetroBB `main` `34ab535`: `AGENTS.md`, `docs/ops/release.md`,
  `docs/ops/proxy-cutover.md`, `docs/security/route-matrix.md`,
  `public/index.php`, `core/Router.php`, `core/Guard.php`, `core/Csrf.php`,
  `core/Plugins.php`, `core/Settings.php`, `core/helpers.php`,
  `core/Slug.php`, `models/Topic.php`, `models/Board.php`, `models/User.php`,
  `bin/migrate.php`, `migrations/001_init.sql`.
- RetroBB `live` `37c1485`: `.cpanel.yml`, `DEPLOY.md`,
  `plugins/hub-shell/{plugin.json,bootstrap.php}`.
- Hub `main` `c00534c`: `workers/forum-proxy.js`, `wrangler.toml`.
- Cloudflare, "Limits — Request and response limits":
  <https://developers.cloudflare.com/workers/platform/limits/>.
