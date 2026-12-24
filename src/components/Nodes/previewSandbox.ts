// Sandbox flags for the live web preview iframe.
// allow-same-origin lets the embedded page reach its own origin's storage and
// APIs. Combined with allow-scripts, it lets a same-origin page remove the
// sandbox entirely, so the app's own origin never gets it.
const SANDBOX_WITH_SAME_ORIGIN = 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals';
const SANDBOX_ISOLATED = 'allow-scripts allow-forms allow-popups allow-modals';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function parseWebUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

// Loopback names are one origin for this check: the app may be opened as
// 127.0.0.1 while the preview points at localhost on the same port.
function comparableOrigin(url: URL): string {
  const host = LOOPBACK_HOSTS.has(url.hostname) ? 'localhost' : url.hostname;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.protocol}//${host}:${port}`;
}

export function previewSandboxFor(targetUrl: string, appOrigin: string): string {
  const target = parseWebUrl(targetUrl);
  if (!target) return '';
  const app = parseWebUrl(appOrigin);
  if (app && comparableOrigin(app) === comparableOrigin(target)) return SANDBOX_ISOLATED;
  return SANDBOX_WITH_SAME_ORIGIN;
}
