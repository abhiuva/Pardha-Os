import { expect, test } from "@playwright/test";

// Mocked API-contract tests only. These do not prove live model inference,
// backend tenant isolation, or connector execution.
const businesses = [
  { business_id: "business-a", business_name: "DP360" },
  { business_id: "business-b", business_name: "EatOnTime" },
];

function scopedRecords(businessId) {
  return {
    goals: [{ goal_id: `goal-${businessId}`, business_id: businessId, title: businessId === "business-a" ? "Acquire pilot customers" : "Launch three schools", current_status: "active", department: "CEO", risk_level: "medium", progress: 40 }],
    tasks: [{ task_id: `task-${businessId}`, business_id: businessId, title: businessId === "business-a" ? "Prepare pilot brief" : "Confirm school onboarding", status: "open", assigned_agent: "PM" }],
    executions: [{ execution_id: `execution-${businessId}`, business_id: businessId, status: "completed", current_stage: "verified", progress: 100 }],
    approvals: [{ approval_id: `approval-${businessId}`, plan_id: `plan-${businessId}`, business_id: businessId, title: "Publish external campaign", detail: "External write preview", risk_level: "high", approval_type: "external_write", status: "pending" }],
    conversations: [],
  };
}

function executiveResult(businessId, message = "What should I focus on today?") {
  return {
    conversation: { conversation_id: `conversation-${businessId}`, business_id: businessId, title: message },
    user_message: { message_id: "message-user", business_id: businessId, role: "user", content: message },
    assistant_message: { message_id: "message-assistant", business_id: businessId, role: "assistant", content: `Prioritize ${businessId} pilot conversion.` },
    timeline: [{ timeline_event_id: `timeline-${businessId}`, event_type: "completed", title: `${businessId} response verified`, detail: "Business-scoped response completed." }],
    response: {
      executive_summary: `Prioritize ${businessId} pilot conversion.`,
      reasoning_provider: "openai",
      reasoning_metadata: { model: "gpt-test", fallback_used: false },
      evidence: [{ source: "live_goals", detail: `1 active goal for ${businessId}` }],
      capabilities_used: [{ capability_id: "ceo.executive-review", name: "Executive Review", status: "completed" }],
      next_recommended_actions: [{ label: "Delegate pilot brief", intent: "create_objective" }],
    },
  };
}

function securityFixture(options, businessId) {
  const security = {
    password_hashing: "pbkdf2",
    authorization_enforced: options.legacyApprovalFlags === true || options.delegationAuthorized === true,
    authenticated_approval_identity: options.legacyApprovalFlags === true,
  };
  if (options.delegationAuthorized) {
    security.delegation_authorization = {
      authenticated_identity: true,
      business_scope_enforced: true,
      objective_creation_allowed: true,
      business_id: businessId,
    };
  }
  return security;
}

