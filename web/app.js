/* Samimai frontend — chat, customer cases, and human review */
"use strict";

const REGION = "us-east-1";
const USER_POOL_ID = "us-east-1_2JtKFnIvT";
const AUTH = "https://samimai-auth-651706775874.auth.us-east-1.amazoncognito.com";
const CLIENT = "725aual3tt2jvqo8g141lu0878";
const API = "https://i7i1i52j78.execute-api.us-east-1.amazonaws.com/prod";

const REDIRECT_URI = "https://samimai.in/chat/index.html";
const LOGOUT_URI = REDIRECT_URI;

const POLL_INTERVAL_MS = 1500;
const POLL_MAX_ATTEMPTS = 80;

const STORAGE = {
  verifier: "samimai_pkce_verifier",
  state: "samimai_pkce_state",
  tokens: "samimai_tokens",
  thread: "samimai_thread",
  authLoop: "samimai_auth_loop_guard",
};

const $ = (selector) => document.querySelector(selector);
let activeChat = null;
let initialized = false;


/* ---------- DOM helpers ---------- */

function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = String(text);
  return node;
}

function button(label, className = "") {
  const node = element("button", className, label);
  node.type = "button";
  return node;
}

function bootError(message) {
  $(".boot-error")?.remove();
  document.body.prepend(element("div", "error boot-error", message));
}

function chatError(message = "") {
  const node = $("#chat-error");
  if (!node) return;
  node.textContent = message;
  node.classList.toggle("hidden", !message);
}

function addChat(role, text) {
  const log = $("#chat-log");
  if (!log) return null;
  const node = element("div", `msg ${role}`, text);
  log.append(node);
  log.scrollTop = log.scrollHeight;
  return node;
}

function dateText(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

function showTab(name) {
  document.querySelectorAll("nav.tabs button").forEach((node) => {
    node.classList.toggle("active", node.dataset.tab === name);
  });
  document.querySelectorAll("section.view").forEach((node) => {
    node.classList.toggle("active", node.id === `view-${name}`);
  });

  if (name === "cases") void loadCases();
  if (name === "review") void loadReview();
}


/* ---------- Cognito authorization code + PKCE ---------- */

function randomHex(bytes) {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(bytes)),
    (n) => n.toString(16).padStart(2, "0")
  ).join("");
}

function base64url(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function tokens() {
  try {
    return JSON.parse(sessionStorage.getItem(STORAGE.tokens) || "null");
  } catch {
    return null;
  }
}

// For display only. The API Gateway authorizer verifies the actual token.
function displayClaims(token) {
  try {
    let encoded = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    encoded += "=".repeat((4 - encoded.length % 4) % 4);
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
}

function clearPkce() {
  sessionStorage.removeItem(STORAGE.verifier);
  sessionStorage.removeItem(STORAGE.state);
}

async function login() {
  const last = Number(sessionStorage.getItem(STORAGE.authLoop) || 0);
  if (Date.now() - last < 4000) {
    bootError(
      `Login redirect loop. Check the Cognito callback URL ${REDIRECT_URI} ` +
      `and authorization-code grant for ${USER_POOL_ID} in ${REGION}.`
    );
    return;
  }

  sessionStorage.setItem(STORAGE.authLoop, String(Date.now()));

  const verifier = randomHex(32);
  const state = randomHex(16);
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(verifier)
  );

  sessionStorage.setItem(STORAGE.verifier, verifier);
  sessionStorage.setItem(STORAGE.state, state);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: REDIRECT_URI,
    scope: "openid",
    state,
    code_challenge: base64url(digest),
    code_challenge_method: "S256",
  });

  location.assign(`${AUTH}/oauth2/authorize?${params}`);
}

