// DemoMed API client: authentication, retries, pagination, response shapes.

import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_BASE_URL = 'https://assessment.ksensetech.com/api';

const PAGE_SIZE = 20; // documented maximum: fewer requests, fewer 429s
const MAX_PAGES = 200; // backstop against endless pagination
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export class ApiError extends Error {
  constructor(message, { status, retryAfterMs, retryable = false, cause } = {}) {
    super(message, { cause });
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.retryable = retryable;
  }
}

/** Retry-After is either a number of seconds or an HTTP date. */
export function parseRetryAfter(header, now = Date.now()) {
  if (!header) return undefined;
  const seconds = Number(header);
  const ms = Number.isNaN(seconds) ? Date.parse(header) - now : seconds * 1000;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

const firstNumber = (...values) => {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    if (Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
};

/**
 * Normalizes the patient list body. Only `{ data: [...] }` is documented, but
 * the brief warns that formats vary, so common alternatives are accepted too.
 * Returns null when no patient array is present.
 */
export function normalizePage(body) {
  if (body === null || typeof body !== 'object') return null;
  const patients = [body, body.data, body.patients, body.data?.patients].find(Array.isArray);
  if (!patients) return null;

  const meta = body.pagination ?? body.meta ?? body;
  const hasNext = meta.hasNext ?? meta.has_next;
  return {
    patients,
    total: firstNumber(meta.total, meta.total_records, meta.totalRecords),
    totalPages: firstNumber(meta.totalPages, meta.total_pages),
    hasNext: typeof hasNext === 'boolean' ? hasNext : undefined,
  };
}

/**
 * `fetch`, `sleep` and `random` are injectable so tests run offline and fast.
 */
export function createClient({
  apiKey,
  baseUrl = DEFAULT_BASE_URL,
  fetch = globalThis.fetch,
  sleep = delay,
  random = Math.random,
  log = () => {},
  maxAttempts = 8,
  baseDelayMs = 500,
  maxDelayMs = 30_000,
  timeoutMs = 15_000,
}) {
  if (!apiKey) throw new Error('An API key is required');

  async function requestOnce(path, options) {
    let response;
    let text;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        ...options,
        headers: { ...options.headers, 'x-api-key': apiKey },
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (cause) {
      throw new ApiError(`Network failure: ${cause.message}`, { retryable: true, cause });
    }

    if (!response.ok) {
      throw new ApiError(`HTTP ${response.status}: ${text.slice(0, 200)}`, {
        status: response.status,
        retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
        retryable: RETRYABLE_STATUS.has(response.status),
      });
    }

    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new ApiError('Response was not valid JSON', { retryable: true, cause });
    }
  }

  async function withRetries(operation, shouldRetry = (error) => error.retryable) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof ApiError) || !shouldRetry(error) || attempt >= maxAttempts) {
          throw error;
        }
        // Exponential backoff with jitter, never shorter than Retry-After.
        const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        const jittered = backoff * (0.5 + random() / 2);
        const waitMs = Math.max(jittered, error.retryAfterMs ?? 0);
        log(`${error.message}; retry ${attempt}/${maxAttempts - 1} in ${Math.round(waitMs)}ms`);
        await sleep(waitMs);
      }
    }
  }

  function fetchPage(page) {
    return withRetries(async () => {
      const body = await requestOnce(`/patients?page=${page}&limit=${PAGE_SIZE}`, {});
      const normalized = normalizePage(body);
      if (!normalized) {
        throw new ApiError(`Page ${page} contained no patient list`, { retryable: true });
      }
      return normalized;
    });
  }

  /**
   * Returns every patient once. Throws rather than returning a partial list
   * when the API reports more patients than were received: a silently short
   * list would give plausible but wrong alerts.
   */
  async function fetchAllPatients() {
    const byId = new Map();
    let total;
    let finished = false;

    for (let page = 1; page <= MAX_PAGES && !finished; page += 1) {
      const result = await fetchPage(page);
      total = result.total ?? total;

      let newIds = 0;
      for (const patient of result.patients) {
        const id = patient?.patient_id;
        if (typeof id !== 'string' || id.trim() === '') {
          throw new ApiError(`Page ${page} has a record with no patient_id`);
        }
        if (byId.has(id)) {
          log(`Duplicate record for ${id} on page ${page}; keeping the first`);
        } else {
          byId.set(id, patient);
          newIds += 1;
        }
      }

      // Without metadata, an empty or fully repeated page marks the end.
      // A short page does not, because the server may cap `limit`.
      if (newIds === 0) {
        finished = true;
      } else {
        finished =
          total !== undefined
            ? byId.size >= total
            : result.hasNext === false || page >= (result.totalPages ?? Infinity);
      }
      log(`Page ${page}: ${result.patients.length} rows, ${byId.size} patients so far`);
    }

    if (!finished) throw new ApiError(`Pagination did not end after ${MAX_PAGES} pages`);
    if (total !== undefined && byId.size < total) {
      throw new ApiError(
        `Incomplete data: API reports ${total} patients but returned ${byId.size}`,
      );
    }
    return [...byId.values()];
  }

  /**
   * Submissions are limited to 3, so only a 429 is retried. After a 5xx or a
   * dropped connection the attempt may already have been counted.
   */
  function submit(alerts) {
    return withRetries(
      () =>
        requestOnce('/submit-assessment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(alerts),
        }),
      (error) => error.status === 429,
    );
  }

  return { fetchAllPatients, submit };
}
