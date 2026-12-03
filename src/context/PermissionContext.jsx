import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "./AuthContext";
import { loadAccess, setPermissionSnapshot } from "../services/platformService";
import { classifyAuthError, logAuthIssue } from "../utils/authErrors";

const PermissionContext = createContext(null);
export function PermissionProvider({ children }) {
  const { user, authStatus, loadingProfile, profileError, updateAccessContext } = useAuth();
  const ready = authStatus === "authenticated" && !loadingProfile && !profileError;
  const [state, setState] = useState({ userId: null, context: null, loading: false, slow: false, error: "", status: "initializing" });
  const generation = useRef(0);
  const activeRequest = useRef(null);
  const invalidate = useCallback(() => { generation.current += 1; activeRequest.current?.controller.abort(); activeRequest.current = null; }, []);
  const refresh = useCallback(() => {
    if (!user?.id || !ready) {
      invalidate();
      setPermissionSnapshot(null);
      setState({ userId: null, context: null, loading: false, error: "", status: "initializing" });
      return;
    }
    // Focus/visibility/polling must share one request. A 30-second poll must
    // never abort an API that is still starting or waiting for permissions.
    if (activeRequest.current?.userId === user.id && !activeRequest.current.controller.signal.aborted) return activeRequest.current.promise;
    invalidate();
    const id = ++generation.current;
    const controller = new AbortController();
    const request = { controller, userId: user.id, promise: null }; activeRequest.current = request;
    // Keep an already-authorized page mounted during background revalidation;
    // errors immediately revoke its UI context, but never its Auth session.
    setState(previous => ({ ...previous, loading: previous.userId !== user.id || !previous.context, slow: false, error: "" }));
    const slowTimer = setTimeout(() => { if (id === generation.current) setState(previous => ({ ...previous, slow: true })); }, 8000);
    request.promise = (async () => {
      try {
        const context = await loadAccess(controller.signal);
        if (id !== generation.current) return;
        setPermissionSnapshot({ ...context, userId: user.id });
        updateAccessContext(user.id, context);
        setState({ userId: user.id, context, loading: false, slow: false, error: "", status: "ready" });
      } catch (error) {
        if (id !== generation.current || controller.signal.aborted) return;
        const issue = classifyAuthError(error);
        logAuthIssue("permissions.load", issue);
        setPermissionSnapshot(null); updateAccessContext(user.id, null);
        setState({ userId: user.id, context: null, loading: false, slow: false,
          error: ["ACCESS_API_NOT_DEPLOYED", "API_INVALID_RESPONSE", "ACCESS_CONTEXT_INVALID"].includes(error.code) ? error.message : issue.message,
          status: issue.kind });
      } finally {
        clearTimeout(slowTimer);
        if (activeRequest.current === request) activeRequest.current = null;
      }
    })();
    return request.promise;
  }, [user?.id, ready, updateAccessContext, invalidate]);
  useEffect(() => {
    setPermissionSnapshot(null);
    setState({ userId: null, context: null, loading: true, error: "", status: "initializing" });
    refresh();
    let lastAutomaticCheck = Date.now();
    const onFocus = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastAutomaticCheck < 1000) return;
      lastAutomaticCheck = Date.now(); refresh();
    };
    const timer = setInterval(onFocus, 30000);
    window.addEventListener("focus", onFocus); document.addEventListener("visibilitychange", onFocus);
    return () => {
      invalidate(); clearInterval(timer);
      window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refresh, invalidate]);
  const context = ready && state.userId === user?.id ? state.context : null;
  const value = useMemo(() => ({
    context, loading: !!user && (!ready || state.loading || state.userId !== user.id), error: state.error, status: state.status,
    loadingMessage: state.slow ? "A verificação está a demorar mais do que o habitual. Aguarda um momento…" : "A verificar permissões…",
    can: permission => context?.permissions?.[permission] === true,
    hasPage: key => context?.pages?.some(page => page.page_key === key) === true,
    refresh,
  }), [context, state, user, ready, refresh]);
  return <PermissionContext.Provider value={value}>{children}</PermissionContext.Provider>;
}
export function usePermissions() {
  const value = useContext(PermissionContext);
  if (!value) throw new Error("usePermissions exige PermissionProvider.");
  return value;
}
