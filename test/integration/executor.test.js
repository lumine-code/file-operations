const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");

let FileOperationsExecutor;

describe("file-operations.executor", () => {
  let root;
  let executor;

  const at = (...parts) => path.join(root, ...parts);
  const write = (relativePath, contents = relativePath) => {
    const filePath = at(relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
    return filePath;
  };
  const prepare = async (operations, options) => {
    const result = await executor.prepare(operations, options);
    assert.equal(result.status, "ready", result.reason);
    return result.plan;
  };

  beforeEach(() => {
    FileOperationsExecutor = require("../../lib/executor");
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "lumine-file-operations-"));
    executor = new FileOperationsExecutor();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("lets a document move guard reject before changing disk", async () => {
    const source = write("source.txt", "keep");
    executor = new FileOperationsExecutor({
      beginFileMove() {
        throw new Error("destination is open");
      },
    });
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: at("target.txt") }]);
    const result = await plan.executeNext();
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "destination is open");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "keep");
    assert.equal(fs.existsSync(at("target.txt")), false);
  });

  it("waits for document move readiness before changing disk", async () => {
    const source = write("source.txt", "keep");
    const target = at("target.txt");
    let release;
    const ready = new Promise((resolve) => {
      release = resolve;
    });
    let notifyStarted;
    const started = new Promise((resolve) => {
      notifyStarted = resolve;
    });
    executor = new FileOperationsExecutor({
      beginFileMove() {
        notifyStarted();
        return { ready, async complete() {} };
      },
    });
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const execution = plan.executeNext();
    await started;
    assert.equal(fs.readFileSync(source, "utf8"), "keep");
    assert.equal(fs.existsSync(target), false);
    release();
    assert.equal((await execution).status, "applied");
    assert.equal(fs.readFileSync(target, "utf8"), "keep");
  });

  it("settles the document move before announcing confirmed filesystem effects", async () => {
    const source = write("source.txt");
    const target = at("target.txt");
    let confirmed;
    executor = new FileOperationsExecutor({
      beginFileMove(renames) {
        assert.equal(fs.existsSync(source), true);
        assert.deepEqual(renames, [{ oldPath: source, newPath: target, isDirectory: false }]);
        return {
          async complete(effects) {
            confirmed = effects;
          },
        };
      },
    });
    executor.onDidExecuteStep(({ result }) => assert.deepEqual(confirmed, result.effects));
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    assert.equal((await plan.executeNext()).status, "applied");
    assert.deepEqual(confirmed, [
      { kind: "rename", oldPath: source, newPath: target, isDirectory: false },
    ]);
  });

  it("exposes an opaque frozen plan and idempotent disposal", async () => {
    const plan = await prepare([]);

    assert.equal(Object.isFrozen(plan), true);
    assert.deepEqual(Object.keys(plan), []);
    assert.deepEqual(await plan.executeNext(), { status: "done", effects: [] });

    plan.dispose();
    plan.dispose();
    assert.deepEqual(await plan.executeNext(), {
      status: "failed",
      reason: "The file operation plan was disposed.",
      effects: [],
    });
  });

  it("describes apply and skip decisions without exposing mutable plan state", async () => {
    const existing = write("existing.txt", "existing");
    const plan = await prepare([
      { kind: "create", path: at("created.txt") },
      { kind: "create", path: existing, options: { ignoreIfExists: true } },
    ]);

    const description = plan.describe();

    assert.deepEqual(description, [{ status: "apply" }, { status: "skip" }]);
    assert.equal(Object.isFrozen(description), true);
    assert.equal(description.every(Object.isFrozen), true);
    assert.throws(() => description.push({ status: "apply" }));
    description[0].status = "skip";
    assert.deepEqual(plan.describe(), [{ status: "apply" }, { status: "skip" }]);
  });

  it("returns structured preflight failures with the operation index", async () => {
    const first = at("first.txt");
    const result = await executor.prepare([
      { kind: "create", path: first },
      { kind: "create", path: "relative.txt" },
    ]);

    assert.deepEqual(result, {
      status: "failed",
      failedOperation: 1,
      reason: "path must be an absolute path.",
    });
    assert.equal(fs.existsSync(first), false);
  });

  it("rejects malformed inputs without throwing", async () => {
    assert.deepEqual(await executor.prepare(null), {
      status: "failed",
      failedOperation: 0,
      reason: "File operations must be an array.",
    });
    assert.equal((await executor.prepare([{ kind: "copy", path: at("x") }])).status, "failed");
    assert.equal(
      (await executor.prepare([{ kind: "create", path: at("x"), options: { overwrite: 1 } }]))
        .status,
      "failed",
    );
  });

  it("inspects files, directories, missing paths and symbolic links in order", async () => {
    const file = write("file.txt", "file");
    const directory = at("directory");
    const link = at("directory-link");
    const dangling = at("dangling-link");
    const missing = at("missing");
    fs.mkdirSync(directory);
    fs.symlinkSync(directory, link, process.platform === "win32" ? "junction" : "dir");
    fs.symlinkSync("missing-target", dangling, "file");

    const result = await executor.inspect([file, directory, link, dangling, missing, file]);

    assert.deepEqual(result, [
      { path: file, status: "file" },
      { path: directory, status: "directory" },
      { path: link, status: "file" },
      { path: dangling, status: "file" },
      { path: missing, status: "missing" },
      { path: file, status: "file" },
    ]);
    assert.equal(Object.isFrozen(result), true);
    assert.equal(result.every(Object.isFrozen), true);
  });

  it("reads each normalized path once per inspection, including misses", async (t) => {
    const file = write("file.txt");
    const missing = at("missing.txt");
    const equivalent = root + path.sep + "." + path.sep + "file.txt";
    const lstat = t.mock.method(fs.promises, "lstat");

    assert.deepEqual(await executor.inspect([file, missing, equivalent, missing]), [
      { path: file, status: "file" },
      { path: missing, status: "missing" },
      { path: file, status: "file" },
      { path: missing, status: "missing" },
    ]);
    // Repository discovery may inspect unrelated .git paths on the same fs.
    const inspected = lstat.mock.calls
      .map((call) => call.arguments)
      .filter(([target]) => target.startsWith(root + path.sep));
    assert.deepEqual(inspected, [[file], [missing]]);

    write("missing.txt");
    assert.deepEqual(await executor.inspect([missing]), [{ path: missing, status: "file" }]);
  });

  it("validates an inspection batch before reading and preserves non-missing errors", async (t) => {
    const file = write("file.txt", "file");
    const lstat = t.mock.method(fs.promises, "lstat");

    await assert.rejects(
      executor.inspect([file, "relative.txt"]),
      (error) => error instanceof Error && /absolute path/.test(error.message),
    );
    assert.equal(lstat.mock.callCount(), 0);

    const failure = new Error("inspection refused");
    failure.code = "EACCES";
    lstat.mock.mockImplementation(async () => {
      throw failure;
    });
    await assert.rejects(executor.inspect([file]), (caught) => isDeepStrictEqual(caught, failure));
    await assert.rejects(
      executor.inspect(null),
      (error) => error instanceof Error && /must be an array/.test(error.message),
    );
  });

  it("rejects an aborted inspection without reading", async (t) => {
    const controller = new AbortController();
    controller.abort();
    const lstat = t.mock.method(fs.promises, "lstat");

    let failure;
    try {
      await executor.inspect([at("file.txt")], { signal: controller.signal });
    } catch (error) {
      failure = error;
    }

    assert.equal(failure.name, "AbortError");
    assert.equal(failure.code, "ABORT_ERR");
    assert.equal(lstat.mock.callCount(), 0);
  });

  it("emits frozen lifecycle events before I/O and awaits did listeners", async (t) => {
    const target = at("target.txt");
    const plan = await prepare([{ kind: "create", path: target }]);
    const lstat = t.mock.method(fs.promises, "lstat");
    const timeline = [];
    let willEvent;
    let didEvent;
    executor.onWillExecuteStep((event) => {
      willEvent = event;
      timeline.push(`will:${lstat.mock.callCount()}`);
    });
    executor.onDidExecuteStep(async (event) => {
      didEvent = event;
      timeline.push("did:start");
      await Promise.resolve();
      timeline.push("did:end");
    });

    const result = await plan.executeNext();
    timeline.push("returned");

    assert.equal(result.status, "applied");
    assert.deepEqual(timeline, ["will:0", "did:start", "did:end", "returned"]);
    assert.equal(Object.isFrozen(willEvent), true);
    assert.equal(Object.isFrozen(willEvent.operation), true);
    assert.equal(Object.isFrozen(didEvent), true);
    assert.equal(Object.isFrozen(didEvent.result), true);
    assert.equal(Object.isFrozen(didEvent.result.effects), true);
    assert.equal(Object.isFrozen(didEvent.eventTrace), true);
    assert.equal(Object.isFrozen(didEvent.eventTrace.internalRoots), true);
    assert.equal(Object.isFrozen(didEvent.eventTrace.coveredRoots), true);
    assert.ok(didEvent.operationIndex === 0);
    assert.equal(didEvent.id, willEvent.id);
    assert.equal(didEvent.eventTrace.internalRoots.length, 1);
    assert.ok(didEvent.eventTrace.internalRoots[0].path.includes(".lumine-create-"));
    assert.equal(didEvent.eventTrace.internalRoots[0].recursive, false);
    assert.deepEqual(didEvent.eventTrace.coveredRoots, [{ path: target, recursive: false }]);
  });

  it("isolates lifecycle listener failures and supports idempotent disposal", async (t) => {
    const target = at("target.txt");
    const plan = await prepare([{ kind: "create", path: target }]);
    t.mock.method(console, "error", () => {});
    const calls = [];
    executor.onWillExecuteStep(() => {
      calls.push("will-failed");
      throw new Error("will failed");
    });
    const disposed = executor.onWillExecuteStep(() => calls.push("disposed"));
    disposed.dispose();
    disposed.dispose();
    executor.onWillExecuteStep(() => calls.push("will-ok"));
    executor.onDidExecuteStep(async () => {
      calls.push("did-failed");
      throw new Error("did failed");
    });
    executor.onDidExecuteStep(() => calls.push("did-ok"));

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.deepEqual(calls, ["will-failed", "will-ok", "did-failed", "did-ok"]);
    assert.equal(console.error.mock.callCount(), 2);
  });

  it("creates an empty file and its missing parent directories", async () => {
    const target = at("nested", "deeper", "file.txt");
    const plan = await prepare([{ kind: "create", path: target }]);

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.deepEqual(result.effects, [
      { kind: "create", path: at("nested"), isDirectory: true },
      { kind: "create", path: at("nested", "deeper"), isDirectory: true },
      { kind: "create", path: target, isDirectory: false },
    ]);
    assert.equal(fs.readFileSync(target, "utf8"), "");
  });

  it("simulates create, rename and delete before executing any step", async () => {
    const created = at("created.txt");
    const renamed = at("renamed.txt");
    const plan = await prepare([
      { kind: "create", path: created },
      { kind: "rename", oldPath: created, newPath: renamed },
      { kind: "delete", path: renamed },
    ]);

    assert.equal(fs.existsSync(created), false);
    assert.deepEqual((await plan.executeNext()).effects.at(-1), {
      kind: "create",
      path: created,
      isDirectory: false,
    });
    assert.deepEqual(await plan.executeNext(), {
      status: "applied",
      effects: [{ kind: "rename", oldPath: created, newPath: renamed, isDirectory: false }],
    });
    assert.deepEqual(await plan.executeNext(), {
      status: "applied",
      effects: [{ kind: "delete", path: renamed, isDirectory: false }],
    });
    assert.deepEqual(await plan.executeNext(), { status: "done", effects: [] });
  });

  it("supports rename chains through a directory subtree", async () => {
    const source = at("source");
    const destination = at("destination");
    fs.mkdirSync(source);
    write(path.join("source", "child.txt"), "child");
    const plan = await prepare([
      { kind: "rename", oldPath: source, newPath: destination },
      { kind: "delete", path: path.join(destination, "child.txt") },
      { kind: "delete", path: destination },
    ]);

    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal(fs.existsSync(destination), false);
  });

  it("supports delete followed by create at the same path", async () => {
    const target = write("same.txt", "old");
    const plan = await prepare([
      { kind: "delete", path: target },
      { kind: "create", path: target },
    ]);

    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal(fs.readFileSync(target, "utf8"), "");
  });

  it("supports an ordered swap through a temporary path", async () => {
    const first = write("first.txt", "first");
    const second = write("second.txt", "second");
    const temporary = at("temporary.txt");
    const plan = await prepare([
      { kind: "rename", oldPath: first, newPath: temporary },
      { kind: "rename", oldPath: second, newPath: first },
      { kind: "rename", oldPath: temporary, newPath: second },
    ]);

    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal(fs.readFileSync(first, "utf8"), "second");
    assert.equal(fs.readFileSync(second, "utf8"), "first");
  });

  it("preflights the complete sequence before the first mutation", async () => {
    const first = at("first.txt");
    const missing = at("missing.txt");
    const result = await executor.prepare([
      { kind: "create", path: first },
      { kind: "delete", path: missing },
    ]);

    assert.equal(result.status, "failed");
    assert.equal(result.failedOperation, 1);
    assert.equal(fs.existsSync(first), false);
  });

  it("revalidates every baseline read before the first mutation", async () => {
    const first = at("first.txt");
    const later = write("later.txt", "original");
    const plan = await prepare([
      { kind: "create", path: first },
      { kind: "delete", path: later },
    ]);
    fs.writeFileSync(later, "changed");

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.ok(result.reason.includes("changed after"));
    assert.deepEqual(result.effects, []);
    assert.equal(fs.existsSync(first), false);
  });

  it("rejects a source replaced between prepare and execute", async () => {
    const source = write("source.txt", "source");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    fs.rmSync(source);
    fs.writeFileSync(source, "replacement");

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "replacement");
    assert.equal(fs.existsSync(target), false);
  });

  it("treats ignored conflicts as explicit skipped steps", async () => {
    const createTarget = write("create.txt", "keep");
    const renameSource = write("source.txt", "source");
    const renameTarget = write("target.txt", "target");
    const plan = await prepare([
      { kind: "create", path: createTarget, options: { ignoreIfExists: true } },
      {
        kind: "rename",
        oldPath: renameSource,
        newPath: renameTarget,
        options: { ignoreIfExists: true },
      },
      { kind: "delete", path: at("absent.txt"), options: { ignoreIfNotExists: true } },
    ]);

    assert.deepEqual(await plan.executeNext(), { status: "skipped", effects: [] });
    assert.deepEqual(await plan.executeNext(), { status: "skipped", effects: [] });
    assert.deepEqual(await plan.executeNext(), { status: "skipped", effects: [] });
    assert.equal(fs.readFileSync(createTarget, "utf8"), "keep");
    assert.equal(fs.readFileSync(renameSource, "utf8"), "source");
    assert.equal(fs.readFileSync(renameTarget, "utf8"), "target");
  });

  it("lets overwrite take precedence over ignoreIfExists", async () => {
    const target = write("target.txt", "old");
    const plan = await prepare([
      {
        kind: "create",
        path: target,
        options: { overwrite: true, ignoreIfExists: true },
      },
    ]);

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.equal(fs.readFileSync(target, "utf8"), "");
  });

  for (const kind of ["create", "rename", "delete"]) {
    it(`preserves an in-place write racing the private rename for ${kind}`, async (t) => {
      const target = write("target.txt", "before");
      const source = write("source.txt", "source");
      const plan = await prepare([
        kind === "rename"
          ? { kind, oldPath: source, newPath: target, options: { overwrite: true } }
          : kind === "create"
            ? { kind, path: target, options: { overwrite: true } }
            : { kind, path: target },
      ]);
      const rename = fs.promises.rename.bind(fs.promises);
      t.mock.method(fs.promises, "rename", async (from, to) => {
        if (from === target) fs.writeFileSync(target, "new unscheduled contents");
        return rename(from, to);
      });

      const result = await plan.executeNext();

      assert.equal(result.status, "failed");
      assert.deepEqual(result.effects, []);
      assert.equal(fs.readFileSync(target, "utf8"), "new unscheduled contents");
      assert.equal(fs.readFileSync(source, "utf8"), "source");
      assert.deepEqual(fs.readdirSync(root).sort(), ["source.txt", "target.txt"]);
    });
  }

  it("keeps a backup modified during publication and reports its recovery path", async (t) => {
    const target = write("target.txt", "original");
    const plan = await prepare([{ kind: "create", path: target, options: { overwrite: true } }]);
    const link = fs.promises.link.bind(fs.promises);
    t.mock.method(fs.promises, "link", async (from, to) => {
      if (to === target) {
        const backup = fs.readdirSync(root).find((name) => name.includes(".lumine-backup-"));
        fs.writeFileSync(at(backup), "late update");
      }
      return link(from, to);
    });

    const result = await plan.executeNext();
    assert.equal(result.status, "applied");
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(result.cleanupPaths),
      1,
    );
    assert.equal(fs.readFileSync(result.cleanupPaths[0], "utf8"), "late update");
    assert.equal(fs.readFileSync(target, "utf8"), "");
  });

  it("restores a file when overwriting create cannot publish", async (t) => {
    const target = write("target.txt", "original");
    const plan = await prepare([{ kind: "create", path: target, options: { overwrite: true } }]);
    t.mock.method(fs.promises, "link", async (_from, to) => {
      if (to === target) {
        const error = new Error("publication refused");
        error.code = "EACCES";
        throw error;
      }
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(target, "utf8"), "original");
    assert.deepEqual(fs.readdirSync(root), ["target.txt"]);
  });

  it("keeps the original backup if another writer reclaims the name during recovery", async (t) => {
    const target = write("target.txt", "original");
    const plan = await prepare([{ kind: "create", path: target, options: { overwrite: true } }]);
    let recovering = false;
    t.mock.method(fs.promises, "link", async () => {
      recovering = true;
      throw new Error("publication refused");
    });
    const stat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (recovering && filePath.includes(".lumine-backup-")) {
        recovering = false;
        fs.writeFileSync(target, "new owner", { flag: "wx" });
      }
      return stat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(target, "utf8"), "new owner");
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(result.cleanupPaths),
      1,
    );
    assert.equal(fs.readFileSync(result.cleanupPaths[0], "utf8"), "original");
  });

  it("cleans and covers a destination reservation when its first lstat fails", async (t) => {
    const source = write("source.txt", "source");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    let didEvent;
    executor.onDidExecuteStep((event) => (didEvent = event));
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let failed = false;
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (!failed && filePath === target && fs.existsSync(target)) {
        failed = true;
        const error = new Error("reservation inspection failed");
        error.code = "EACCES";
        throw error;
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(didEvent.eventTrace.internalRoots, []);
    assert.deepEqual(didEvent.eventTrace.coveredRoots, [{ path: target, recursive: false }]);
  });

  it("reports a destination reservation that stays unreadable", async (t) => {
    const source = write("source.txt", "source");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (filePath === target && fs.existsSync(target)) {
        const error = new Error("reservation unreadable");
        error.code = "EACCES";
        throw error;
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, []);
    assert.deepEqual(result.cleanupPaths, [target]);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.readFileSync(target, "utf8"), "");
  });

  it("reports an uninspectable create stage as an internal recovery path", async (t) => {
    const target = at("target.txt");
    const plan = await prepare([{ kind: "create", path: target }]);
    let didEvent;
    executor.onDidExecuteStep((event) => (didEvent = event));
    const originalOpen = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, "open", async (filePath, ...args) => {
      const handle = await originalOpen(filePath, ...args);
      if (!path.basename(filePath).includes(".lumine-create-")) return handle;
      return {
        close: () => handle.close(),
        stat: async () => {
          throw new Error("stage inspection failed");
        },
      };
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(result.cleanupPaths.length, 1);
    assert.ok(result.cleanupPaths[0].includes(".lumine-create-"));
    assert.equal(fs.existsSync(result.cleanupPaths[0]), true);
    assert.deepEqual(didEvent.eventTrace.internalRoots, [
      { path: result.cleanupPaths[0], recursive: false },
    ]);
    assert.deepEqual(didEvent.eventTrace.coveredRoots, []);
  });

  it("reports a parent created before its snapshot fails", async (t) => {
    const parent = at("created-parent");
    const target = path.join(parent, "target.txt");
    const plan = await prepare([{ kind: "create", path: target }]);
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let failed = false;
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (!failed && filePath === parent && fs.existsSync(parent)) {
        failed = true;
        throw new Error("parent inspection failed");
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "create", path: parent, isDirectory: true }]);
    assert.deepEqual(result.cleanupPaths, [parent]);
    assert.equal(fs.existsSync(parent), true);
    assert.equal(fs.existsSync(target), false);
  });

  it("reports a published create when post-commit lstat fails", async (t) => {
    const target = at("target.txt");
    const plan = await prepare([{ kind: "create", path: target }]);
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let failed = false;
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (!failed && filePath === target && fs.existsSync(target)) {
        failed = true;
        throw new Error("published target inspection failed");
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "create", path: target, isDirectory: false }]);
    assert.equal(fs.existsSync(target), true);
  });

  it("preserves a committed create result when its stage stays unreadable", async (t) => {
    const target = at("target.txt");
    const plan = await prepare([{ kind: "create", path: target }]);
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let targetFailed = false;
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (path.basename(filePath).includes(".lumine-create-")) {
        const error = new Error("stage unreadable");
        error.code = "EACCES";
        throw error;
      }
      if (!targetFailed && filePath === target && fs.existsSync(target)) {
        targetFailed = true;
        throw new Error("target bookkeeping failed");
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "create", path: target, isDirectory: false }]);
    assert.equal(result.cleanupPaths.length, 1);
    assert.ok(result.cleanupPaths[0].includes(".lumine-create-"));
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.existsSync(result.cleanupPaths[0]), true);
  });

  it("reports an owned reservation that cannot be cleaned as a durable create", async (t) => {
    const source = write("source.txt", "source");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) throw new Error("publication failed");
      return originalRename(from, to);
    });
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    t.mock.method(fs.promises, "unlink", async (filePath) => {
      if (filePath === target) throw new Error("reservation cleanup failed");
      return originalUnlink(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "create", path: target, isDirectory: false }]);
    assert.deepEqual(result.cleanupPaths, [target]);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.readFileSync(target, "utf8"), "");
  });

  it("reports the actual Windows reservation type after a directory publish failure", async (t) => {
    if (process.platform !== "win32") return;
    const source = at("source");
    const target = at("target");
    fs.mkdirSync(source);
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) throw new Error("publication failed");
      return originalRename(from, to);
    });
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    t.mock.method(fs.promises, "unlink", async (filePath) => {
      if (filePath === target) throw new Error("reservation cleanup failed");
      return originalUnlink(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, [{ kind: "create", path: target, isDirectory: false }]);
    assert.equal(fs.lstatSync(target).isFile(), true);
    assert.equal(fs.existsSync(source), true);
  });

  it("restores an overwritten rename target when publication fails", async (t) => {
    const source = write("source.txt", "source");
    const target = write("target.txt", "target");
    const plan = await prepare([
      { kind: "rename", oldPath: source, newPath: target, options: { overwrite: true } },
    ]);
    let didEvent;
    executor.onDidExecuteStep((event) => (didEvent = event));
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("publication refused");
        error.code = "EACCES";
        throw error;
      }
      return originalRename(from, to);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.readFileSync(target, "utf8"), "target");
    assert.equal(didEvent.eventTrace.internalRoots.length, 1);
    assert.ok(didEvent.eventTrace.internalRoots[0].path.includes(".lumine-backup-"));
    assert.equal(didEvent.eventTrace.internalRoots[0].recursive, false);
    assert.deepEqual(didEvent.eventTrace.coveredRoots, [{ path: target, recursive: false }]);
  });

  for (const crossDevice of [false, true]) {
    it(`keeps an edited child in an overwritten ${crossDevice ? "EXDEV" : "local"} directory backup`, async (t) => {
      const source = write("source.txt", "source");
      const target = at("target");
      write(path.join("target", "nested", "child.txt"), "before");
      const plan = await prepare([
        { kind: "rename", oldPath: source, newPath: target, options: { overwrite: true } },
      ]);
      const rename = fs.promises.rename.bind(fs.promises);
      t.mock.method(fs.promises, "rename", async (from, to) => {
        if (to === target && (from === source || from.includes(".lumine-copy-"))) {
          if (crossDevice && from === source)
            throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
          const backup = fs.readdirSync(root).find((name) => name.includes(".lumine-backup-"));
          fs.writeFileSync(at(backup, "nested", "child.txt"), "edited");
        }
        return rename(from, to);
      });

      const result = await plan.executeNext();

      assert.equal(result.status, "applied");
      assert.equal(fs.readFileSync(target, "utf8"), "source");
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(result.cleanupPaths),
        1,
      );
      assert.equal(
        fs.readFileSync(path.join(result.cleanupPaths[0], "nested", "child.txt"), "utf8"),
        "edited",
      );
    });
  }

  it("renames across devices through a verified staged copy", async (t) => {
    const source = write("source.txt", "source contents");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(from, to);
    });

    const result = await plan.executeNext();

    assert.deepEqual(result, {
      status: "applied",
      effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
    });
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "source contents");
  });

  it("does not replace a destination that wins the final rename race after inode reuse", async (t) => {
    const source = write("source.txt", "source contents");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    let didEvent;
    executor.onDidExecuteStep((event) => (didEvent = event));
    const originalOpen = fs.promises.open.bind(fs.promises);
    let reservationIdentity;
    t.mock.method(fs.promises, "open", async (filePath, ...args) => {
      const handle = await originalOpen(filePath, ...args);
      if (filePath !== target) return handle;
      return {
        close: () => handle.close(),
        stat: async () => {
          const stat = await handle.stat();
          reservationIdentity = { dev: stat.dev, ino: stat.ino };
          return stat;
        },
      };
    });
    const originalRename = fs.promises.rename.bind(fs.promises);
    let reservationObserved = false;
    let externalReplaced = false;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        reservationObserved = fs.existsSync(target);
        if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
        fs.writeFileSync(target, "external");
        externalReplaced = true;
        const error = new Error("destination appeared");
        error.code = "EEXIST";
        throw error;
      }
      return originalRename(from, to);
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      const stat = await originalLstat(filePath);
      if (externalReplaced && filePath === target) {
        stat.dev = reservationIdentity.dev;
        stat.ino = reservationIdentity.ino;
      }
      return stat;
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(reservationObserved, true);
    assert.equal(fs.readFileSync(source, "utf8"), "source contents");
    assert.equal(fs.readFileSync(target, "utf8"), "external");
    assert.deepEqual(didEvent.eventTrace.coveredRoots, []);
  });

  it("restores an EXDEV source when an inode-reusing destination replaces the publication", async (t) => {
    const source = write("source.txt", "source contents");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let externalReplaced = false;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      const result = await originalRename(from, to);
      if (path.basename(from).includes(".lumine-copy-") && to === target) {
        fs.rmSync(target, { recursive: true, force: true });
        fs.writeFileSync(target, "external");
        externalReplaced = true;
      }
      return result;
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let stagedIdentity;
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      const stat = await originalLstat(filePath);
      if (path.basename(filePath).includes(".lumine-copy-")) {
        stagedIdentity = { dev: stat.dev, ino: stat.ino };
      } else if (externalReplaced && filePath === target) {
        stat.dev = stagedIdentity.dev;
        stat.ino = stagedIdentity.ino;
      }
      return stat;
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "source contents");
    assert.equal(fs.readFileSync(target, "utf8"), "external");
  });

  it("restores an EXDEV source and reports an unreadable published destination", async (t) => {
    const source = write("source.txt", "source contents");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let published = false;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      const result = await originalRename(from, to);
      if (path.basename(from).includes(".lumine-copy-") && to === target) published = true;
      return result;
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (published && filePath === target) {
        const error = new Error("destination unreadable");
        error.code = "EACCES";
        throw error;
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "create", path: target, isDirectory: false }]);
    assert.ok(result.cleanupPaths.includes(target));
    assert.equal(fs.readFileSync(source, "utf8"), "source contents");
    assert.equal(fs.readFileSync(target, "utf8"), "source contents");
  });

  it("restores late EXDEV source writes instead of deleting them", async (t) => {
    const source = write("source.txt", "source contents");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      const result = await originalRename(from, to);
      if (path.basename(from).includes(".lumine-copy-") && to === target) {
        const tombstone = fs
          .readdirSync(root)
          .find((name) => name.includes(".source.txt.lumine-move-"));
        fs.appendFileSync(path.join(root, tombstone), " plus late write");
      }
      return result;
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "source contents plus late write");
    assert.equal(fs.existsSync(target), false);
  });

  it("refreshes referenced descendant identities after an EXDEV directory rename", async (t) => {
    const source = at("source");
    const target = at("target");
    const sourceChild = write(path.join("source", "child.txt"), "child");
    const targetChild = path.join(target, "child.txt");
    const plan = await prepare([
      { kind: "rename", oldPath: source, newPath: target },
      { kind: "delete", path: targetChild },
    ]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(from, to);
    });

    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal(fs.existsSync(sourceChild), false);
    assert.equal(fs.existsSync(targetChild), false);
  });

  it("ignores filesystem-specific directory sizes when verifying an EXDEV copy", async (t) => {
    const source = at("source");
    const target = at("target");
    write(path.join("source", "nested", "file.txt"), "contents");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(from, to);
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      const stat = await originalLstat(filePath);
      if (String(filePath).includes(".lumine-copy-") && stat.isDirectory()) stat.size += 8192;
      return stat;
    });

    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal(fs.readFileSync(path.join(target, "nested", "file.txt"), "utf8"), "contents");
  });

  it("reports every EXDEV recovery entry that cleanup could not remove", async (t) => {
    const source = write("source.txt", "source");
    const target = write("target.txt", "target");
    const plan = await prepare([
      { kind: "rename", oldPath: source, newPath: target, options: { overwrite: true } },
    ]);
    let didEvent;
    executor.onDidExecuteStep((event) => (didEvent = event));
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(from, to);
    });
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    t.mock.method(fs.promises, "unlink", async (filePath) => {
      const name = path.basename(filePath);
      if (name.includes(".lumine-move-") || name.includes(".lumine-backup-")) {
        throw new Error("cleanup refused");
      }
      return originalUnlink(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.equal(result.cleanupPaths.length, 2);
    assert.equal(result.cleanupPath, undefined);
    assert.equal(
      result.cleanupPaths.some((filePath) => filePath.includes(".lumine-move-")),
      true,
    );
    assert.equal(
      result.cleanupPaths.some((filePath) => filePath.includes(".lumine-backup-")),
      true,
    );
    assert.equal(
      result.cleanupPaths.every((filePath) => fs.existsSync(filePath)),
      true,
    );
    for (const cleanupPath of result.cleanupPaths) {
      assert.ok(
        didEvent.eventTrace.internalRoots.some((item) =>
          isDeepStrictEqual(item, {
            path: cleanupPath,
            recursive: false,
          }),
        ),
      );
    }
    assert.ok(
      didEvent.eventTrace.coveredRoots.some((item) =>
        isDeepStrictEqual(item, { path: source, recursive: false }),
      ),
    );
    assert.ok(
      didEvent.eventTrace.coveredRoots.some((item) =>
        isDeepStrictEqual(item, { path: target, recursive: false }),
      ),
    );
  });

  it("does not delete an entry that claimed the EXDEV copy path first", async (t) => {
    const source = write("source.txt", "source");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target)
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      return rename(from, to);
    });
    const copy = fs.promises.cp.bind(fs.promises);
    t.mock.method(fs.promises, "cp", async (from, to, options) => {
      fs.writeFileSync(to, "other writer", { flag: "wx" });
      return copy(from, to, options);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.existsSync(target), false);
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(result.cleanupPaths),
      1,
    );
    assert.equal(fs.readFileSync(result.cleanupPaths[0], "utf8"), "other writer");
  });

  it("restores an EXDEV source when copying fails", async (t) => {
    const source = write("source.txt", "source contents");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(from, to);
    });
    t.mock.method(fs.promises, "cp", async (_from, to) => {
      fs.writeFileSync(to, "partial");
      const error = new Error("disk full");
      error.code = "ENOSPC";
      throw error;
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(source, "utf8"), "source contents");
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(root).sort(), ["source.txt"]);
  });

  it("preserves a directory tree during EXDEV rename", async (t) => {
    const source = at("source");
    const target = at("target");
    fs.mkdirSync(source);
    write(path.join("source", "nested", "file.txt"), "contents");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    let didEvent;
    executor.onDidExecuteStep((event) => (didEvent = event));
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(from, to);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.equal(fs.readFileSync(path.join(target, "nested", "file.txt"), "utf8"), "contents");
    assert.equal(fs.existsSync(source), false);
    assert.equal(didEvent.eventTrace.internalRoots.length, 2);
    assert.equal(
      didEvent.eventTrace.internalRoots.every(({ recursive }) => recursive),
      true,
    );
    assert.ok(
      didEvent.eventTrace.coveredRoots.some((item) =>
        isDeepStrictEqual(item, { path: source, recursive: true }),
      ),
    );
    assert.ok(
      didEvent.eventTrace.coveredRoots.some((item) =>
        isDeepStrictEqual(item, { path: target, recursive: true }),
      ),
    );
  });

  it("preserves a dangling symbolic link during EXDEV rename", async (t) => {
    const source = at("source-link");
    const target = at("target-link");
    fs.symlinkSync("missing-target", source, "file");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (from === source && to === target) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(from, to);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(target), "missing-target");
    assert.throws(() => fs.lstatSync(source));
  });

  it("renames a symbolic link without touching its referent", async () => {
    const referent = write("referent.txt", "referent");
    const source = at("source-link");
    const target = at("target-link");
    fs.symlinkSync(path.basename(referent), source, "file");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);

    const result = await plan.executeNext();

    assert.deepEqual(result, {
      status: "applied",
      effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
    });
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(target), path.basename(referent));
    assert.equal(fs.readFileSync(referent, "utf8"), "referent");
  });

  it("deletes a dangling symbolic link as a leaf", async () => {
    const target = at("dangling-link");
    fs.symlinkSync("missing-target", target, "file");
    const plan = await prepare([{ kind: "delete", path: target }]);

    const result = await plan.executeNext();

    assert.deepEqual(result, {
      status: "applied",
      effects: [{ kind: "delete", path: target, isDirectory: false }],
    });
    assert.equal(fs.existsSync(target), false);
    assert.throws(() => fs.lstatSync(target));
  });

  it("reports a committed delete when parent bookkeeping fails", async (t) => {
    const target = write("target.txt", "target");
    const plan = await prepare([{ kind: "delete", path: target }]);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    let deleted = false;
    t.mock.method(fs.promises, "unlink", async (filePath) => {
      const result = await originalUnlink(filePath);
      if (path.basename(filePath).includes(".lumine-delete-")) deleted = true;
      return result;
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (deleted && filePath === root) throw new Error("bookkeeping failed");
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "delete", path: target, isDirectory: false }]);
    assert.equal(fs.existsSync(target), false);
  });

  it("reports a moved delete tombstone when recovery paths stay unreadable", async (t) => {
    const target = write("target.txt", "target");
    const plan = await prepare([{ kind: "delete", path: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let tombstone;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      const result = await originalRename(from, to);
      if (from === target) tombstone = to;
      return result;
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (tombstone && (filePath === tombstone || filePath === target)) {
        const error = new Error("delete path unreadable");
        error.code = "EACCES";
        throw error;
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "delete", path: target, isDirectory: false }]);
    assert.deepEqual(result.cleanupPaths, [tombstone]);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(tombstone), true);
  });

  it("overwrites a symlink without changing its referent", async () => {
    const referent = write("referent.txt", "referent");
    const target = at("link");
    fs.symlinkSync(path.basename(referent), target, "file");
    const plan = await prepare([{ kind: "create", path: target, options: { overwrite: true } }]);

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.equal(fs.lstatSync(target).isFile(), true);
    assert.equal(fs.readFileSync(target, "utf8"), "");
    assert.equal(fs.readFileSync(referent, "utf8"), "referent");
  });

  it("deletes an empty directory without recursive", async () => {
    const directory = at("empty");
    fs.mkdirSync(directory);
    const plan = await prepare([{ kind: "delete", path: directory }]);

    assert.deepEqual(await plan.executeNext(), {
      status: "applied",
      effects: [{ kind: "delete", path: directory, isDirectory: true }],
    });
  });

  it("rejects a non-empty directory without recursive during preflight", async () => {
    const directory = at("full");
    write(path.join("full", "file.txt"));

    const result = await executor.prepare([{ kind: "delete", path: directory }]);

    assert.equal(result.status, "failed");
    assert.ok(result.reason.includes("non-empty directory"));
    assert.equal(fs.existsSync(directory), true);
  });

  it("revalidates an empty-directory listing before deleting it", async () => {
    const directory = at("empty");
    fs.mkdirSync(directory);
    const plan = await prepare([{ kind: "delete", path: directory }]);
    const child = path.join(directory, "late.txt");
    fs.writeFileSync(child, "late");

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(child, "utf8"), "late");
  });

  it("deletes a directory recursively", async () => {
    const directory = at("full");
    write(path.join("full", "nested", "file.txt"));
    const plan = await prepare([{ kind: "delete", path: directory, options: { recursive: true } }]);

    assert.equal((await plan.executeNext()).status, "applied");
    assert.equal(fs.existsSync(directory), false);
  });

  it("restores a directory if a child changed while it was moved for recursive deletion", async (t) => {
    const directory = at("full");
    const child = write(path.join("full", "nested", "file.txt"), "before");
    const plan = await prepare([{ kind: "delete", path: directory, options: { recursive: true } }]);
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      await rename(from, to);
      if (from === directory) fs.writeFileSync(path.join(to, "nested", "file.txt"), "edited");
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.readFileSync(child, "utf8"), "edited");
    assert.deepEqual(fs.readdirSync(root), ["full"]);
  });

  it("reports exact remaining child effects after a partial recursive delete", async (t) => {
    const directory = at("full");
    const first = write(path.join("full", "first.txt"), "first");
    write(path.join("full", "second.txt"), "second");
    const plan = await prepare([{ kind: "delete", path: directory, options: { recursive: true } }]);
    let didEvent;
    executor.onDidExecuteStep((event) => (didEvent = event));
    t.mock.method(fs.promises, "rm", async (target) => {
      if (path.basename(target).includes("lumine-delete")) {
        await fs.promises.unlink(path.join(target, "first.txt"));
        throw new Error("partial removal");
      }
      throw new Error(`Unexpected removal: ${target}`);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [{ kind: "delete", path: first, isDirectory: false }]);
    assert.equal(didEvent.eventTrace.internalRoots.length, 1);
    assert.ok(didEvent.eventTrace.internalRoots[0].path.includes(".lumine-delete-"));
    assert.equal(didEvent.eventTrace.internalRoots[0].recursive, true);
    assert.deepEqual(didEvent.eventTrace.coveredRoots, [
      { path: directory, recursive: true },
      { path: first, recursive: false },
    ]);
    assert.equal(fs.existsSync(directory), true);
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.readFileSync(path.join(directory, "second.txt"), "utf8"), "second");
  });

  it("aborts prepare and execute without mutation", async () => {
    const target = at("target.txt");
    const controller = new AbortController();
    controller.abort();
    const failed = await executor.prepare([{ kind: "create", path: target }], {
      signal: controller.signal,
    });
    assert.equal(failed.status, "failed");

    const plan = await prepare([{ kind: "create", path: target }]);
    const result = await plan.executeNext({ signal: controller.signal });
    assert.equal(result.status, "failed");
    assert.deepEqual(result.effects, []);
    assert.equal(fs.existsSync(target), false);
  });

  it("treats an identical rename as a successful no-op", async () => {
    const target = write("same.txt", "same");
    const plan = await prepare([{ kind: "rename", oldPath: target, newPath: target }]);

    assert.deepEqual(await plan.executeNext(), { status: "skipped", effects: [] });
    assert.equal(fs.readFileSync(target, "utf8"), "same");
  });

  it("applies a case-only rename without replacing another entry", async () => {
    const source = write("MixedCase.txt", "case");
    const target = at("mixedcase.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.ok(fs.readdirSync(root).includes("mixedcase.txt"));
    assert.equal(fs.readFileSync(target, "utf8"), "case");
  });

  it("applies a case-only rename of a file created by an earlier plan step", async () => {
    const source = at("MixedCase.txt");
    const target = at("mixedcase.txt");
    const plan = await prepare([
      { kind: "create", path: source },
      { kind: "rename", oldPath: source, newPath: target },
    ]);

    assert.deepEqual(plan.describe(), [{ status: "apply" }, { status: "apply" }]);
    const createResult = await plan.executeNext();
    assert.equal(createResult.status, "applied", createResult.reason);
    const renameResult = await plan.executeNext();
    assert.equal(renameResult.status, "applied", renameResult.reason);
    assert.ok(fs.readdirSync(root).includes("mixedcase.txt"));
  });

  it("reports a committed rename when post-commit bookkeeping fails", async (t) => {
    const source = write("source.txt", "source");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let published = false;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      const result = await originalRename(from, to);
      if (from === source && to === target) published = true;
      return result;
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let publishedTargetReads = 0;
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (published && filePath === target && ++publishedTargetReads === 2) {
        throw new Error("bookkeeping failed");
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [
      { kind: "rename", oldPath: source, newPath: target, isDirectory: false },
    ]);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "source");
  });

  it("reports a committed local rename when its destination stays unreadable", async (t) => {
    const source = write("source.txt", "source");
    const target = at("target.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let published = false;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      const result = await originalRename(from, to);
      if (from === source && to === target) published = true;
      return result;
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (published && filePath === target) {
        const error = new Error("destination unreadable");
        error.code = "EACCES";
        throw error;
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [
      { kind: "rename", oldPath: source, newPath: target, isDirectory: false },
    ]);
    assert.deepEqual(result.cleanupPaths, [target]);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "source");
  });

  it("reports a committed case-only rename when its destination stays unreadable", async (t) => {
    if (process.platform !== "win32") return;
    const source = write("MixedCase.txt", "source");
    const target = at("mixedcase.txt");
    const plan = await prepare([{ kind: "rename", oldPath: source, newPath: target }]);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let published = false;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      const result = await originalRename(from, to);
      if (path.basename(from).includes(".lumine-case-") && to === target) published = true;
      return result;
    });
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (filePath) => {
      if (published && filePath === target) {
        const error = new Error("destination unreadable");
        error.code = "EACCES";
        throw error;
      }
      return originalLstat(filePath);
    });

    const result = await plan.executeNext();

    assert.equal(result.status, "failed");
    assert.equal(result.partial, true);
    assert.deepEqual(result.effects, [
      { kind: "rename", oldPath: source, newPath: target, isDirectory: false },
    ]);
    assert.deepEqual(result.cleanupPaths, [target]);
    assert.ok(fs.readdirSync(root).includes("mixedcase.txt"));
  });

  it("treats distinct hard-link names as a destination conflict", async () => {
    const source = write("linked-source.txt", "linked");
    const target = at("linked-alias.txt");
    fs.linkSync(source, target);

    const result = await executor.prepare([{ kind: "rename", oldPath: source, newPath: target }]);

    assert.equal(result.status, "failed");
    assert.ok(result.reason.includes("already exists"));
  });

  it("can overwrite a distinct hard-link name without treating its ctime change as stale", async () => {
    const source = write("source.txt", "linked");
    const target = at("target.txt");
    fs.linkSync(source, target);
    const plan = await prepare([
      { kind: "rename", oldPath: source, newPath: target, options: { overwrite: true } },
    ]);

    const result = await plan.executeNext();

    assert.equal(result.status, "applied");
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "linked");
  });

  it("refuses to move a directory into itself or replace its ancestor", async () => {
    const source = at("source");
    fs.mkdirSync(path.join(source, "child"), { recursive: true });

    const intoSelf = await executor.prepare([
      { kind: "rename", oldPath: source, newPath: path.join(source, "child", "moved") },
    ]);
    const overAncestor = await executor.prepare([
      {
        kind: "rename",
        oldPath: path.join(source, "child"),
        newPath: source,
        options: { overwrite: true },
      },
    ]);

    assert.equal(intoSelf.status, "failed");
    assert.equal(overAncestor.status, "failed");
  });

  it("refuses filesystem roots and a symlink used as a destination parent", async () => {
    const rootResult = await executor.prepare([
      { kind: "delete", path: path.parse(root).root, options: { recursive: true } },
    ]);
    assert.equal(rootResult.status, "failed");

    const realDirectory = at("real");
    const linkedDirectory = at("linked");
    fs.mkdirSync(realDirectory);
    fs.symlinkSync(
      realDirectory,
      linkedDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );
    const linkedResult = await executor.prepare([
      { kind: "create", path: path.join(linkedDirectory, "file.txt") },
    ]);
    assert.equal(linkedResult.status, "failed");
    assert.ok(linkedResult.reason.includes("not a directory"));
  });
});