async function installApi(page, options = {}) {
  let commandCalls = 0;
  let delegationCalls = 0;
  let approvalCalls = 0;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api/, "");
    const businessId = url.searchParams.get("business_id") || "business-a";
    const records = scopedRecords(businessId);
    const json = (payload, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

    if (path === "/auth/session") return json({ authenticated: true, user: { user_id: "founder-1", email: "founder@example.test", full_name: "Founder", role: "Founder", status: "active" } });
    if (path === "/auth/security") return json(securityFixture(options, businessId));
    if (path === "/businesses") return json(businesses);
    if (path === "/context/current") return json({ active_business: businesses[0], counts: {} });
    if (path === "/planning/goals") return json(records.goals);
    if (path === "/tasks") return json(options.mixedBusinessTasks ? [...records.tasks, scopedRecords("business-b").tasks[0]] : records.tasks);
    if (path === "/runtime/executions") return json(records.executions);
    if (path === "/planning/approvals") return json(records.approvals);
    if (path === "/conversations" && request.method() === "GET") return json(records.conversations);
    if (path === "/conversations/stream") {
      commandCalls += 1;
      if (options.commandDelay) await new Promise((resolve) => setTimeout(resolve, options.commandDelay));
      if (options.providerFailure) return json({ detail: "Reasoning provider unavailable; no fallback configured." }, 503);
      const body = request.postDataJSON();
      const result = executiveResult(options.commandResponseBusiness || body.business_id, body.message);
      return route.fulfill({ status: 200, contentType: "application/x-ndjson", body: `${JSON.stringify({ phase: "thinking", message: `Analyzing ${body.business_id}` })}\n${JSON.stringify({ phase: "completed", result })}\n` });
    }
    if (path === "/objectives" && request.method() === "POST") {
      delegationCalls += 1;
      const body = request.postDataJSON();
      if (options.delegationDelay) await new Promise((resolve) => setTimeout(resolve, options.delegationDelay));
      const responseBusiness = options.delegationResponseBusiness || body.business_id;
      return json({
        objective: { objective_id: "objective-1", business_id: responseBusiness, title: body.title },
        tasks: [{ task_id: "delegated-task-1", business_id: responseBusiness, title: "Delegated task" }],
      }, 201);
    }
    if (/^\/planning\/plans\/[^/]+\/(approve|reject)$/.test(path)) {
      approvalCalls += 1;
      return json({ plan: { business_id: businessId } });
    }
    return json([]);
  });
  return {
    commandCalls: () => commandCalls,
    delegationCalls: () => delegationCalls,
    approvalCalls: () => approvalCalls,
  };
}

async function installControlledStream(page) {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url, window.location.origin);
      if (url.pathname !== "/api/conversations/stream") return originalFetch(input, init);
      const request = JSON.parse(init.body);
      const encoder = new TextEncoder();
      const result = {
        conversation: { conversation_id: "stream-a", business_id: request.business_id, title: request.message },
        assistant_message: { message_id: "assistant-a", business_id: request.business_id, role: "assistant", content: "Stale stream result" },
        timeline: [{ timeline_event_id: "stale-final", event_type: "completed", title: "Stale final event" }],
        response: { executive_summary: "Stale stream result", reasoning_provider: "openai", reasoning_metadata: { model: "gpt-test", fallback_used: false }, evidence: [], capabilities_used: [], next_recommended_actions: [] },
      };
      const stream = new ReadableStream({
        start(controller) {
          let closed = false;
          const first = setTimeout(() => {
            if (!closed) controller.enqueue(encoder.encode(`${JSON.stringify({ phase: "thinking", message: `Analyzing ${request.business_id}` })}\n`));
          }, 25);
          const final = setTimeout(() => {
            if (closed) return;
            controller.enqueue(encoder.encode(`${JSON.stringify({ phase: "completed", result })}\n`));
            controller.close();
            closed = true;
          }, 350);
          init.signal?.addEventListener("abort", () => {
            if (closed) return;
            closed = true;
            clearTimeout(first);
            clearTimeout(final);
            controller.error(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } }));
    };
  });
}

async function openConsole(page) {
  await page.goto("/ceo-agent?session=test-session");
  await expect(page.getByTestId("ceo-console")).toBeVisible();
}

test("switches business context without leaking the previous workspace", async ({ page }) => {
  await installApi(page);
  await openConsole(page);
  await expect(page.getByText("Acquire pilot customers")).toBeVisible();
  await page.getByTestId("business-switcher").selectOption("business-b");
  await expect(page.getByText("Launch three schools")).toBeVisible();
  await expect(page.getByText("Acquire pilot customers")).not.toBeVisible();
});

test("discards a Business A command that completes after switching to Business B", async ({ page }) => {
  await installApi(page, { commandDelay: 300 });
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await page.getByTestId("business-switcher").selectOption("business-b");
  await expect(page.getByText("Launch three schools")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page.getByTestId("executive-response")).not.toBeVisible();
  await expect(page.getByText(/Executive response completed/)).not.toBeVisible();
});

test("discards a delayed Business A failure after switching to Business B", async ({ page }) => {
  await installApi(page, { commandDelay: 300, providerFailure: true });
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await page.getByTestId("business-switcher").selectOption("business-b");
  await expect(page.getByText("Launch three schools")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page.getByText("Reasoning provider unavailable")).not.toBeVisible();
  await expect(page.getByTestId("executive-response")).not.toBeVisible();
});

