/**
 * prerender-build.mjs
 *
 * Runs the Angular SSR prerender step and ensures the process exits cleanly
 * even when the backend API is unavailable (e.g. in CI where no database or
 * local server is running).
 *
 * Configuration via environment variables
 * ----------------------------------------
 * PRERENDER_API_BASE_URL  Base URL for API calls made during prerender.
 *                         Set to an empty string ("") or omit the variable to
 *                         activate mock/skip mode – no real HTTP requests will
 *                         be made and every route is prerendered with empty
 *                         data.  In local development you can set this to
 *                         "http://localhost:4200" to use the running dev server.
 *                         Example:
 *                           PRERENDER_API_BASE_URL=http://localhost:4200 npm run prerender
 *
 * PRERENDER_REQUEST_TIMEOUT_MS
 *                         Hard timeout (in milliseconds) for each API request
 *                         made during prerender.  Defaults to 4000 ms.
 *                         Requests that exceed this limit are treated as if the
 *                         API returned empty data so that prerender continues.
 *
 * CI                      When set (GitHub Actions sets CI=true automatically)
 *                         the script enables extra diagnostic logging.
 *
 * How CI differs from local development
 * ---------------------------------------
 * Local:  Set PRERENDER_API_BASE_URL=http://localhost:4200 and start the
 *         Angular dev server + .NET backend before running `npm run prerender`.
 *         Real data from the running API will be baked into the static pages.
 *
 * CI:     Leave PRERENDER_API_BASE_URL unset (or set to "").  The script will
 *         skip all live API calls and substitute empty/mock data so that pages
 *         render without requiring a running backend.  This keeps the workflow
 *         fast and prevents it from hanging when the database is not available.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
const isCI = process.env.CI === 'true' || process.env.CI === '1';

/** Simple logger that always includes a UTC timestamp. */
function log(message) {
  const ts = new Date().toISOString();
  console.log(`[prerender ${ts}] ${message}`);
}

function logError(message) {
  const ts = new Date().toISOString();
  console.error(`[prerender ${ts}] ERROR: ${message}`);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * The base URL used for API requests during prerender.
 * An empty string means "mock mode" – no real requests, empty data returned.
 */
const API_BASE_URL = (process.env.PRERENDER_API_BASE_URL ?? '').trim();

/**
 * Per-request hard timeout in milliseconds.  Requests that take longer than
 * this will be aborted and treated as "no data" so prerender can continue.
 */
const REQUEST_TIMEOUT_MS = Number(
  process.env.PRERENDER_REQUEST_TIMEOUT_MS ?? '4000',
);

const MOCK_MODE = API_BASE_URL === '';

log(`API base URL : ${MOCK_MODE ? '(none – mock/skip mode)' : API_BASE_URL}`);
log(`Request timeout: ${REQUEST_TIMEOUT_MS} ms`);
log(`Mock mode    : ${MOCK_MODE}`);
if (isCI) {
  log('Running in CI environment');
}

// ---------------------------------------------------------------------------
// Lightweight fetch wrapper with timeout + fallback
// ---------------------------------------------------------------------------

/**
 * Fetch JSON from `url` with a hard timeout.
 * Returns `fallback` (default `null`) if the request fails or times out.
 * Never throws – callers can always continue with empty data.
 *
 * @param {string} url
 * @param {unknown} [fallback=null]
 * @returns {Promise<unknown>}
 */
async function fetchWithTimeout(url, fallback = null) {
  if (MOCK_MODE) {
    log(`  [mock] Skipping API call → ${url}`);
    return fallback;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    log(`  [fetch] GET ${url}`);
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      log(`  [fetch] Non-OK response ${response.status} for ${url} – using fallback data`);
      return fallback;
    }
    return await response.json();
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      log(`  [fetch] Request timed out (>${REQUEST_TIMEOUT_MS} ms) for ${url} – using fallback data`);
    } else {
      log(`  [fetch] Request failed for ${url} (${err.message}) – using fallback data`);
    }
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Route discovery
// ---------------------------------------------------------------------------

/**
 * Returns the list of Angular routes to prerender.
 * If the API is unavailable the function returns a minimal safe set of routes
 * so that at least the shell pages are prerendered.
 *
 * Extend this function to match the actual routes of your Angular application.
 *
 * The legacy endpoint referenced in local development is:
 *   http://localhost:4200/api/legacy/32
 * In CI this is automatically skipped and an empty array is used instead.
 *
 * @returns {Promise<string[]>}
 */
async function getRoutes() {
  // Static routes that are always prerendered.
  const staticRoutes = ['/'];

  // Dynamic routes that require API data.
  // In mock mode the API call is skipped and we return empty data, so no
  // dynamic routes are added.  This is intentional – a page with no data is
  // better than a hanging build.
  const legacyData = await fetchWithTimeout(
    `${API_BASE_URL}/api/legacy/32`,
    [],
  );

  const dynamicRoutes = Array.isArray(legacyData)
    ? legacyData.map((item) => `/legacy/${item.id ?? item}`)
    : [];

  const allRoutes = [...staticRoutes, ...dynamicRoutes];
  log(`Routes to prerender (${allRoutes.length}): ${allRoutes.join(', ')}`);
  return allRoutes;
}

// ---------------------------------------------------------------------------
// Angular prerender invocation
// ---------------------------------------------------------------------------

/**
 * Invokes the Angular CLI prerender builder.
 *
 * The Angular CLI binary is resolved from the local node_modules so this
 * script works regardless of whether @angular/cli is installed globally.
 *
 * @param {string[]} routes
 */
function runAngularPrerender(routes) {
  // Locate the Angular CLI binary inside node_modules.
  const ngBin = resolve(__dirname, '..', 'node_modules', '.bin', 'ng');
  if (!existsSync(ngBin)) {
    throw new Error(
      `Angular CLI not found at ${ngBin}. Run "npm ci" first.`,
    );
  }

  // Write routes to a temporary file that the Angular prerender builder can
  // consume via the "routes" option, or pass them via CLI flags if preferred.
  // Here we use the simpler approach of passing each route as a separate
  // "--routes" argument (supported by @angular/ssr prerender builder).
  const routeArgs = routes.flatMap((r) => ['--routes', r]);

  const args = [
    'run',
    // Adjust the project:target name if your angular.json uses a different
    // project name.  "app:prerender" is the default for `ng new` projects.
    'app:prerender',
    '--',
    ...routeArgs,
  ];

  log(`Running: ${ngBin} ${args.join(' ')}`);

  execFileSync(ngBin, args, {
    stdio: 'inherit',
    // Inherit the current environment so Angular picks up NODE_ENV etc.
    env: {
      ...process.env,
      // Expose the API base URL to Angular's server-side rendering runtime so
      // it can be consumed by Angular services via injection tokens if needed.
      PRERENDER_API_BASE_URL: API_BASE_URL,
    },
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  log('Prerender build starting');

  let routes;
  try {
    routes = await getRoutes();
  } catch (err) {
    // Route discovery failing is not fatal – fall back to static routes only.
    logError(`Route discovery failed: ${err.message}`);
    logError('Falling back to static routes only.');
    routes = ['/'];
  }

  if (routes.length === 0) {
    log('No routes to prerender – nothing to do.');
    return;
  }

  try {
    runAngularPrerender(routes);
  } catch (err) {
    logError(`Angular prerender failed: ${err.message}`);
    // Re-throw so the process exits with a non-zero code and CI marks the
    // step as failed rather than silently succeeding.
    throw err;
  }

  log('Prerender build finished successfully');
}

main().catch((err) => {
  logError(err.stack ?? err.message);
  process.exit(1);
});