async function exchangeCode(code, returnedState) {
  const verifier = sessionStorage.getItem(STORAGE.verifier);
  const expectedState = sessionStorage.getItem(STORAGE.state);

  if (!verifier || !expectedState || returnedState !== expectedState) {
    throw new Error("Login session expired or OAuth state mismatch. Sign in again.");
  }

  const resp = await fetch(`${AUTH}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT,
      redirect_uri: REDIRECT_URI,
      code,
      code_verifier: verifier,
    }),
  });

  if (!resp.ok) throw new Error(`Token exchange failed (HTTP ${resp.status}).`);
  const result = await resp.json();
  if (!result.access_token) throw new Error("Cognito returned no access token.");
  sessionStorage.setItem(STORAGE.tokens, JSON.stringify(result));
}

function logout() {
  activeChat?.abort();
  Object.values(STORAGE).forEach((key) => sessionStorage.removeItem(key));

  const params = new URLSearchParams({
    client_id: CLIENT,
    logout_uri: LOGOUT_URI,
  });
  location.assign(`${AUTH}/logout?${params}`);
}


/* ---------- Authenticated API calls ---------- */

async function api(path, { method = "GET", body, signal } = {}) {
  const token = tokens()?.access_token;
  if (!token) {
    const error = new Error("Not signed in.");
    error.status = 401;
    throw error;
  }

  const headers = { Authorization: `Bearer ${token}` };
  const options = { method, headers, signal, cache: "no-store" };

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }

  const resp = await fetch(`${API}${path}`, options);
  const raw = await resp.text();

  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  }

  if (!resp.ok) {
    const detail = data && typeof data === "object"
      ? data.error || data.message
      : null;
    const error = new Error(detail || `Request failed (HTTP ${resp.status}).`);
    error.status = resp.status;
    throw error;
  }

  return data;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}


/* ---------- Chat and task polling ---------- */

function threadId() {
  let id = sessionStorage.getItem(STORAGE.thread);
  if (!id || id.length < 33) {
    id = crypto.randomUUID();
    sessionStorage.setItem(STORAGE.thread, id);
  }
  return id;
}

// Supports the current {reply, agent_build, memory, review_offer} object
// and older responses that encoded that object as a JSON string.
function readAgentReply(value) {
  let current = value;
  let offer = null;

  for (let i = 0; i < 6; i += 1) {
    if (typeof current === "string") {
      const text = current.trim();
      if (text.startsWith("{")) {
        try {
          current = JSON.parse(text);
          continue;
        } catch {
          // Plain human-readable text beginning with "{".
        }
      }
      return { text: text || "(no reply)", offer };
    }

    if (current && typeof current === "object") {
      if (current.review_offer) offer = current.review_offer;
      current = current.reply ?? current.body ?? current.message ?? "";
      continue;
    }

    break;
  }

  return { text: "(no reply)", offer };
}

async function pollTask(taskId, pending, signal) {
  const path = `/chat/status/${encodeURIComponent(taskId)}`;

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt += 1) {
    let result;
    try {
      result = await api(path, { signal });
    } catch (error) {
      if (error.name === "AbortError") throw error;

      // Retry network and server failures; don't keep polling forbidden tasks.
      const retryable = !error.status || error.status >= 500;
      if (!retryable || attempt === POLL_MAX_ATTEMPTS - 1) throw error;

      await sleep(2500, signal);
      continue;
    }

    const status = String(result?.status || "PENDING").toUpperCase();

    if (status === "COMPLETE" || status === "COMPLETED") {
      return readAgentReply(result.reply);
    }
    if (status === "FAILED" || status === "ERROR") {
      throw new Error(result.error || "Agent task failed.");
    }

    if (pending) pending.textContent = `Working (${status})…`;
    await sleep(POLL_INTERVAL_MS, signal);
  }

  throw new Error("Timed out waiting for the agent.");
}

async function sendChat(message) {
  const text = String(message || "").trim();
  if (!text || activeChat) return;

  const controller = new AbortController();
  activeChat = controller;

  const input = $("#chat-input");
  const send = $("#chat-send");
  if (input) input.disabled = true;
  if (send) send.disabled = true;

  chatError();
  addChat("user", text);
  const pending = addChat("bot", "Thinking…");

  try {
    const submitted = await api("/chat", {
      method: "POST",
      signal: controller.signal,
      body: {
        op: "chat",
        message: text,
        session_id: threadId(),
      },
    });

    // Ingress returns the browser conversation ID, not the runtime UUID.
    if (typeof submitted?.session_id === "string" && submitted.session_id) {
      sessionStorage.setItem(STORAGE.thread, submitted.session_id);
    }

    const taskId = submitted?.task_id;
    const isAsync = Boolean(taskId && submitted.reply == null);
    const reply = isAsync
      ? await pollTask(taskId, pending, controller.signal)
      : readAgentReply(submitted?.reply ?? submitted);

    if (pending) {
      pending.textContent = reply.text;

      // Registration is allowed only after a completed chat task.
      if (isAsync) attachCaseButton(pending, taskId, reply.offer);

      const log = $("#chat-log");
      if (log) log.scrollTop = log.scrollHeight;
    }
  } catch (error) {
    pending?.remove();
    if (error.name === "AbortError") return;
    if (error.status === 401) return logout();

    chatError(
      error.status === 429
        ? "Daily message limit reached. Try again tomorrow."
        : error.message || "Chat request failed."
    );
  } finally {
    if (activeChat === controller) activeChat = null;
    if (input) {
      input.disabled = false;
      input.focus();
    }
    if (send) send.disabled = false;
  }
}


/* ---------- Customer confirms case registration ---------- */

function attachCaseButton(container, taskId, offer) {
  const actions = element("div", "actions");

  // A manual review option remains available even if JEV does not suggest it.
  const open = button(
    offer?.kind === "billing" ? "Open billing case" : "Request human review"
  );
  const feedback = element("div", "meta");
  feedback.setAttribute("aria-live", "polite");

  actions.append(open);
  container.append(actions, feedback);

  open.addEventListener("click", async () => {
    const entered = window.prompt(
      "Open a support case for this message?\n" +
      "Enter an optional order reference, then select OK to register the case.\n" +
      "Do not enter payment card details."
    );
    if (entered === null) return;

    const orderRef = entered.trim();
    if (orderRef.length > 100) {
      feedback.textContent = "Order reference must be 100 characters or fewer.";
      return;
    }

    open.disabled = true;
    feedback.textContent = "Registering case…";

    try {
      const result = await api("/cases", {
        method: "POST",
        body: { task_id: taskId, order_ref: orderRef },
      });

      const saved = result?.case;
      if (!saved?.case_id) {
        throw new Error("The server did not return a case ID. Check My cases.");
      }

      open.remove();
      feedback.textContent =
        `Case ${saved.case_id} ${result.created ? "registered" : "already registered"}` +
        ` — ${saved.status || "pending"}.`;

      const view = button("View my cases");
      view.addEventListener("click", () => showTab("cases"));
      actions.append(view);
    } catch (error) {
      if (error.status === 401) return logout();
      feedback.textContent = error.message || "Could not register case.";
      open.disabled = false;
    }
  });
}


/* ---------- Case cards ---------- */

function caseCard(record) {
  const card = element("div", "card");
  const row = element("div", "row");
  const id = String(record.case_id || record.id || "");
  const status = String(record.status || "pending").toLowerCase();

  row.append(element("div", "title", id));

  const knownStatuses = ["pending", "approved", "rejected"];
  const badgeClass = knownStatuses.includes(status) ? `badge ${status}` : "badge";
  row.append(element("span", badgeClass, status));
  card.append(row);

  if (record.created_at) {
    card.append(element("div", "meta", dateText(record.created_at)));
  }
  if (record.order_ref) {
    card.append(element("div", "meta", `Order: ${record.order_ref}`));
  }
  if (record.message) {
    card.append(element("div", "body", record.message));
  }
  if (record.decision_reason) {
    card.append(element("div", "body", `Decision reason: ${record.decision_reason}`));
  }
  if (record.decided_at) {
    card.append(element("div", "meta", `Decided: ${dateText(record.decided_at)}`));
  }

  return card;
}

async function loadCases() {
  const list = $("#cases-list");
  if (!list) return;
  list.replaceChildren(element("div", "empty", "Loading…"));

  try {
    const data = await api("/cases");
    const rows = Array.isArray(data) ? data : data?.cases || [];
    list.replaceChildren();

    if (!rows.length) {
      list.append(element("div", "empty", "No cases yet."));
      return;
    }
    for (const record of rows) list.append(caseCard(record));
  } catch (error) {
    if (error.status === 401) return logout();
    list.replaceChildren(element("div", "empty", `Failed: ${error.message}`));
  }
}


/* ---------- Reviewer decisions ---------- */

function reviewerCard(record, refreshQueue) {
  const card = caseCard(record);
  const caseId = String(record.case_id || "");
  if (!caseId || String(record.status || "pending").toLowerCase() !== "pending") {
    return card;
  }

  const label = element("label");
  label.append(document.createTextNode("Decision reason (visible to customer): "));

  const reasonInput = element("textarea");
  reasonInput.rows = 2;
  reasonInput.maxLength = 1000;
  reasonInput.placeholder = "Explain your decision in 1–1000 characters.";
  label.append(reasonInput);

  const actions = element("div", "actions");
  const approve = button("Approve", "approve");
  const reject = button("Reject", "decline");
  const feedback = element("div", "meta");
  feedback.setAttribute("aria-live", "polite");

  actions.append(approve, reject);
  card.append(label, actions, feedback);

  async function submitDecision(decision) {
    const reason = reasonInput.value.trim();

    // Validate BEFORE disabling controls. A blank reason leaves the case pending.
    if (!reason || reason.length > 1000) {
      feedback.textContent = "Enter a customer-visible reason (1–1000 characters).";
      reasonInput.focus();
      return;
    }

    if (!window.confirm(`Mark case ${caseId} as ${decision}?`)) return;

    approve.disabled = true;
    reject.disabled = true;
    reasonInput.disabled = true;
    feedback.textContent = "Saving decision…";

    try {
      const result = await api(`/review/${encodeURIComponent(caseId)}`, {
        method: "POST",
        body: { decision, reason },
      });

      const saved = result?.case;
      if (saved?.status !== decision) {
        throw new Error("Unexpected response. Refresh the review queue to verify.");
      }

      await refreshQueue(`Case ${caseId}: ${saved.status}.`);
    } catch (error) {
      if (error.status === 401) return logout();
      if (error.status === 409) {
        await refreshQueue(`Case ${caseId} is no longer pending.`);
        return;
      }

      feedback.textContent = error.message || "Could not save decision.";
      approve.disabled = false;
      reject.disabled = false;
      reasonInput.disabled = false;
    }
  }

  approve.addEventListener("click", () => void submitDecision("approved"));
  reject.addEventListener("click", () => void submitDecision("rejected"));
  return card;
}

async function loadReview(notice = "") {
  const list = $("#review-list");
  if (!list) return;
  list.replaceChildren(element("div", "empty", "Loading…"));

  try {
    const data = await api("/review");
    const rows = Array.isArray(data) ? data : data?.cases || [];
    list.replaceChildren();

    if (notice) list.append(element("div", "meta", notice));
    if (!rows.length) {
      list.append(element("div", "empty", "No pending cases."));
      return;
    }
    for (const record of rows) list.append(reviewerCard(record, loadReview));
  } catch (error) {
    if (error.status === 401) return logout();
    const message = error.status === 403 ? "Not authorized." : `Failed: ${error.message}`;
    list.replaceChildren(element("div", "empty", message));
  }
}


/* ---------- Boot ---------- */

async function boot() {
  try {
    const query = new URLSearchParams(location.search);
    const hash = new URLSearchParams(location.hash.replace(/^#/, ""));

    const authError = query.get("error") || hash.get("error");
    if (authError) {
      const detail = query.get("error_description") || hash.get("error_description");
      clearPkce();
      history.replaceState({}, document.title, location.pathname);
      bootError(`Login error: ${detail || authError}`);
      return;
    }

    const code = query.get("code") || hash.get("code");
    if (code) {
      const state = query.get("state") || hash.get("state");
      try {
        await exchangeCode(code, state);
      } finally {
        clearPkce();
        history.replaceState({}, document.title, location.pathname);
      }
    }

    const token = tokens()?.access_token;
    const claims = displayClaims(token);
    if (!token || !claims.exp || claims.exp * 1000 <= Date.now()) {
      sessionStorage.removeItem(STORAGE.tokens);
      await login();
      return;
    }

    sessionStorage.removeItem(STORAGE.authLoop);

    const who = $("#who");
    if (who) who.textContent = claims.email || claims.username || claims.sub || "signed in";

    const rawGroups = claims["cognito:groups"];
    const groups = Array.isArray(rawGroups)
      ? rawGroups
      : String(rawGroups || "").split(/[\s,]+/).filter(Boolean);

    const tabs = $("#tabs");
    if (tabs) tabs.hidden = false;

    const reviewerTab = $("#tab-review");
    if (reviewerTab) reviewerTab.hidden = !groups.includes("SupportReviewers");

    const signout = $("#signout");
    signout?.classList.remove("hidden");

    if (!initialized) {
      signout?.addEventListener("click", logout);

      document.querySelectorAll("nav.tabs button[data-tab]").forEach((tab) => {
        tab.addEventListener("click", () => showTab(tab.dataset.tab));
      });

      $("#chat-form")?.addEventListener("submit", (event) => {
        event.preventDefault();
        if (activeChat) return;

        const input = $("#chat-input");
        const message = input?.value.trim();
        if (!message) return;

        input.value = "";
        void sendChat(message);
      });

      initialized = true;
    }

    const input = $("#chat-input");
    if (input) {
      input.disabled = false;
      input.focus();
    }
    const send = $("#chat-send");
    if (send) send.disabled = false;
    showTab("chat");

  } catch (error) {
    bootError(`Unable to start Samimai: ${error.message}`);
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => void boot(), { once: true });
} else {
  void boot();
}
