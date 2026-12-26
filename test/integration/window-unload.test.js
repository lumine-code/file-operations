const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("file operation window unload", () => {
  let main, service, directory, plans;

  beforeEach(() => {
    main = require("../../lib/main");
    main.activate();
    service = main.provideFileOperationsExecutor();
    directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "lumine-operation-close-"));
    plans = [];
  });

  afterEach(() => {
    for (const plan of plans) plan.dispose();
    main.deactivate();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function prepare(name, overwrite = false) {
    const result = await service.prepare([
      { kind: "create", path: path.join(directory, name), options: { overwrite } },
    ]);
    assert.equal(result.status, "ready", result.reason);
    plans.push(result.plan);
    return result.plan;
  }

  it("does not import or wait for plans and lets a blocked step retry after cancellation", async (t) => {
    const imported = t.mock.method(main.executor, "importExecutor");
    const close = new AbortController();
    await main.prepareToUnloadWindow(close.signal);
    assert.equal(imported.mock.callCount(), 0);
    const plan = await prepare("late");
    const will = t.mock.fn();
    const did = t.mock.fn();
    service.onWillExecuteStep(will);
    service.onDidExecuteStep(did);
    const blocked = await plan.executeNext();
    assert.equal(blocked.status, "failed");
    assert.deepEqual(blocked.effects, []);
    assert.deepEqual(fs.readdirSync(directory), []);
    assert.equal(will.mock.callCount(), 0);
    assert.equal(did.mock.callCount(), 0);
    close.abort();
    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal(will.mock.callCount(), 1);
    assert.equal(did.mock.callCount(), 1);
  });

  it("retires prepared plans permanently when the service is replaced", async () => {
    const plan = await prepare("retired");
    const close = new AbortController();
    await main.prepareToUnloadWindow(close.signal);
    main.deactivate();
    main.activate();
    close.abort();
    const result = await plan.executeNext();
    assert.equal(result.status, "failed");
    assert.match(result.reason, /deactivated/);
    assert.deepEqual(result.effects, []);
    assert.deepEqual(fs.readdirSync(directory), []);
    service = main.provideFileOperationsExecutor();
    assert.equal((await (await prepare("fresh")).executeNext()).status, "applied");
  });

  for (const fail of [false, true]) {
    it(`drains an overwrite through ${fail ? "rollback" : "commit"} and its completion listeners`, async (t) => {
      const file = path.join(directory, "target");
      fs.writeFileSync(file, "original");
      const plan = await prepare("target", true);
      const other = await prepare("other");
      const publish = Promise.withResolvers();
      const backedUp = Promise.withResolvers();
      const reported = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const link = fs.promises.link.bind(fs.promises);
      t.mock.method(fs.promises, "link", async (from, to) => {
        if (to === file) {
          backedUp.resolve();
          await publish.promise;
          if (fail) throw new Error("publication refused");
        }
        return link(from, to);
      });
      service.onDidExecuteStep(() => {
        reported.resolve();
        return finish.promise;
      });
      const operation = plan.executeNext();
      const close = new AbortController();
      let drained = false;
      try {
        await backedUp.promise;
        const closing = main.prepareToUnloadWindow(close.signal).then(() => (drained = true));
        assert.equal(fs.existsSync(file), false);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(drained, false);
        publish.resolve();
        await reported.promise;
        assert.equal(fs.readFileSync(file, "utf8"), fail ? "original" : "");
        assert.deepEqual(fs.readdirSync(directory), ["target"]);
        assert.equal(drained, false);
        finish.resolve();
        await closing;
        assert.equal((await operation).status, fail ? "failed" : "applied");
        assert.equal((await other.executeNext()).status, "failed");
        close.abort();
        assert.equal((await other.executeNext()).status, "applied");
      } finally {
        close.abort();
        publish.resolve();
        finish.resolve();
        await operation;
      }
    });
  }

  it("counts a reentrant close from will and releases the gate even while the step is running", async () => {
    const first = await prepare("first");
    const second = await prepare("second");
    const close = new AbortController();
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let closing,
      drained = false;
    service.onWillExecuteStep(() => {
      closing ??= main.prepareToUnloadWindow(close.signal).then(() => (drained = true));
    });
    service.onDidExecuteStep(({ operation }) => {
      if (operation.path === path.join(directory, "first")) {
        started.resolve();
        return finish.promise;
      }
    });
    const pending = first.executeNext();
    try {
      await started.promise;
      assert.equal(drained, false);
      assert.equal((await second.executeNext()).status, "failed");
      close.abort();
      await closing;
      assert.equal((await second.executeNext()).status, "applied");
    } finally {
      close.abort();
      finish.resolve();
      await pending;
    }
  });
});
