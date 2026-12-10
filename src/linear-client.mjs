const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";
const LINEAR_HTTP_TIMEOUT_MS = 15_000;
const LINEAR_RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const LINEAR_MAX_RETRIES = 2;
const MAX_ACTIVITY_BODY_CHARS = 60_000;
const MAX_ACTIVITY_ACTION_CHARS = 200;
const MAX_ACTIVITY_PARAM_CHARS = 1_000;
const MAX_ACTIVITY_RESULT_CHARS = 2_000;

function sleepLinear(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampText(text, maxChars) {
  if (typeof text !== "string" || text.length <= maxChars) {
    return text;
  }
  const suffix = "\n\n...[truncated]";
  if (maxChars <= suffix.length) {
    return text.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

function clampActivityContent(content) {
  if (!content || typeof content !== "object") {
    return content;
  }
  const out = { ...content };
  if (typeof out.body === "string") {
    out.body = clampText(out.body, MAX_ACTIVITY_BODY_CHARS);
  }
  if (typeof out.action === "string") {
    out.action = clampText(out.action, MAX_ACTIVITY_ACTION_CHARS);
  }
  if (typeof out.parameter === "string") {
    out.parameter = clampText(out.parameter, MAX_ACTIVITY_PARAM_CHARS);
  }
  if (typeof out.result === "string") {
    out.result = clampText(out.result, MAX_ACTIVITY_RESULT_CHARS);
  }
  return out;
}

function isAuthGraphqlError(payload) {
  return Boolean(
    Array.isArray(payload?.errors) &&
      payload.errors.some(
        (e) =>
          String(e?.extensions?.code || "").toUpperCase() === "AUTHENTICATION_ERROR" ||
          /authentication required|invalid token|expired token/i.test(String(e?.message || ""))
      )
  );
}

function isRetryableNetworkError(err) {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = String(err.name || "");
  if (name === "AbortError" || name === "TimeoutError" || name === "TypeError") {
    return true;
  }
  const code = String(err.code || err.cause?.code || "");
  if (
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EAI_AGAIN",
      "ENOTFOUND",
      "EPIPE",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_SOCKET",
    ].includes(code)
  ) {
    return true;
  }
  return /fetch failed|network|timed out|socket hang up/i.test(String(err.message || ""));
}

function parseRetryAfterMs(res, attempt) {
  const fallback = Math.min(2_000, 300 * 2 ** attempt);
  const raw = res?.headers?.get?.("retry-after");
  if (!raw) {
    return fallback;
  }
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(3_000, Math.max(100, Math.round(sec * 1000)));
  }
  return fallback;
}

const VIEWER_QUERY = `
  query ViewerInfo {
    viewer {
      id
      name
      displayName
      email
      app
      active
    }
    organization {
      id
      name
      urlKey
    }
  }
`;

const ISSUE_CONTEXT_QUERY = `
  query IssueContext($id: String!) {
    issue(id: $id) {
      id
      identifier
      title
      url
      branchName
      priorityLabel
      description
      team {
        id
        key
        name
        states {
          nodes {
            id
            name
            type
            position
          }
        }
      }
      project {
        id
        name
        slugId
        description
      }
      parent {
        id
        identifier
        title
      }
      creator {
        id
        name
        displayName
      }
      assignee {
        id
        name
        displayName
      }
      labels {
        nodes {
          id
          name
        }
      }
      state {
        id
        name
        type
      }
      comments(first: 25, orderBy: createdAt) {
        nodes {
          id
          body
          createdAt
          parentId
          user {
            id
            name
            displayName
          }
          botActor {
            id
            name
            type
            userDisplayName
          }
        }
      }
    }
  }
`;

const ISSUE_STATE_QUERY = `
  query IssueStateInfo($id: String!) {
    issue(id: $id) {
      id
      state {
        id
        name
        type
      }
      team {
        id
        key
        states {
          nodes {
            id
            name
            type
            position
          }
        }
      }
    }
  }
`;

const ISSUE_UPDATE_STATE_MUTATION = `
  mutation IssueUpdateState($id: String!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) {
      success
      issue {
        id
        state {
          id
          name
          type
        }
      }
    }
  }
`;

const AGENT_ACTIVITY_CREATE_MUTATION = `
  mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
    agentActivityCreate(input: $input) {
      success
      agentActivity {
        id
      }
    }
  }
`;

const AGENT_SESSION_UPDATE_MUTATION = `
  mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
    agentSessionUpdate(id: $id, input: $input) {
      success
      agentSession {
        id
      }
    }
  }
`;

/**
 * Minimal GraphQL client for Linear App-actor operations.
 */
export class LinearClient {
  constructor({ tokenManager, fetchImpl = fetch, endpoint = LINEAR_GRAPHQL_ENDPOINT }) {
    this.tokenManager = tokenManager;
    this.fetchImpl = (...args) => fetchImpl(...args);
    this.endpoint = endpoint;
  }

  async graphql(query, variables = {}) {
    let token = await this.tokenManager.getAccessToken();
    let refreshedOnAuth = false;

    for (let attempt = 0; attempt <= LINEAR_MAX_RETRIES; attempt += 1) {
      let res;
      try {
        res = await this._sendGraphql(token, query, variables);
      } catch (err) {
        if (attempt < LINEAR_MAX_RETRIES && isRetryableNetworkError(err)) {
          await sleepLinear(Math.min(2_000, 300 * 2 ** attempt));
          continue;
        }
        throw err;
      }

      if (res.status === 401 && !refreshedOnAuth) {
        try {
          await res.body?.cancel?.();
        } catch {
          // Ignore body cancel errors
        }
        refreshedOnAuth = true;
        token = await this.tokenManager.getAccessToken({
          forceRefresh: true,
          failedToken: token,
        });
        attempt -= 1;
        continue;
      }

      if (LINEAR_RETRYABLE_STATUSES.has(res.status) && attempt < LINEAR_MAX_RETRIES) {
        const delayMs = parseRetryAfterMs(res, attempt);
        try {
          await res.body?.cancel?.();
        } catch {
          // Ignore body cancel errors
        }
        await sleepLinear(delayMs);
        continue;
      }

      const text = await res.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }

      if ((res.status === 400 || res.ok) && !refreshedOnAuth && isAuthGraphqlError(payload)) {
        refreshedOnAuth = true;
        token = await this.tokenManager.getAccessToken({
          forceRefresh: true,
          failedToken: token,
        });
        attempt -= 1;
        continue;
      }

      if (!res.ok) {
        const msg = payload?.errors?.[0]?.message || text || `HTTP ${res.status}`;
        const err = new Error(`Linear GraphQL HTTP ${res.status}: ${msg}`);
        err.status = res.status;
        throw err;
      }

      if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
        const messages = payload.errors.map((e) => e.message).join("; ");
        const err = new Error(`Linear GraphQL error: ${messages}`);
        err.graphqlErrors = payload.errors;
        throw err;
      }

      return payload?.data;
    }

    throw new Error("Linear GraphQL request exhausted retries");
  }

  async _sendGraphql(token, query, variables) {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(LINEAR_HTTP_TIMEOUT_MS)
        : undefined;
    return this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query, variables }),
      ...(signal ? { signal } : {}),
    });
  }

  async getViewer() {
    return this.graphql(VIEWER_QUERY);
  }

  async getIssueContext(issueId) {
    const data = await this.graphql(ISSUE_CONTEXT_QUERY, { id: issueId });
    return data?.issue || null;
  }

  async getIssueStateInfo(issueId) {
    const data = await this.graphql(ISSUE_STATE_QUERY, { id: issueId });
    return data?.issue || null;
  }

  async updateIssueState(issueId, stateId) {
    const data = await this.graphql(ISSUE_UPDATE_STATE_MUTATION, {
      id: issueId,
      input: { stateId },
    });
    return data?.issueUpdate || { success: false };
  }

  async createAgentActivity({
    agentSessionId,
    content,
    ephemeral,
    signal,
    signalMetadata,
  }) {
    const input = {
      agentSessionId,
      content: clampActivityContent(content),
    };
    if (ephemeral !== undefined) {
      input.ephemeral = ephemeral;
    }
    if (signal !== undefined) {
      input.signal = signal;
    }
    if (signalMetadata !== undefined) {
      input.signalMetadata = signalMetadata;
    }
    const data = await this.graphql(AGENT_ACTIVITY_CREATE_MUTATION, { input });
    return data?.agentActivityCreate || { success: false };
  }

  async updateAgentSession({
    id,
    summary,
    externalLink,
    externalUrls,
    addedExternalUrls,
    removedExternalUrls,
    plan,
  }) {
    const input = {};
    if (summary !== undefined) input.summary = summary;
    if (externalLink !== undefined) input.externalLink = externalLink;
    if (externalUrls !== undefined) input.externalUrls = externalUrls;
    if (addedExternalUrls !== undefined) input.addedExternalUrls = addedExternalUrls;
    if (removedExternalUrls !== undefined) input.removedExternalUrls = removedExternalUrls;
    if (plan !== undefined) input.plan = plan;

    const data = await this.graphql(AGENT_SESSION_UPDATE_MUTATION, { id, input });
    return data?.agentSessionUpdate || { success: false };
  }
}
