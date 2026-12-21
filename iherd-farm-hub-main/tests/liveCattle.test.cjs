const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");

test("live cattle snapshots replace rows, handle deletions and stop on unmount", async () => {
  const source = fs
    .readFileSync("src/hooks/useFirebaseData.ts", "utf8")
    .replaceAll("import.meta.env", '({VITE_FIREBASE_API_KEY:"test"})');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  let cleanup,
    next,
    fail,
    fallback,
    unsubscribed = false;
  const cache = new Map();
  const mocks = {
    react: {
      useEffect: (effect) => {
        cleanup = effect();
      },
      useState: (initial) => [
        initial,
        (value) => {
          fallback = value;
        },
      ],
    },
    "@tanstack/react-query": {
      useQueryClient: () => ({ setQueryData: ([key], rows) => cache.set(key, rows) }),
      useQuery: (options) => {
        assert.equal(options.enabled, false);
        return {};
      },
    },
    "firebase/auth": {
      onAuthStateChanged: (_, ready) => {
        ready();
        return () => {};
      },
    },
    "firebase/firestore": {
      collection: (_, path) => path,
      onSnapshot: (path, receive, error) => {
        assert.equal(path, "cattle-marketplace");
        next = receive;
        fail = error;
        return () => {
          unsubscribed = true;
        };
      },
    },
    "../lib/apiClient": { getApiBaseUrlSync: () => "" },
  };
  const hooks = {};
  new Function("exports", "require", outputText)(hooks, (name) => mocks[name] || {});
  hooks.useLiveCattleListings();
  await new Promise((resolve) => setImmediate(resolve));
  for (const status of ["", "approved", "rejected"]) {
    next({ docs: [{ id: "listing", data: () => ({ id: "other", status }) }] });
    assert.deepEqual(cache.get("liveCattleListings"), [{ id: "listing", status }]);
  }
  next({ docs: [] });
  assert.deepEqual(cache.get("liveCattleListings"), []);
  fail(new Error("read unavailable"));
  assert.equal(fallback, true);
  cleanup();
  assert.equal(unsubscribed, true);
  next({ docs: [{ id: "late", data: () => ({}) }] });
  assert.deepEqual(cache.get("liveCattleListings"), []);
});
