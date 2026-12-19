// Small fetch wrapper with retries for 429 / 5xx / network errors.

export class HttpError extends Error {
  constructor(method, url, status, body) {
    super(`${method} ${url} -> HTTP ${status}${body ? `: ${truncate(body)}` : ''}`);
    this.status = status;
    this.body = body;
  }
}

function truncate(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 300 ? `${s.slice(0, 300)}...` : s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Perform a request and parse JSON. Retries 429, 5xx and network errors with backoff.
 * Returns { status, data }. Throws HttpError on a non-2xx that is not in opts.okStatuses.
 */
export async function requestJson(fetchImpl, method, url, { headers = {}, body, retries = 4, okStatuses = [] } = {}) {
  let attempt = 0;
  for (;;) {
    let res;
    try {
      res = await fetchImpl(url, { method, headers, body });
    } catch (err) {
      if (attempt >= retries) throw err;
      await sleep(backoff(attempt++));
      continue;
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (res.ok || okStatuses.includes(res.status)) return { status: res.status, data };
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
      attempt++;
      continue;
    }
    throw new HttpError(method, url, res.status, data);
  }
}

function backoff(attempt) {
  return Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 250);
}
