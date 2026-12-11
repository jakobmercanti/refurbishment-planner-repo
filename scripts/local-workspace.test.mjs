import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync, symlinkSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { workspacePaths, workspaceEnvironment, prepareWorkspace } from "./local-workspace.mjs";

function fixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), "renovation-workspace-test-"));
  const source = path.join(base, "source with spaces"); mkdirSync(source);
  execFileSync("git", ["init", "--quiet", source]);
  return { base, source, paths: workspacePaths(source, { RENOVATION_FIT_CACHE_HOME: path.join(base, "cache") }) };
}

test("all generated paths stay outside the source, even when the checkout has spaces", () => {
  const f = fixture();
  try {
    const environment = workspaceEnvironment(f.paths);
    for (const value of [f.paths.runtime, f.paths.logs, f.paths.temp, f.paths.export,
      environment.UV_CACHE_DIR, environment.PYTHONPYCACHEPREFIX, environment.BROWSER_ARTIFACTS])
      assert.ok(!value.startsWith(f.source + path.sep), value);
    assert.throws(() => workspacePaths(f.source, { RENOVATION_FIT_CACHE_HOME: path.join(f.source, "cache") }), /outside/);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test("source edits and deletions refresh the disposable copy without deleting generated builds", () => {
  const f = fixture();
  try {
    mkdirSync(path.join(f.source, "frontend"));
    const source = path.join(f.source, "frontend", "example.ts"); writeFileSync(source, "export const value = 1;");
    writeFileSync(path.join(f.source, ".gitignore"), "cache/\n"); mkdirSync(path.join(f.source, "cache"));
    writeFileSync(path.join(f.source, "cache", "large.tmp"), "not source");
    prepareWorkspace(f.paths);
    const copy = path.join(f.paths.runtime, "frontend", "example.ts");
    assert.equal(readFileSync(copy, "utf8"), "export const value = 1;");
    assert.ok(!existsSync(path.join(f.paths.runtime, "cache", "large.tmp")));
    writeFileSync(source, "export const value = 200;"); prepareWorkspace(f.paths);
    assert.equal(readFileSync(copy, "utf8"), "export const value = 200;");
    const build = path.join(f.paths.runtime, "frontend", "out"); mkdirSync(build);
    writeFileSync(path.join(build, "index.html"), "generated"); unlinkSync(source); prepareWorkspace(f.paths);
    assert.ok(!existsSync(copy)); assert.equal(readFileSync(path.join(build, "index.html"), "utf8"), "generated");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test("a corrupted local manifest cannot remove files outside its disposable copy", () => {
  const f = fixture();
  try {
    prepareWorkspace(f.paths);
    const outside = path.join(f.base, "keep.txt"); writeFileSync(outside, "keep");
    writeFileSync(path.join(f.paths.root, "source-manifest.json"), JSON.stringify({ "../../keep.txt": "old" }));
    assert.throws(() => prepareWorkspace(f.paths), /Invalid source manifest path/);
    assert.equal(readFileSync(outside, "utf8"), "keep");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test("Python contract tests can reuse the installed environment without copying it", () => {
  const f = fixture();
  try {
    mkdirSync(path.join(f.source, ".venv"));
    writeFileSync(path.join(f.source, ".venv", "environment.txt"), "installed");
    writeFileSync(path.join(f.source, ".gitignore"), ".venv/\n");
    prepareWorkspace(f.paths);
    assert.equal(readFileSync(path.join(f.paths.runtime, ".venv", "environment.txt"), "utf8"), "installed");
    assert.ok(!JSON.parse(readFileSync(path.join(f.paths.root, "source-manifest.json"), "utf8"))[".venv/environment.txt"]);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test("a stale manifest cannot delete an installed package through a dependency junction", () => {
  const f = fixture();
  try {
    mkdirSync(path.join(f.source, ".venv"));
    const installed = path.join(f.source, ".venv", "keep.txt"); writeFileSync(installed, "keep");
    writeFileSync(path.join(f.source, ".gitignore"), ".venv/\n"); prepareWorkspace(f.paths);
    writeFileSync(path.join(f.paths.root, "source-manifest.json"), JSON.stringify({ ".venv/keep.txt": "old" }));
    prepareWorkspace(f.paths);
    assert.equal(readFileSync(installed, "utf8"), "keep");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});


test("dev commands observe canonical source edits through the external local copy", { timeout: 20000 }, async () => {
  const f = fixture(); let child; let port;
  try {
    mkdirSync(path.join(f.source, "scripts"));
    writeFileSync(path.join(f.source, "scripts", "local-workspace.mjs"), readFileSync(new URL("./local-workspace.mjs", import.meta.url)));
    writeFileSync(path.join(f.source, "package.json"), JSON.stringify({ name: "workspace-test", type: "module",
      localWorkspace: { commands: { dev: [["node", "server.mjs"]] } } }));
    writeFileSync(path.join(f.source, "source.txt"), "before");
    writeFileSync(path.join(f.source, "server.mjs"), `import http from 'node:http'; import {readFileSync} from 'node:fs';
const server=http.createServer((req,res)=>{if(req.url==='/stop'){res.end('stopped');server.close();return;}
res.end(readFileSync('source.txt','utf8'));});
server.listen(0,'127.0.0.1',()=>console.log('PORT='+server.address().port));
setTimeout(()=>server.close(),15000).unref();`);
    child = spawn(process.execPath, [path.join(f.source, "scripts", "local-workspace.mjs"), ".", "dev"], {
      env: { ...process.env, RENOVATION_FIT_CACHE_HOME: path.join(f.base, "cache") }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    port = await new Promise((resolve, reject) => {
      child.stdout.on("data", value => { output += value; const match = output.match(/PORT=(\d+)/); if (match) resolve(Number(match[1])); });
      child.stderr.on("data", value => { output += value; });
      child.on("exit", code => { if (!/PORT=/.test(output)) reject(new Error(`Dev fixture exited ${code}: ${output}`)); });
    });
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "before");
    writeFileSync(path.join(f.source, "source.txt"), "after");
    let value;
    for (let attempt = 0; attempt < 80; attempt++) {
      value = await (await fetch(`http://127.0.0.1:${port}/`)).text(); if (value === "after") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(value, "after", "canonical edits must reach the live local process");
    assert.equal(readFileSync(path.join(f.source, "source.txt"), "utf8"), "after");
  } finally {
    if (port) await fetch(`http://127.0.0.1:${port}/stop`).catch(() => {});
    if (child && child.exitCode === null) await new Promise(resolve => child.once("exit", resolve));
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("cache overrides cannot route generated files back into source through a directory link", () => {
  const f = fixture();
  try {
    const inside = path.join(f.source, "cache"); mkdirSync(inside);
    const alias = path.join(f.base, "cache-alias"); symlinkSync(inside, alias, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => workspacePaths(f.source, { RENOVATION_FIT_CACHE_HOME: alias }), /outside/);
    mkdirSync(f.paths.root, { recursive: true });
    symlinkSync(f.source, f.paths.runtime, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => prepareWorkspace(f.paths), /must not be a directory link/);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});
