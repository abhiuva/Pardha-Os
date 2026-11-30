import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  approvalIdentityIsEnforced,
  decidePlanApproval,
  delegateObjective,
  delegationAuthorizationIsEnforced,
  loadCeoWorkspace,
  PardhaApiError,
  streamExecutiveCommand,
} from "./api";

const emptyWorkspace = () => ({
  goals: [], tasks: [], executions: [], approvals: [], conversations: [], security: null,
});

function errorView(error) {
  return {
    message: error?.message || "The request failed.",
    code: error?.code || "unknown_error",
    status: error?.status || 0,
  };
}

function isAbort(error) {
  return error?.name === "AbortError";
}

export function useCeoWorkspace({ businesses, initialBusinessId, token }) {
  const [businessId, setBusinessId] = useState(initialBusinessId || businesses[0]?.business_id || "");
  const [workspace, setWorkspace] = useState(emptyWorkspace);
  const [command, setCommand] = useState("What should I focus on today?");
  const [response, setResponse] = useState(null);
  const [timeline, setTimeline] = useState([]);
  const [status, setStatus] = useState("idle");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");
  const contextRef = useRef({ generation: 0, businessId: "", token: "" });
  const controllers = useRef(new Set());
  const inFlight = useRef(new Set());
  const mounted = useRef(true);

  const abortPending = useCallback(() => {
    for (const controller of controllers.current) controller.abort();
    controllers.current.clear();
  }, []);

  const invalidateContext = useCallback((nextBusinessId, nextToken) => {
    abortPending();
    inFlight.current.clear();
    contextRef.current = {
      generation: contextRef.current.generation + 1,
      businessId: nextBusinessId,
      token: nextToken,
    };
  }, [abortPending]);

  const clearBusinessState = useCallback(() => {
    setWorkspace(emptyWorkspace());
    setResponse(null);
    setTimeline([]);
    setStatus("idle");
    setError(null);
    setNotice("");
  }, []);

  const beginOperation = useCallback(() => {
    const context = contextRef.current;
    if (!context.businessId || !context.token) return null;
    const controller = new AbortController();
    controllers.current.add(controller);
    return { ...context, controller };
  }, []);

  const operationIsCurrent = useCallback((operation) => {
    const context = contextRef.current;
    return mounted.current
      && operation
      && !operation.controller.signal.aborted
      && operation.generation === context.generation
      && operation.businessId === context.businessId
      && operation.token === context.token;
  }, []);

  const finishOperation = useCallback((operation) => {
    if (operation) controllers.current.delete(operation.controller);
  }, []);

  const refresh = useCallback(async ({ preserveStatus = false } = {}) => {
    const operation = beginOperation();
    if (!operation) return;
    if (!preserveStatus) setStatus("loading");
    setError(null);
    try {
      const next = await loadCeoWorkspace({
        businessId: operation.businessId,
        token: operation.token,
        signal: operation.controller.signal,
      });
      if (!operationIsCurrent(operation)) return;
      setWorkspace(next);
      setStatus("idle");
    } catch (nextError) {
      if (isAbort(nextError) || !operationIsCurrent(operation)) return;
      setWorkspace(emptyWorkspace());
      setError(errorView(nextError));
      setStatus("error");
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, finishOperation, operationIsCurrent]);

  const selectBusiness = useCallback((nextBusinessId) => {
    if (!nextBusinessId || nextBusinessId === contextRef.current.businessId) return;
    invalidateContext(nextBusinessId, contextRef.current.token || token);
    clearBusinessState();
    setBusinessId(nextBusinessId);
  }, [clearBusinessState, invalidateContext, token]);

  useEffect(() => {
    if (!businessId && businesses[0]?.business_id) selectBusiness(businesses[0].business_id);
  }, [businessId, businesses, selectBusiness]);

  useEffect(() => {
    if (contextRef.current.businessId !== businessId || contextRef.current.token !== token) {
      invalidateContext(businessId, token);
      clearBusinessState();
    }
    if (businessId && token) refresh();
    return abortPending;
  }, [abortPending, businessId, clearBusinessState, invalidateContext, refresh, token]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      invalidateContext(contextRef.current.businessId, contextRef.current.token);
    };
  }, [invalidateContext]);

  const send = useCallback(async () => {
    const message = command.trim();
    if (!businessId || !message) return;
    const executionKey = `${businessId}:${message.toLowerCase()}`;
    if (inFlight.current.has(executionKey)) {
      setError(errorView(new PardhaApiError("This command is already running.", { status: 409, code: "duplicate_execution" })));
      return;
    }
    const operation = beginOperation();
    if (!operation || operation.businessId !== businessId) return;
    inFlight.current.add(executionKey);
    setStatus("thinking");
    setError(null);
    setNotice("");
    setTimeline([]);
    try {
      const result = await streamExecutiveCommand({
        businessId: operation.businessId,
        message,
        token: operation.token,
        signal: operation.controller.signal,
        onEvent: (event) => {
          if (!operationIsCurrent(operation)) return;
          setTimeline((current) => [...current, event]);
          if (event.phase) setStatus(event.phase === "completed" ? "idle" : event.phase);
        },
      });
      if (!operationIsCurrent(operation)) return;
      setResponse(result);
      setTimeline(result.timeline || []);
      setNotice("Executive response completed from the live conversation API.");
      await refresh({ preserveStatus: true });
      if (operationIsCurrent(operation)) setStatus("idle");
    } catch (nextError) {
      if (isAbort(nextError) || !operationIsCurrent(operation)) return;
      setError(errorView(nextError));
      setStatus("error");
    } finally {
      inFlight.current.delete(executionKey);
      finishOperation(operation);
    }
  }, [beginOperation, businessId, command, finishOperation, operationIsCurrent, refresh]);

  const delegationEnabled = delegationAuthorizationIsEnforced(workspace.security, businessId);

  const delegate = useCallback(async () => {
    if (!delegationAuthorizationIsEnforced(workspace.security, businessId)) {
      setError(errorView(new PardhaApiError(
        "Delegation is disabled until the server attests authenticated business ownership and objective-creation authority.",
        { status: 403, code: "delegation_authorization_unverified" },
      )));
      return;
    }
    const summary = response?.response?.executive_summary || response?.assistant_message?.content;
    if (!summary || !businessId) return;
    const operation = beginOperation();
    if (!operation || operation.businessId !== businessId) return;
    setStatus("executing");
    setError(null);
    try {
      const result = await delegateObjective({
        businessId: operation.businessId,
        token: operation.token,
        signal: operation.controller.signal,
        title: command.trim().slice(0, 120),
        description: summary,
      });
      if (!operationIsCurrent(operation)) return;
      setNotice(`Delegated ${result.tasks.length} internal task(s). No external write was performed.`);
      await refresh({ preserveStatus: true });
      if (operationIsCurrent(operation)) setStatus("idle");
    } catch (nextError) {
      if (isAbort(nextError) || !operationIsCurrent(operation)) return;
      setError(errorView(nextError));
      setStatus("error");
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, businessId, command, finishOperation, operationIsCurrent, refresh, response, workspace.security]);

  const approvalEnabled = approvalIdentityIsEnforced(workspace.security, businessId);

  const decide = useCallback(async (approval, decision) => {
    if (!approvalIdentityIsEnforced(workspace.security, businessId)) {
      setError(errorView(new PardhaApiError(
        "Approval is disabled until the server attests exact-action authority and a second authorized human.",
        { status: 403, code: "approval_identity_unverified" },
      )));
      return;
    }
    if (approval.business_id !== businessId) {
      setError(errorView(new PardhaApiError("Approval does not belong to the active business.", { status: 403, code: "cross_business_approval" })));
      return;
    }
    const operation = beginOperation();
    if (!operation || operation.businessId !== businessId) return;
    setStatus("executing");
    setError(null);
    try {
      await decidePlanApproval({
        planId: approval.plan_id,
        businessId: operation.businessId,
        decision,
        token: operation.token,
        signal: operation.controller.signal,
      });
      if (!operationIsCurrent(operation)) return;
      setNotice(`Approval ${decision} recorded by the server-attested authorized human.`);
      await refresh({ preserveStatus: true });
      if (operationIsCurrent(operation)) setStatus("idle");
    } catch (nextError) {
      if (isAbort(nextError) || !operationIsCurrent(operation)) return;
      setError(errorView(nextError));
      setStatus("error");
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, businessId, finishOperation, operationIsCurrent, refresh, workspace.security]);

  const activeBusiness = useMemo(
    () => businesses.find((business) => business.business_id === businessId) || null,
    [businessId, businesses],
  );

  return {
    activeBusiness, businessId, setBusinessId: selectBusiness, workspace, command, setCommand,
    response, timeline, status, error, notice, refresh, send, delegate, decide,
    approvalEnabled,
    delegationEnabled,
    delegationDisabledReason: delegationEnabled
      ? ""
      : "Delegation is locked until PE0OM-76/77 provides authenticated, business-scoped objective authority.",
  };
}