test("removes partial stream events and blocks delayed stream completion after a business switch", async ({ page }) => {
  await installControlledStream(page);
  await installApi(page);
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await expect(page.getByText("Analyzing business-a")).toBeVisible();
  await page.getByTestId("business-switcher").selectOption("business-b");
  await expect(page.getByText("Analyzing business-a")).not.toBeVisible();
  await page.waitForTimeout(400);
  await expect(page.getByText("Stale stream result")).not.toBeVisible();
  await expect(page.getByText("Stale final event")).not.toBeVisible();
});

test("discards stale delegation completion after switching businesses", async ({ page }) => {
  await installApi(page, { delegationAuthorized: true, delegationDelay: 300 });
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await expect(page.getByTestId("delegate-objective")).toBeEnabled();
  await page.getByTestId("delegate-objective").click();
  await page.getByTestId("business-switcher").selectOption("business-b");
  await expect(page.getByText("Launch three schools")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page.getByText(/Delegated 1 internal task/)).not.toBeVisible();
  await expect(page.getByText("Delegated task", { exact: true })).not.toBeVisible();
});

test("blocks internal delegation without server-attested business authorization", async ({ page }) => {
  const api = await installApi(page);
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await expect(page.getByTestId("delegate-objective")).toBeDisabled();
  await expect(page.getByTestId("delegation-disabled")).toContainText("PE0OM-76/77");
  expect(api.delegationCalls()).toBe(0);
});

test("rejects delegation results owned by another business", async ({ page }) => {
  await installApi(page, { delegationAuthorized: true, delegationResponseBusiness: "business-b" });
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await page.getByTestId("delegate-objective").click();
  await expect(page.getByTestId("ceo-error")).toContainText("cross_business_response");
  await expect(page.getByText(/Delegated 1 internal task/)).not.toBeVisible();
});

test("fails closed when a workspace API returns cross-business records", async ({ page }) => {
  await installApi(page, { mixedBusinessTasks: true });
  await openConsole(page);
  await expect(page.getByTestId("ceo-error")).toContainText("cross_business_response");
  await expect(page.getByText("Confirm school onboarding")).not.toBeVisible();
});

test("rejects a command response owned by another business", async ({ page }) => {
  await installApi(page, { commandResponseBusiness: "business-b" });
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await expect(page.getByTestId("ceo-error")).toContainText("cross_business_response");
  await expect(page.getByTestId("executive-response")).not.toBeVisible();
});

test("keeps approval actions disabled without complete server attestation", async ({ page }) => {
  const api = await installApi(page, { legacyApprovalFlags: true });
  await openConsole(page);
  await page.getByRole("button", { name: /Approvals/ }).click();
  await expect(page.getByText(/second authorized human/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Reject" })).toBeDisabled();
  expect(api.approvalCalls()).toBe(0);
});

test("deduplicates an in-flight executive command", async ({ page }) => {
  const api = await installApi(page, { commandDelay: 250 });
  await openConsole(page);
  await page.getByTestId("send-command").dblclick();
  await expect(page.getByTestId("executive-response")).toBeVisible();
  expect(api.commandCalls()).toBe(1);
});

test("surfaces provider failure without fabricating a response", async ({ page }) => {
  await installApi(page, { providerFailure: true });
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await expect(page.getByTestId("ceo-error")).toContainText("Reasoning provider unavailable");
  await expect(page.getByTestId("executive-response")).not.toBeVisible();
});

test("renders evidence and provider metadata and captures critical viewports", async ({ page }, testInfo) => {
  await installApi(page);
  await openConsole(page);
  await page.getByTestId("send-command").click();
  await expect(page.getByTestId("executive-response")).toContainText("gpt-test");
  await expect(page.getByTestId("executive-response")).toContainText("live_goals");
  await page.screenshot({ path: testInfo.outputPath("ceo-console-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("executive-command")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("ceo-console-mobile.png"), fullPage: true });
});
