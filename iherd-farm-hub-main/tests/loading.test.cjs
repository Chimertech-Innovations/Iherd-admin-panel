const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");

function load(file) {
  const source = fs.readFileSync(path.join(__dirname, "../src/components", file), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => {
    if (name === "@/lib/utils") return { cn: (...classes) => classes.filter(Boolean).join(" ") };
    if (name.startsWith("@/components/ui/")) return {};
    return require(name);
  });
  return exports;
}

test("only the pending card shows a spinner and ready zero values remain visible", () => {
  const { Card } = load("ui/card.tsx");
  const render = (loading) => renderToStaticMarkup(
    React.createElement(React.Fragment, null,
      React.createElement(Card, { loading, loadingLabel: "Loading orders" }, "12 orders"),
      React.createElement(Card, { loading: false }, "0 coupons"),
    ),
  );
  const pending = render(true);
  assert.match(pending, /Loading orders/);
  assert.equal(pending.match(/role="status"/g).length, 1);
  assert.match(pending, /0 coupons/);
  assert.doesNotMatch(pending, /12 orders/);
  const ready = render(false);
  assert.match(ready, /12 orders/);
  assert.doesNotMatch(ready, /role="status"/);
});

test("an in-flight query does not render a page-level loading banner", async () => {
  const { ActiveQueryStatus } = load("admin/LoadingState.tsx");
  const client = new QueryClient();
  const request = client.fetchQuery({ queryKey: ["orders"], queryFn: async () => [] });
  assert.equal(client.isFetching(), 1);
  const html = renderToStaticMarkup(
    React.createElement(QueryClientProvider, { client }, React.createElement(ActiveQueryStatus)),
  );
  assert.equal(html, "");
  await request;
  client.clear();
});
