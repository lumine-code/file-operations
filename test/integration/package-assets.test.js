const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

describe("file-operations package assets", () => {
  const root = path.join(__dirname, "../..");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  it("declares the executor service and the standard package test command", () => {
    assert.deepEqual(manifest.engines, { lumine: "^1.0.0" });
    assert.equal(manifest.scripts.test, "lumine --test test/integration");
    assert.deepEqual(manifest.providedServices["file-operations.executor"].versions, {
      "1.0.0": "provideFileOperationsExecutor",
    });
  });

  it("keeps the canonical description in the manifest and README", () => {
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    assert.equal(readme.split(/\r?\n/)[2], manifest.description);
    assert.equal(manifest.description.endsWith("."), true);
  });

  it("ships every runtime and service-documentation path", () => {
    for (const filePath of [
      "lib/main.js",
      "lib/main.d.ts",
      "lib/lazy-executor.js",
      "lib/executor.js",
      "docs/file-operations.executor.md",
    ]) {
      assert.equal(fs.existsSync(path.join(root, filePath)), true, filePath);
    }
  });
});
