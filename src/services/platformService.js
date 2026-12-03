import { supabase } from "../lib/supabase";
import { requireSession, refreshRejectedSession } from "./authSessionService";
import { authIssue, classifyAuthError, withAuthDeadline } from "../utils/authErrors";
import { normalizeApiBaseUrl } from "../shared/apiBaseUrl.mjs";

let snapshot = null;
export const getPermissionSnapshot = () => snapshot;
export const tenantHeaders = () => ({
  ...(snapshot?.organizationId ? { "X-Organization-Id": snapshot.organizationId } : {}),
  ...(snapshot?.storeId ? { "X-Store-Id": snapshot.storeId } : {}),
});
export const getAccessCacheScope = () => snapshot?.userId && snapshot?.organizationId
  ? `${snapshot.userId}:${snapshot.organizationId}:${snapshot.storeId || "all"}` : "";
export function setPermissionSnapshot(value) {
  const previous = JSON.stringify(snapshot);
  snapshot = value;
  if (previous !== JSON.stringify(value) && typeof window !== "undefined") window.dispatchEvent(new Event("promopilot:access-changed"));
}

export const ACCESS_REQUEST_POLICY = Object.freeze({ attemptTimeoutMs: 90000, totalTimeoutMs: 120000, retryDelayMs: 1000 });
const cancelled = () => Object.assign(new Error("Pedido cancelado."), { name: "AbortError" });
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(cancelled()); return; }
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(cancelled()); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function platformRequest(path, { method = "GET", body, signal } = {}) {
  const API = normalizeApiBaseUrl(process.env.REACT_APP_API_BASE_URL, typeof window !== "undefined" ? window.location.hostname : "");
  const accessRead = method === "GET" && path === "/api/access";
  const operationController = new AbortController(), started = Date.now();
  const abortOperation = () => operationController.abort();
  if (signal?.aborted) throw cancelled();
  signal?.addEventListener("abort", abortOperation, { once: true });
  let phase = "session", attempt = 0;
  async function sendAttempt(session, controller) {
    phase = "api_headers";
    const response = await fetch(`${API}${path}`, {
      method, cache: "no-store", signal: controller.signal,
      headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (controller.signal.aborted) throw cancelled();
    if (response.status === 401) return { unauthorized: true };
    if (response.status === 403) throw authIssue("PERMISSION_DENIED", 403);
    if (response.status >= 500 || [408, 429].includes(response.status)) {
      const retryAfter = response.headers?.get?.("retry-after");
      const delay = /^\d+$/.test(retryAfter || "") ? Number(retryAfter) * 1000 : Date.parse(retryAfter || "") - Date.now();
      throw Object.assign(authIssue("NETWORK_ERROR", response.status), {
        retryAfterMs: Number.isFinite(delay) && delay > 0 ? Math.max(ACCESS_REQUEST_POLICY.retryDelayMs, delay) : ACCESS_REQUEST_POLICY.retryDelayMs,
      });
    }
    if (response.status === 404 && path === "/api/access") {
      throw Object.assign(new Error("A API de acesso não está disponível. Contacte o suporte para verificar a publicação da aplicação."), { status: 404, code: "ACCESS_API_NOT_DEPLOYED" });
    }
    phase = "api_body";
    let payload;
    try { payload = await response.json(); }
    catch { throw Object.assign(new Error("A API não devolveu uma resposta válida. Tenta novamente ou contacta o suporte."), { code: "API_INVALID_RESPONSE" }); }
    if (controller.signal.aborted) throw cancelled();
    if (!response.ok || payload?.ok === false || !payload || typeof payload !== "object") {
      throw Object.assign(new Error("Não foi possível concluir esta operação. Verifique os dados e tente novamente."), { status: response.status, code: "API_REQUEST_FAILED" });
    }
    return { payload };
  }
  async function run() {
    const operationSignal = operationController.signal;
    let session = await requireSession(operationSignal), refreshed = false, retried = false;
    const userId = session.user?.id;
    while (!operationSignal.aborted) {
      attempt += 1;
      const controller = new AbortController();
      const abort = () => controller.abort();
      operationSignal.addEventListener("abort", abort, { once: true });
      let transient, retryDelay = ACCESS_REQUEST_POLICY.retryDelayMs;
      try {
        const result = await withAuthDeadline(sendAttempt(session, controller), accessRead ? ACCESS_REQUEST_POLICY.attemptTimeoutMs : 20000, operationSignal);
        if (!result.unauthorized) return result.payload;
      } catch (error) {
        if (operationSignal.aborted || error?.code?.startsWith("API_") || error?.code === "ACCESS_API_NOT_DEPLOYED") throw error;
        const issue = classifyAuthError(error);
        retryDelay = issue.retryAfterMs || retryDelay;
        // Only this idempotent permission read gets one transient retry. Never
        // replay context changes/CEO writes or treat a denial as a network error.
        if (!accessRead || retried || issue.kind !== "network_error" || retryDelay > 30000) throw issue;
        transient = true; retried = true;
      } finally {
        controller.abort(); operationSignal.removeEventListener("abort", abort);
      }
      if (transient) {
        phase = "retry_delay"; await pause(retryDelay, operationSignal);
        phase = "session";
        const current = await requireSession(operationSignal);
        if (current.user?.id !== userId) throw authIssue("SESSION_CHANGED");
        session = current;
      } else {
        if (refreshed || !["GET", "HEAD"].includes(method)) throw authIssue("API_SESSION_REJECTED", 401);
        refreshed = true; phase = "session_refresh";
        session = await refreshRejectedSession(session, operationSignal);
      }
    }
    throw cancelled();
  }
  try {
    const operation = run();
    // One wall-clock budget includes session lookup, HTTP attempts, refresh and
    // backoff. Even a transport that ignores AbortSignal cannot hang this call.
    return await (accessRead ? withAuthDeadline(operation, ACCESS_REQUEST_POLICY.totalTimeoutMs, signal) : operation);
  } catch (error) {
    if (signal?.aborted || error?.code?.startsWith("API_") || error?.code === "ACCESS_API_NOT_DEPLOYED") throw error;
    throw Object.assign(classifyAuthError(error), { phase, elapsedMs: Math.max(0, Date.now() - started), attempt });
  } finally {
    operationController.abort(); signal?.removeEventListener("abort", abortOperation);
  }
}
export async function loadAccess(signal) {
  const { context } = await platformRequest("/api/access", { signal });
  if (!context || !Array.isArray(context.organizations) || !Array.isArray(context.stores) || !Array.isArray(context.pages) || !context.permissions || Array.isArray(context.permissions) || typeof context.permissions !== "object") {
    throw Object.assign(new Error("A resposta de permissões é incompatível. Contacte o suporte."), { code: "ACCESS_CONTEXT_INVALID", status: 502 });
  }
  return context;
}
export async function selectAccess(organizationId, storeId) {
  return (await platformRequest("/api/access/context", { method: "POST", body: { organizationId, storeId } })).context;
}
export async function ceoRead(resource, { organizationId, query, status, offset = 0, signal } = {}) {
  const params = new URLSearchParams({ offset: String(offset) });
  if (organizationId) params.set("org", organizationId);
  if (query) params.set("q", query);
  if (status) params.set("status", status);
  return (await platformRequest(`/api/ceo/${resource}?${params}`, { signal })).data;
}
export async function ceoChange(entity, data) {
  return (await platformRequest("/api/ceo/change", { method: "POST", body: { entity, data } })).data;
}

// RLS is the authority. This supplies the same selected organization to legacy direct queries.
export async function currentOrganizationId() {
  if (snapshot?.organizationId) return snapshot.organizationId;
  const { data, error } = await supabase.rpc("platform_access_context");
  if (error) throw error;
  if (!data?.organizationId) throw new Error("Selecione uma organização autorizada.");
  return data.organizationId;
}
