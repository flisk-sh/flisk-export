import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("marks the generated CLI executable from a checkout path with spaces", (t) => {
  const root = mkdtempSync(join(tmpdir(), "flisk export "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "dist"));
  const script = join(root, "scripts", "mark-cli-executable.mjs");
  const cli = join(root, "dist", "cli.js");
  const source = "#!/usr/bin/env node\n";
  copyFileSync(new URL("./mark-cli-executable.mjs", import.meta.url), script);
  writeFileSync(cli, source);
  if (process.platform !== "win32") chmodSync(cli, 0o640);

  const args =
    process.platform === "win32"
      ? [script]
      : ["--import", "data:text/javascript,process.umask(0o077)", script];
  const result = spawnSync(process.execPath, args, { cwd: tmpdir(), encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(cli, "utf8"), source);
  if (process.platform !== "win32") assert.equal(statSync(cli).mode & 0o777, 0o740);
});
