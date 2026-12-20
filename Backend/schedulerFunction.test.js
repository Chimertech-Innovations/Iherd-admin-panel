"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function fixture(overrides = {}, check = {}) {
  const calls = [];
  const env = { GCLOUD_PROJECT: "auth-b404a",
    NOTIFICATION_BACKEND_URL: "https://iherdadminpanel.onrender.com", ...overrides };
  const context = {
    exports: {}, process: { env }, console: { log() {} }, AbortSignal,
    require(name) {
      if (name === "firebase-functions/params") return { defineSecret: () => ({ value: () => "fixture" }) };
      if (name === "firebase-functions/v2/scheduler") return { onSchedule: (options, invoke) => ({ options, invoke }) };
      throw Error("Unexpected dependency");
    },
    async fetch(url, options) {
      const action = new URL(url).pathname.split("/").pop();
      calls.push(action);
      assert.equal(options.redirect, "error");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.Authorization, "Bearer fixture");
      if (check.timeout) throw new Error("timeout");
      return { ok: true, json: async () => ({
        success: true, protocol: 1, projectId: env.GCLOUD_PROJECT, embeddedDisabled: true,
        externalEnabled: true, ...check,
      }) };
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("./functions/index.js"), "utf8"), context);
  return { ...context.exports.dispatchScheduledNotifications, calls };
}

test("runtime and scheduler probe default are safe for handover", async () => {
  assert.equal(require("./firebase.json").functions.runtime, "nodejs22");
  assert.equal(require("./functions/package.json").engines.node, "22");
  assert.equal(require("./functions/package-lock.json").packages[""].engines.node, "22");
  const { options, invoke, calls } = fixture();
  assert.equal(options.region, "asia-south1");
  assert.equal(options.retryCount, 3);
  await invoke();
  assert.deepEqual(calls, ["scheduler-check"]);
});

test("invalid origin, project or mode cannot receive the scheduler credential", async () => {
  for (const settings of [{NOTIFICATION_BACKEND_URL:"http://other.invalid"},
    {GCLOUD_PROJECT:"wrong-project"}, {NOTIFICATION_DISPATCH_MODE:"oops"}]) {
    const f = fixture(settings);
    await assert.rejects(f.invoke());
    assert.equal(f.calls.length, 0);
  }
});

test("dispatch requires a successful authenticated probe with exclusive ownership", async () => {
  const live = { NOTIFICATION_DISPATCH_MODE: "dispatch" };
  for (const check of [{timeout:true}, {externalEnabled:false}, {embeddedDisabled:false},
    {projectId:"wrong-project"}, {protocol:0}, {success:false}]) {
    const f = fixture(live, check);
    await assert.rejects(f.invoke());
    assert.deepEqual(f.calls, ["scheduler-check"]);
  }
  const f = fixture(live);
  await f.invoke();
  assert.deepEqual(f.calls, ["scheduler-check", "run-due"]);
});
