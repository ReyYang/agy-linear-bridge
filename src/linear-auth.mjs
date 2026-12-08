import crypto from "node:crypto";

const LINEAR_AUTHORIZE_URL = "https://linear.app/oauth/authorize";
const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const TOKEN_HTTP_TIMEOUT_MS = 15_000;
const TOKEN_LOCK_TTL_MS = 15_000;
const TOKEN_LOCK_WAIT_ATTEMPTS = 8;
const TOKEN_LOCK_WAIT_MS = 150;

const sharedInflightRefreshes = new Map();

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveRefreshMarginMs(stored) {
  const ttlMs = Number(stored?.expiresInMs || 0);
  if (Number.isFinite(ttlMs) && ttlMs > 0) {
    return Math.min(TOKEN_REFRESH_MARGIN_MS, Math.max(5_000, Math.floor(ttlMs / 2)));
  }
  return TOKEN_REFRESH_MARGIN_MS;
}

function isTokenFresh(stored, nowMs) {
  if (!stored?.accessToken) {
    return false;
  }
  if (!stored.expiresAt) {
    return true;
  }
  return stored.expiresAt - nowMs > resolveRefreshMarginMs(stored);
}

/**
 * Build Linear OAuth2 install URL requesting `actor=app` identity.
 */
export function buildAuthorizeUrl({ clientId, redirectUri, scopes, state }) {
  if (!clientId) {
    throw new Error("Missing LINEAR_CLIENT_ID");
  }
  if (!redirectUri) {
    throw new Error("Missing redirectUri");
  }
  const scopeStr = Array.isArray(scopes) ? scopes.join(",") : String(scopes || "");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopeStr,
    actor: "app",
    state,
  });
  return `${LINEAR_AUTHORIZE_URL}?${params.toString()}`;
}

/**
 * Single-use CSRF state store with TTL for OAuth browser flows.
 */
export class OAuthStateStore {
  constructor({ ttlMs = 10 * 60 * 1000, nowFn = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.nowFn = nowFn;
    this.states = new Map();
  }

  create(metadata = {}) {
    this._prune();
    const state = crypto.randomBytes(24).toString("hex");
    this.states.set(state, {
      metadata,
      expiresAt: this.nowFn() + this.ttlMs,
    });
    return state;
  }

  consume(state) {
    this._prune();
    if (!state || !this.states.has(state)) {
      return null;
    }
    const entry = this.states.get(state);
    this.states.delete(state);
    if (entry.expiresAt < this.nowFn()) {
      return null;
    }
    return entry.metadata;
  }

  _prune() {
    const now = this.nowFn();
    for (const [key, entry] of this.states.entries()) {
      if (entry.expiresAt < now) {
        this.states.delete(key);
      }
    }
  }
}

async function postTokenForm(params, fetchImpl = fetch) {
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(TOKEN_HTTP_TIMEOUT_MS)
      : undefined;
  const response = await fetchImpl(LINEAR_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(params).toString(),
    ...(signal ? { signal } : {}),
  });

  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!response.ok || !json?.access_token) {
    const detail = json?.error_description || json?.error || text || `HTTP ${response.status}`;
    const err = new Error(`Linear OAuth token request failed: ${detail}`);
    err.status = response.status;
    err.body = json || text;
    throw err;
  }

  return json;
}

export async function exchangeAuthorizationCode({
  clientId,
  clientSecret,
  redirectUri,
  code,
  fetchImpl = fetch,
}) {
  return postTokenForm(
    {
      grant_type: "authorization_code",
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code,
    },
    fetchImpl
  );
}

export async function refreshAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  fetchImpl = fetch,
}) {
  return postTokenForm(
    {
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    },
    fetchImpl
  );
}

export async function fetchClientCredentialsToken({
  clientId,
  clientSecret,
  scopes,
  fetchImpl = fetch,
}) {
  const scopeStr = Array.isArray(scopes) ? scopes.join(",") : String(scopes || "");
  return postTokenForm(
    {
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      ...(scopeStr ? { scope: scopeStr } : {}),
    },
    fetchImpl
  );
}

