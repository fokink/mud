// Preloaded only in the isolated release-notes CLI process. A missing fixture
// is an error, never an implicit 404 or a fall-through to the network.
const routes = new Map<string, unknown>(
  JSON.parse(process.env.FIXTURE_ROUTES ?? '[]'),
);

async function offline(url: string, options?: RequestInit) {
  const auth = new Headers(options?.headers).get('authorization');
  const github = url.startsWith('https://api.github.com/');
  if (!routes.has(url) || auth !== (github ? 'Bearer fixture' : null)) {
    return new Response(null, { status: 400 });
  }
  const data = routes.get(url);
  return data === null
    ? new Response(null, { status: 404 })
    : Response.json(data);
}

Object.defineProperty(globalThis, 'fetch', { value: offline });
