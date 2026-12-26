const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
let main;
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("file-operations package service", () => {
  let directory;
  beforeEach(() => {
    main = require("../../lib/main");
    // Match the document registry's spelling even when Windows supplies an
    // 8.3 alias for TEMP. The executor and the injected failure compare paths.
    directory = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "lumine-lazy-operations-"),
    );
  });
  afterEach(() => {
    main.deactivate();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("provides inspection, execution and lifecycle entry points", async () => {
    main.activate();
    const service = main.provideFileOperationsExecutor();

    assert.equal(Object.isFrozen(service), true);
    assert.deepEqual(Object.keys(service), [
      "prepare",
      "inspect",
      "onWillExecuteStep",
      "onDidExecuteStep",
    ]);
    assert.equal((await service.prepare([])).status, "ready");
    assert.deepEqual(await service.inspect([]), []);
  });

  it("publishes its service without loading the executor and shares concurrent first operations", async (t) => {
    main.activate();
    const owner = main.executor;
    const imported = t.mock.method(owner, "importExecutor");
    const service = main.provideFileOperationsExecutor();
    assert.equal(owner.executor, null);
    assert.equal(imported.mock.callCount(), 0);
    const [prepared, inspected] = await Promise.all([service.prepare([]), service.inspect([])]);
    assert.equal(prepared.status, "ready");
    prepared.plan.dispose();
    assert.deepEqual(inspected, []);
    assert.equal(imported.mock.callCount(), 1);
    assert.equal(owner.executor.constructor, require("../../lib/executor"));
  });

  it("registers lifecycle listeners synchronously before import and respects early disposal", async () => {
    main.activate();
    const service = main.provideFileOperationsExecutor();
    const calls = [];
    const disposed = service.onWillExecuteStep(() => calls.push("disposed"));
    service.onWillExecuteStep(() => calls.push("will"));
    service.onDidExecuteStep(async () => {
      await Promise.resolve();
      calls.push("did");
    });
    const preparing = service.prepare([{ kind: "create", path: path.join(directory, "created") }]);
    disposed.dispose();
    disposed.dispose();
    const prepared = await preparing;
    try {
      assert.equal((await prepared.plan.executeNext()).status, "applied");
      assert.deepEqual(calls, ["will", "did"]);
    } finally {
      prepared.plan.dispose();
    }
  });

  it("settles a partial rename in the workspace before publishing the failed step", async (t) => {
    const { workspace, packages } = globalThis.lumine;
    main = (await packages.activatePackage("file-operations")).mainModule;
    const source = path.join(directory, "source.txt");
    const target = path.join(directory, "target.txt");
    fs.writeFileSync(source, "original on disk", { flush: true });
    // Close the fixture writer and establish the file timestamp before any
    // editor observation. Windows can finalize last-write times on close.
    const timestamp = new Date("2020-01-01T00:00:00Z");
    fs.utimesSync(source, timestamp, timestamp);

    let service;
    const delivery = packages.serviceHub.consume(
      "file-operations.executor",
      "^1.0.0",
      (provided) => {
        service = provided;
      },
    );
    const editors = new Set();
    let plan, observer;
    try {
      const editor = await workspace.open(source);
      editors.add(editor);
      await editor.getBuffer().getFileWatchStartPromise();
      assert.equal(editor.getPath(), source);
      editor.setText("unsaved edit");
      const rename = fs.promises.rename.bind(fs.promises);
      const lstat = fs.promises.lstat.bind(fs.promises);
      const observed = [];
      let published = false;
      let targetReads = 0;
      t.mock.method(fs.promises, "rename", async (from, to) => {
        await rename(from, to);
        if (from === source && to === target) {
          // A separate writer takes the vacated path, so rollback cannot move
          // the original back there after the later bookkeeping error.
          fs.writeFileSync(source, "independent file", { flag: "wx" });
          published = true;
        }
      });
      t.mock.method(fs.promises, "lstat", async (pathname, ...options) => {
        if (published && pathname === target && ++targetReads === 2) {
          throw new Error("rename bookkeeping failed");
        }
        const stat = await lstat(pathname, ...options);
        if (!published && pathname === source) {
          const { dev, ino, mode, size, birthtimeMs, ctimeMs, mtimeMs } = stat;
          observed.push({ dev, ino, mode, size, birthtimeMs, ctimeMs, mtimeMs });
        }
        return stat;
      });
      const prepared = await service.prepare([
        { kind: "rename", oldPath: source, newPath: target },
      ]);
      assert.equal(prepared.status, "ready", prepared.reason);
      plan = prepared.plan;
      const settled = t.mock.fn();
      observer = service.onDidExecuteStep(({ result }) => {
        settled(result.status, result.effects, editor.getPath());
      });

      const result = await plan.executeNext();

      const effects = [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }];
      assert.equal(result.status, "failed");
      assert.equal(
        published,
        true,
        result.reason + " Source observations: " + JSON.stringify(observed),
      );
      assert.ok(targetReads >= 2, result.reason);
      assert.equal(result.reason, "rename bookkeeping failed");
      assert.equal(result.partial, true);
      assert.deepEqual(result.effects, effects);
      assert.deepEqual(
        settled.mock.calls.map((call) => call.arguments),
        [["failed", effects, target]],
      );
      assert.equal(editor.getText(), "unsaved edit");
      assert.equal(fs.readFileSync(target, "utf8"), "original on disk");
      const targetEditor = await workspace.open(target, { searchAllPanes: true });
      editors.add(targetEditor);
      assert.equal(targetEditor, editor);
      const newSourceEditor = await workspace.open(source, { searchAllPanes: true });
      editors.add(newSourceEditor);
      assert.notEqual(newSourceEditor, editor);
      assert.equal(newSourceEditor.getText(), "independent file");
    } finally {
      observer?.dispose();
      plan?.dispose();
      delivery.dispose();
      for (const editor of editors) editor.destroy();
      await packages.deactivatePackage("file-operations");
    }
  });

  it("does not import for already cancelled operations", async (t) => {
    main.activate();
    const imported = t.mock.method(main.executor, "importExecutor");
    const service = main.provideFileOperationsExecutor();
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await service.prepare([], { signal: controller.signal }), {
      status: "failed",
      failedOperation: 0,
      reason: "The file operation was aborted.",
    });
    try {
      await service.inspect([], { signal: controller.signal });
      assert.fail("Expected cancellation");
    } catch (error) {
      assert.equal(error.name, "AbortError");
      assert.equal(error.code, "ABORT_ERR");
    }
    assert.equal(imported.mock.callCount(), 0);
  });

  it("does not inspect disk after cancellation during import and leaves other callers usable", async (t) => {
    main.activate();
    const service = main.provideFileOperationsExecutor();
    const owner = main.executor;
    const namespace = await owner.importExecutor();
    const inspected = t.mock.method(namespace.default.prototype, "inspect");
    let release;
    t.mock.method(
      owner,
      "importExecutor",
      ((value) => () => {
        return value;
      })(new Promise((resolve) => (release = resolve))),
    );
    const controller = new AbortController();
    const pending = service.inspect([path.join(directory, "missing")], {
      signal: controller.signal,
    });
    controller.abort();
    release(namespace);
    await assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    assert.equal(inspected.mock.callCount(), 0);
    assert.deepEqual(await service.inspect([]), []);
    assert.equal(inspected.mock.callCount(), 1);
  });

  it("retires a pending import without creating an executor or redirecting old services after reactivation", async (t) => {
    main.activate();
    const owner = main.executor;
    const oldService = main.provideFileOperationsExecutor();
    const namespace = await owner.importExecutor();
    let release;
    t.mock.method(
      owner,
      "importExecutor",
      ((value) => () => {
        return value;
      })(new Promise((resolve) => (release = resolve))),
    );
    const pending = oldService.prepare([]);
    main.deactivate();
    main.activate();
    const freshService = main.provideFileOperationsExecutor();
    release(namespace);
    assert.equal((await pending).status, "failed");
    assert.equal(owner.executor, null);
    await assert.rejects(
      oldService.inspect([]),
      (error) => error instanceof Error && /deactivated/.test(error.message),
    );
    assert.deepEqual(await freshService.inspect([]), []);
  });

  it("shares a failed import and retries the next operation", async (t) => {
    main.activate();
    const owner = main.executor;
    const nativeImport = owner.importExecutor.bind(owner);
    const imported = t.mock.method(
      owner,
      "importExecutor",
      ((value) => () => {
        return value;
      })(Promise.reject(new Error("temporary load failure"))),
    );
    const service = main.provideFileOperationsExecutor();
    const [prepared, inspected] = await Promise.allSettled([
      service.prepare([]),
      service.inspect([]),
    ]);
    assert.equal(prepared.value.status, "failed");
    assert.equal(prepared.value.reason, "temporary load failure");
    assert.equal(inspected.status, "rejected");
    assert.equal(imported.mock.callCount(), 1);
    imported.mock.mockImplementation(nativeImport);
    assert.deepEqual(await service.inspect([]), []);
    assert.equal(imported.mock.callCount(), 2);
  });

  it("uses the new executor generation after package unload and retires old services", async () => {
    const lumine = globalThis.lumine;
    main = (await lumine.packages.activatePackage("file-operations")).mainModule;
    const previousMain = main;
    const previousService = main.provideFileOperationsExecutor();
    await previousService.inspect([]);
    const previousConstructor = main.executor.executor.constructor;
    await lumine.packages.unloadPackage("file-operations");
    main = (await lumine.packages.activatePackage("file-operations")).mainModule;
    try {
      const service = main.provideFileOperationsExecutor();
      assert.deepEqual(await service.inspect([]), []);
      assert.notEqual(main, previousMain);
      assert.notEqual(main.executor.executor.constructor, previousConstructor);
      assert.equal(main.executor.executor.constructor, require("../../lib/executor"));
      await assert.rejects(
        previousService.inspect([]),
        (error) => error instanceof Error && /deactivated/.test(error.message),
      );
    } finally {
      await lumine.packages.deactivatePackage("file-operations");
    }
  });
});