function normalizeTokenRecord(raw, { authMode, previousRefreshToken = null, nowMs }) {
  const expiresInSec = Number(raw.expires_in);
  const expiresInMs =
    Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec * 1000 : null;
  const expiresAt = expiresInMs ? nowMs + expiresInMs : null;
  return {
    accessToken: raw.access_token,
    refreshToken: raw.refresh_token ?? previousRefreshToken ?? null,
    tokenType: raw.token_type || "Bearer",
    scope: raw.scope || "",
    expiresAt,
    ...(expiresInMs ? { expiresInMs } : {}),
    authMode,
    actor: "app",
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Manages persisted Linear app-actor tokens and automatic single-flight refreshes.
 */
export class LinearTokenManager {
  constructor({
    linearConfig,
    tokenStore,
    fetchImpl = fetch,
    nowFn = Date.now,
    sharedLockKey = "",
  }) {
    this.linearConfig = linearConfig;
    this.tokenStore = tokenStore;
    this.fetchImpl = (...args) => fetchImpl(...args);
    this.nowFn = nowFn;
    this.sharedLockKey = String(sharedLockKey || "").trim();
    this._inflightRefresh = null;
  }

  async _loadStored() {
    const loaded = this.tokenStore.load();
    return loaded && typeof loaded.then === "function" ? await loaded : loaded;
  }

  hasToken() {
    const stored = this.tokenStore.load();
    if (stored && typeof stored.then === "function") {
      return stored.then((s) => Boolean(s?.accessToken));
    }
    return Boolean(stored?.accessToken);
  }

  async saveInitialOAuthToken(rawTokenResponse) {
    const record = normalizeTokenRecord(rawTokenResponse, {
      authMode: "oauth",
      nowMs: this.nowFn(),
    });
    return await this.tokenStore.save(record, { force: true });
  }

  async getAccessToken({ forceRefresh = false, failedToken = "" } = {}) {
    // Never share a pending Promise across separate Cloudflare Worker requests when a distributed
    // tokenStore lock exists (avoids `handle_cross_request_promise_resolution` 500s in workerd).
    const supportsDistLock =
      typeof this.tokenStore?.acquireRefreshLock === "function" &&
      typeof this.tokenStore?.releaseRefreshLock === "function";
    const sharedKey = !supportsDistLock && this.sharedLockKey ? this.sharedLockKey : "";
    const inflight = sharedKey ? sharedInflightRefreshes.get(sharedKey) : this._inflightRefresh;
    if (inflight) {
      return inflight;
    }

    const stored = await this._loadStored();
    const now = this.nowFn();
    const fresh = isTokenFresh(stored, now);

    if (!forceRefresh && fresh) {
      return stored.accessToken;
    }
    if (forceRefresh && failedToken && stored?.accessToken && stored.accessToken !== failedToken && fresh) {
      return stored.accessToken;
    }

    const existingInflight = sharedKey
      ? sharedInflightRefreshes.get(sharedKey)
      : this._inflightRefresh;
    if (existingInflight) {
      return existingInflight;
    }

    const promise = this._refreshWithCoordination(stored, forceRefresh, failedToken).finally(() => {
      if (sharedKey) {
        if (sharedInflightRefreshes.get(sharedKey) === promise) {
          sharedInflightRefreshes.delete(sharedKey);
        }
      } else if (this._inflightRefresh === promise) {
        this._inflightRefresh = null;
      }
    });

    if (sharedKey) {
      sharedInflightRefreshes.set(sharedKey, promise);
    } else {
      this._inflightRefresh = promise;
    }
    return promise;
  }

  async _refreshWithCoordination(initialStored, forceRefresh, failedToken) {
    let lockOwner = null;
    const supportsDistLock =
      typeof this.tokenStore?.acquireRefreshLock === "function" &&
      typeof this.tokenStore?.releaseRefreshLock === "function";

    if (supportsDistLock) {
      const ownerId = crypto.randomBytes(12).toString("hex");
      for (let attempt = 0; attempt < TOKEN_LOCK_WAIT_ATTEMPTS; attempt += 1) {
        const acquired = await this.tokenStore.acquireRefreshLock(ownerId, TOKEN_LOCK_TTL_MS);
        if (acquired) {
          lockOwner = ownerId;
          break;
        }
        await sleepMs(TOKEN_LOCK_WAIT_MS);
        const reloaded = await this._loadStored();
        const now = this.nowFn();
        const rotated =
          reloaded?.accessToken &&
          reloaded.accessToken !== initialStored?.accessToken &&
          (!failedToken || reloaded.accessToken !== failedToken);
        if (rotated && isTokenFresh(reloaded, now)) {
          return reloaded.accessToken;
        }
      }
    }

    try {
      const latestStored = supportsDistLock ? await this._loadStored() : initialStored;
      const now = this.nowFn();
      const fresh = isTokenFresh(latestStored, now);
      const alreadyRotated =
        latestStored?.accessToken &&
        latestStored.accessToken !== initialStored?.accessToken &&
        (!failedToken || latestStored.accessToken !== failedToken);
      if (fresh && (!forceRefresh || alreadyRotated)) {
        return latestStored.accessToken;
      }
      return await this._refreshOrFetch(latestStored, forceRefresh, failedToken);
    } finally {
      if (lockOwner) {
        await this.tokenStore.releaseRefreshLock(lockOwner).catch(() => {});
      }
    }
  }

  async _refreshOrFetch(stored, forceRefresh, failedToken = "") {
    const { clientId, clientSecret, oauthScopes, authMode } = this.linearConfig;
    const now = this.nowFn();

    if (stored?.refreshToken) {
      if (!clientId || !clientSecret) {
        throw new Error(
          "Cannot refresh Linear OAuth token without LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET"
        );
      }
      try {
        const raw = await refreshAccessToken({
          clientId,
          clientSecret,
          refreshToken: stored.refreshToken,
          fetchImpl: this.fetchImpl,
        });
        const updated = normalizeTokenRecord(raw, {
          authMode: "oauth",
          previousRefreshToken: stored.refreshToken,
          nowMs: now,
        });
        await this.tokenStore.save(updated);
        return updated.accessToken;
      } catch (err) {
        if (err?.status === 400 || err?.status === 401) {
          const reloaded = await this._loadStored();
          const rotated =
            reloaded?.accessToken &&
            reloaded.accessToken !== stored.accessToken &&
            (!failedToken || reloaded.accessToken !== failedToken);
          if (rotated && (!reloaded.expiresAt || reloaded.expiresAt > this.nowFn())) {
            return reloaded.accessToken;
          }
        }
        throw err;
      }
    }

    if (authMode === "client_credentials") {
      if (!clientId || !clientSecret) {
        throw new Error(
          "LINEAR_AUTH_MODE=client_credentials requires LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET"
        );
      }
      const raw = await fetchClientCredentialsToken({
        clientId,
        clientSecret,
        scopes: oauthScopes,
        fetchImpl: this.fetchImpl,
      });
      const updated = normalizeTokenRecord(raw, {
        authMode: "client_credentials",
        nowMs: now,
      });
      await this.tokenStore.save(updated);
      return updated.accessToken;
    }

    if (stored?.accessToken && !forceRefresh && (!stored.expiresAt || stored.expiresAt > now)) {
      return stored.accessToken;
    }

    throw new Error(
      "Linear App token is missing or expired. Visit /oauth/start or run `npm run setup:linear` to authorize."
    );
  }
}
