const test = require("node:test");
const assert = require("node:assert/strict");
const { saveCattleReview } = require("../src/lib/saveCattleReview.ts");
const { reviewStatus } = require("../src/lib/cattleReview.ts");
const host = process.env.FIRESTORE_EMULATOR_HOST;

test(
  "cattle approval with two clients and the approved listings endpoint",
  {
    skip: !host,
    timeout: 30000,
  },
  async (t) => {
    const { initializeApp, deleteApp } = await import("firebase/app");
    const {
      getFirestore,
      connectFirestoreEmulator,
      doc,
      setDoc,
      getDoc,
      deleteDoc,
      collection,
      onSnapshot,
      terminate,
    } = await import("firebase/firestore");
    assert.match(host, /^127\.0\.0\.1:\d+$/);
    const projectId = "demo-review-" + Date.now();
    function client(name) {
      const app = initializeApp({ projectId }, name);
      const db = getFirestore(app);
      connectFirestoreEmulator(db, "127.0.0.1", Number(host.split(":")[1]));
      cleanup.push(async () => {
        await terminate(db);
        await deleteApp(app);
      });
      return db;
    }
    const cleanup = [];
    t.after(async () => {
      for (const fn of cleanup.reverse()) await fn();
    });
    const db = client("admin");
    const other = client("other");
    const { Firestore } = require("../../Backend/node_modules/@google-cloud/firestore");
    const backend = new Firestore({ projectId });
    t.after(() => backend.terminate());
    // Run the actual route without starting the production server or its scheduled jobs.
    const source = require("node:fs").readFileSync("../Backend/server.js", "utf8");
    let handle;
    const helpers = source.slice(
      source.indexOf("function extractCleanString("),
      source.indexOf("// REST API to list all Cattle Register"),
    );
    const route = source.slice(
      source.indexOf("function isApprovedCattle("),
      source.indexOf("// REST API to list all Registered Farms"),
    );
    new Function("app", "getFirestore", helpers + route)(
      {
        get: (_, fn) => {
          handle = fn;
        },
      },
      () => backend,
    );
    async function listed() {
      let result;
      await handle(
        {},
        {
          json: (value) => {
            result = value;
          },
        },
      );
      return result.cattle.map((row) => row.id);
    }
    const ref = doc(db, "cattle-marketplace", "sale");
    // Wait for the emulator to accept requests before opening concurrent streams.
    assert.deepEqual(await listed(), []);
    const events = [];
    const stop = onSnapshot(collection(other, "cattle-marketplace"), (snapshot) => {
      events.push(snapshot.empty ? "empty" : reviewStatus(snapshot.docs[0].data()));
    });
    cleanup.push(stop);
    async function expectState(state) {
      for (let i = 0; i < 100 && events.at(-1) !== state; i++)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(events.at(-1), state);
      assert.deepEqual(await listed(), state === "Approved" ? ["sale"] : []);
    }
    async function read() {
      return { ...(await getDoc(ref)).data(), id: ref.id };
    }
    await setDoc(ref, {
      id: "different",
      cattleid: "animal",
      cattleName: { en: "Sample" },
      status: "",
      sellingPrice: 80000,
      isApproved: true,
    });
    await expectState("Pending");
    const initial = await read();
    await setDoc(ref, { status: "pending", sellingPrice: 85000 }, { merge: true });
    const pending = await read();
    await setDoc(ref, { sellingPrice: 90000 }, { merge: true });
    await assert.rejects(saveCattleReview(db, pending, "Approved"), /already changed/);
    await saveCattleReview(db, await read(), "Approved");
    await expectState("Approved");
    await assert.rejects(saveCattleReview(other, initial, "Rejected"), /already changed/);
    await saveCattleReview(db, await read(), "Rejected", "  Check photo ");
    await expectState("Rejected");
    assert.equal((await getDoc(ref)).data().rejectionReason, "Check photo");
    await saveCattleReview(other, await read(), "Approved");
    await expectState("Approved");
    assert.equal((await getDoc(ref)).data().rejectionReason, "");
    // Editing an approved ad in clean-arch resets it to pending.
    await setDoc(ref, { status: "pending", sellingPrice: 95000 }, { merge: true });
    await expectState("Pending");
    await setDoc(ref, { status: " Approved " }, { merge: true });
    await expectState("Approved");
    const approved = await read();
    await deleteDoc(ref);
    await expectState("empty");
    await assert.rejects(saveCattleReview(db, approved, "Rejected"), /already changed/);
    await setDoc(ref, { status: "pending" });
    await expectState("Pending");
    await saveCattleReview(db, await read(), "Rejected");
    await expectState("Rejected");
    assert.equal((await getDoc(ref)).data().rejectionReason, "");
  },
);
