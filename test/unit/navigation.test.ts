import assert from "node:assert/strict";
import test from "node:test";

import { CDPClient } from "../../src/core/cdp-client";
import { Tab } from "../../src/core/tab";

type Handler = (params: Record<string, unknown>) => void;

// A CDP whose Page.navigate answer and document readyState the test controls.
class FakeCDP extends CDPClient {
  listeners = new Map<string, Handler[]>();
  ready_state = "complete";
  constructor(private readonly navigate: () => Record<string, unknown>) {
    super("ws://127.0.0.1:1/devtools/page/X");
  }
  async send(method: string): Promise<any> {
    switch (method) {
      case "Page.navigate":
        return this.navigate();
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "F" } } };
      case "Page.createIsolatedWorld":
        return { executionContextId: 1 };
      case "Runtime.evaluate":
        return { result: { type: "string", value: this.ready_state } };
      default:
        return {};
    }
  }
  on(event: string, handler: Handler): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), handler]);
  }
  off(event: string, handler: Handler): void {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((item) => item !== handler));
  }
  emit(name: string): void {
    for (const handler of this.listeners.get("Page.lifecycleEvent") ?? []) {
      handler({ frameId: "F", name });
    }
  }
  get waiting(): number {
    return (this.listeners.get("Page.lifecycleEvent") ?? []).length;
  }
}

function tab_on(cdp: FakeCDP): Tab {
  const tab = new Tab("ws://127.0.0.1:1/devtools/page/X", { id: "X" });
  Object.assign(tab as any, { _cdp: cdp, _frame_id: "F" });
  return tab;
}

const timers = (): number => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("goto to a #hash of the same document (no loaderId) resolves and drops the pending waiter", async () => {
  for (const waitUntil of ["domcontentloaded", "load", "networkidle2"] as const) {
    const cdp = new FakeCDP(() => ({ frameId: "F" }));
    const before = timers();
    await tab_on(cdp).goto({ url: "https://x.test/#spam", waitUntil, timeout: 2_000 });
    await tick();
    assert.equal(cdp.waiting, 0, `${waitUntil}: lifecycle listener left behind`);
    assert.ok(timers() <= before, `${waitUntil}: navigation timer left behind`);
  }
});

test("goto to a #hash while the document is still loading waits for its event", async () => {
  const cdp = new FakeCDP(() => ({ frameId: "F" }));
  cdp.ready_state = "loading";
  let done = false;
  const navigation = tab_on(cdp).goto({ url: "https://x.test/#spam", waitUntil: "domcontentloaded", timeout: 2_000 }).then(() => { done = true; });
  await tick(100);
  assert.equal(done, false);
  cdp.emit("DOMContentLoaded");
  await navigation;
  assert.equal(cdp.waiting, 0);
});

test("goto to a new document (loaderId) still waits for the lifecycle event", async () => {
  const cdp = new FakeCDP(() => ({ frameId: "F", loaderId: "L" }));
  let done = false;
  const navigation = tab_on(cdp).goto({ url: "https://x.test/other", timeout: 2_000 }).then(() => { done = true; });
  await tick(100);
  assert.equal(done, false, "resolved before the load event");
  cdp.emit("DOMContentLoaded");
  await tick();
  assert.equal(done, false, "resolved on the wrong event");
  cdp.emit("load");
  await navigation;
  assert.equal(cdp.waiting, 0);

  await assert.rejects(tab_on(cdp).goto({ url: "https://x.test/other", timeout: 50 }), /Timeout waiting for navigation: load/);
});

test("a failed goto drops the pending waiter too", async () => {
  const cdp = new FakeCDP(() => ({ frameId: "F", loaderId: "L", errorText: "net::ERR_NAME_NOT_RESOLVED" }));
  const before = timers();
  await assert.rejects(tab_on(cdp).goto({ url: "https://nope.test/", timeout: 2_000 }), /ERR_NAME_NOT_RESOLVED/);
  await tick();
  assert.equal(cdp.waiting, 0);
  assert.ok(timers() <= before);
});
