// Run with node --test tests/notifications.test.cjs. All HTTP, auth and data are fixtures.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");

function load(file, extra, dependencies, fetch) {
  const text = fs.readFileSync(path.resolve(__dirname, "../src", file), "utf8");
  const { outputText } = ts.transpileModule(
    text.replaceAll("import.meta.env", "({ DEV: false })") + extra,
    {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  );
  const exports = {};
  const resolve = (name) => {
    if (name in dependencies) return dependencies[name];
    if (name.startsWith("@/components/"))
      return new Proxy(
        {},
        {
          get:
            () =>
            ({ children }) =>
              React.createElement("div", null, children),
        },
      );
    if (name.startsWith("@/")) throw Error("Unexpected dependency: " + name);
    return require(name);
  };
  new Function("exports", "require", "fetch", outputText)(exports, resolve, fetch);
  return exports;
}
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));
function fixture() {
  const calls = [];
  const auth = {
    currentUser: { getIdToken: async () => "fixture" },
    authStateReady: async () => {},
  };
  const deps = {
    "@/lib/firebase": { auth, projectId: "demo", isProductionProject: true },
    "@/lib/apiClient": { getApiBaseUrlSync: () => "https://test.invalid" },
    "@/lib/supabase": { supabase: null },
    "@/hooks/useAuth": { useAuth: () => ({ user: { uid: "fixture" } }) },
  };
  const api = load("lib/pushNotificationApi.ts", "", deps, async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body || "{}") });
    return { ok: true, json: async () => ({ success: true, campaigns: [] }) };
  });
  const ui = load(
    "components/admin/MessagingCampaigns.tsx",
    "\nexport {CampaignReports,TargetStep,getCampaignStatus,testMessageBody};",
    { ...deps, "@/lib/pushNotificationApi": api },
    () => {
      throw Error("Unexpected fetch");
    },
  );
  return { api, ui, calls, auth };
}
test("single-device test codes are optional and respect the body limit", () => {
  const { ui } = fixture();
  assert.equal(ui.testMessageBody(" Hello "), "Hello");
  assert.equal(ui.testMessageBody(" Hello ", "123456"), "[123456] Hello");
  assert.equal(ui.testMessageBody("x".repeat(2991), "123456").length, 3000);
  assert.equal(ui.testMessageBody("x".repeat(2992), "123456"), null);
  assert.equal(ui.testMessageBody("x".repeat(3000)).length, 3000);
});
test("All Users describes subscribed devices and exposes all seven language topics", () => {
  const { ui } = fixture();
  const html = render(ui.TargetStep, {
    language: "all",
    topic: "",
    targetType: "segment",
    copiesInOtherLanguages: false,
    onLanguageChange: () => {},
  });
  assert.match(html, /subscribed devices/);
  assert.match(html, /All languages · all_users/);
  for (const code of ["en", "ta", "hi", "id", "kn", "pa", "mr"])
    assert.ok(html.includes("all_users_" + code));
});
test("reports distinguish registrations, unknown membership and FCM acceptance", () => {
  const { ui } = fixture();
  const html = render(ui.CampaignReports, {
    isLoading: false,
    report: {
      registrations: {
        active: 42,
        registeredAccounts: 36,
        totalProfiles: 758,
        byRole: { farmer: 27, seller: 12, veterinarian: 3 },
        byLanguage: { ta: 17, und: 1 },
      },
      acceptedTopics: 5,
      unconfirmed: 2,
    },
  });
  for (const marker of [
    "Active registered devices",
    "Accounts with active devices",
    "App user profiles",
    "36",
    "758",
    "42",
    "27",
    "12",
    "veterinarian",
    "Tamil",
    "17",
    "Topic audience unknown",
    "Completed means FCM accepted",
    "Unconfirmed",
  ])
    assert.ok(html.includes(marker), marker);
  assert.match(render(ui.CampaignReports, { isLoading: false }), /Unknown/);
});
test("Completed, Cancelled and Unconfirmed stay distinct and estimates are never send counts", () => {
  const { ui } = fixture();
  const c = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const table = () =>
    renderToStaticMarkup(
      React.createElement(
        QueryClientProvider,
        { client: c },
        React.createElement(ui.MessagingCampaigns),
      ),
    );
  table();
  const q = c
    .getQueryCache()
    .getAll()
    .find((q) => q.queryKey[0] === "campaigns");
  const campaigns = ["sent", "unconfirmed", "cancelled"].map((status) => ({
    id: status,
    status,
    title: "Fixture",
    message: "Fixture",
    language: "en",
    targetTopic: "qa_only",
    targetType: "topic",
    estimatedAudience: 987654,
    fcmMessageId: status === "sent" ? "accepted" : null,
  }));
  c.setQueryData(q.queryKey, { campaigns, total: 3, totalPages: 1 });
  const html = table();
  for (const marker of ["Completed", "Unconfirmed", "Cancelled", "Topic request"])
    assert.ok(html.includes(marker));
  assert.doesNotMatch(html, /987,?654/);
  c.clear();
});
test("broad publish, schedule and resend require confirmation, cancellation calls only cancel", async () => {
  const { api, calls } = fixture();
  for (const action of ["publish", "schedule"])
    for (const targetType of ["segment", "topic"]) {
      await assert.rejects(
        api.createCampaign({ action, targetType, confirmedProductionSend: false }),
        /Confirm/,
      );
    }
  await assert.rejects(api.sendCampaignAgain("qa", false), /Confirm/);
  assert.equal(calls.length, 0);
  await api.createCampaign({
    action: "schedule",
    targetType: "topic",
    topic: "qa_only",
    confirmedProductionSend: true,
  });
  assert.equal(calls[0].body.confirmedProductionSend, true);
  await api.cancelCampaign("qa");
  assert.equal(calls[1].url, "https://test.invalid/api/campaigns/qa/cancel");
  assert.equal(calls.length, 2);
});
test("language copies cannot target one topic and submission ids survive API serialization", async () => {
  const { api, calls, ui } = fixture();
  const input = { action: "publish", targetType: "topic", topic: "qa_only",
    confirmedProductionSend: true, requestId: "test-id" };
  await assert.rejects(api.createCampaign({ ...input, createLanguageCopies: true }), /segment/);
  assert.equal(calls.length, 0);
  await api.createCampaign(input);
  await api.sendCampaignAgain("test", true, "resend-id");
  assert.deepEqual(calls.map(c => c.body.requestId), ["test-id", "resend-id"]);
  const html = render(ui.TargetStep, { targetType: "segment", language: "all", copiesInOtherLanguages: true });
  assert.match(html, /disabled=""[^>]*>Topic/);
});
test("transient auth failure shares a lookup and never sends anonymous requests", async () => {
  const { api, calls, auth } = fixture();
  let n = 0;
  auth.currentUser.getIdToken = async () => {
    n++;
    throw Object.assign(new Error(), { code: "auth/network-request-failed" });
  };
  await Promise.all([
    assert.rejects(api.listCampaigns({}), api.NotificationAuthNetworkError),
    assert.rejects(api.getCampaignReport(), api.NotificationAuthNetworkError),
  ]);
  assert.equal(n, 1);
  assert.equal(calls.length, 0);
});
