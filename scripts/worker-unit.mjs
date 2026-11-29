// Offline tests for workers/forum-proxy.js. No network, no wrangler.
// Run: node scripts/worker-unit.mjs
import worker, { mapPath } from '../workers/forum-proxy.js';

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

// Path mapping
check('map /forum -> /', mapPath('/forum') === '/');
check('map /forum/ -> /', mapPath('/forum/') === '/');
check('map /forum/topic/x -> /topic/x', mapPath('/forum/topic/x') === '/topic/x');
check('map /forum/forum/x strips one', mapPath('/forum/forum/x') === '/forum/x');
check('map /other -> null', mapPath('/other') === null);

const env = { HUB_PROXY_SECRET: 'test-secret' };

// Missing credential fails closed before any upstream call.
let captured = null;
await withFetch(async (req) => {
  captured = req;
  return new Response('unexpected', { status: 200 });
}, async () => {
  const res = await worker.fetch(new Request('https://techwiz.dad/forum/'), {});
  check('missing credential is a 500', res.status === 500, `got ${res.status}`);
  check('missing credential never reaches the origin', captured === null);
});

// The Worker replaces client-supplied trust headers with its own values.
captured = null;
await withFetch(async (req) => {
  captured = req;
  return new Response('ok', { status: 200 });
}, async () => {
  const res = await worker.fetch(new Request('https://techwiz.dad/forum/topic/1?x=1', {
    headers: {
      'X-Forwarded-Host': 'evil.example',
      'X-Hub-Worker': 'forged',
    },
  }), env);
  check('valid request is served', res.status === 200);
  check('upstream path maps to the origin',
        captured?.url === 'https://forum.techwiz.dad/topic/1?x=1', captured?.url);
  check('public host is forwarded',
        captured?.headers.get('X-Forwarded-Host') === 'techwiz.dad',
        captured?.headers.get('X-Forwarded-Host'));
  check('forged public host is replaced',
        captured?.headers.get('X-Forwarded-Host') !== 'evil.example');
  check('forwarded protocol is https',
        captured?.headers.get('X-Forwarded-Proto') === 'https');
  check('credential is forwarded',
        captured?.headers.get('X-Hub-Worker') === 'test-secret',
        captured?.headers.get('X-Hub-Worker'));
  check('forged credential is replaced',
        captured?.headers.get('X-Hub-Worker') !== 'forged');
});

// Location guard
await withFetch(async () => new Response('', {
  status: 302,
  headers: { Location: '/login' },
}), async () => {
  const res = await worker.fetch(new Request('https://techwiz.dad/forum/x'), env);
  check('bare Location gets the /forum prefix',
        res.headers.get('Location') === '/forum/login', res.headers.get('Location'));
  check('upstream status is preserved', res.status === 302);
});

await withFetch(async () => new Response('', {
  status: 301,
  headers: { Location: '/forum/login' },
}), async () => {
  const res = await worker.fetch(new Request('https://techwiz.dad/forum/x'), env);
  check('prefixed Location is left alone',
        res.headers.get('Location') === '/forum/login', res.headers.get('Location'));
});

console.log(`FAILED: ${fail} / ${pass + fail}`);
process.exit(fail ? 1 : 0);
