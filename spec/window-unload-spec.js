const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("file operation window unload", () => {
  let main, service, directory, plans;

  beforeEach(() => {
    main = require("../lib/main");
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
    expect(result.status).toBe("ready", result.reason);
    plans.push(result.plan);
    return result.plan;
  }

  it("does not import or wait for plans and lets a blocked step retry after cancellation", async () => {
    const imported = spyOn(main.executor, "importExecutor").and.callThrough();
    const close = new AbortController();
    await main.prepareToUnloadWindow(close.signal);
    expect(imported).not.toHaveBeenCalled();
    const plan = await prepare("late");
    const will = jasmine.createSpy("will");
    const did = jasmine.createSpy("did");
    service.onWillExecuteStep(will);
    service.onDidExecuteStep(did);
    const blocked = await plan.executeNext();
    expect(blocked.status).toBe("failed");
    expect(blocked.effects).toEqual([]);
    expect(fs.readdirSync(directory)).toEqual([]);
    expect(will).not.toHaveBeenCalled();
    expect(did).not.toHaveBeenCalled();
    close.abort();
    expect((await plan.executeNext()).status).toBe("applied");
    expect(will).toHaveBeenCalledTimes(1);
    expect(did).toHaveBeenCalledTimes(1);
  });

  it("retires prepared plans permanently when the service is replaced", async () => {
    const plan = await prepare("retired");
    const close = new AbortController();
    await main.prepareToUnloadWindow(close.signal);
    main.deactivate();
    main.activate();
    close.abort();
    const result = await plan.executeNext();
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/deactivated/);
    expect(result.effects).toEqual([]);
    expect(fs.readdirSync(directory)).toEqual([]);
    service = main.provideFileOperationsExecutor();
    expect((await (await prepare("fresh")).executeNext()).status).toBe("applied");
  });

  for (const fail of [false, true]) {
    it(`drains an overwrite through ${fail ? "rollback" : "commit"} and its completion listeners`, async () => {
      const file = path.join(directory, "target");
      fs.writeFileSync(file, "original");
      const plan = await prepare("target", true);
      const other = await prepare("other");
      const publish = Promise.withResolvers();
      const backedUp = Promise.withResolvers();
      const reported = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const link = fs.promises.link.bind(fs.promises);
      spyOn(fs.promises, "link").and.callFake(async (from, to) => {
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
        expect(fs.existsSync(file)).toBeFalse();
        await new Promise((resolve) => setImmediate(resolve));
        expect(drained).toBeFalse();
        publish.resolve();
        await reported.promise;
        expect(fs.readFileSync(file, "utf8")).toBe(fail ? "original" : "");
        expect(fs.readdirSync(directory)).toEqual(["target"]);
        expect(drained).toBeFalse();
        finish.resolve();
        await closing;
        expect((await operation).status).toBe(fail ? "failed" : "applied");
        expect((await other.executeNext()).status).toBe("failed");
        close.abort();
        expect((await other.executeNext()).status).toBe("applied");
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
      expect(drained).toBeFalse();
      expect((await second.executeNext()).status).toBe("failed");
      close.abort();
      await closing;
      expect((await second.executeNext()).status).toBe("applied");
    } finally {
      close.abort();
      finish.resolve();
      await pending;
    }
  });
});
