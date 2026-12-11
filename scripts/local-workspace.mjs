import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, realpathSync, lstatSync, mkdirSync, readdirSync, readFileSync, copyFileSync, writeFileSync, renameSync, unlinkSync, symlinkSync, watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = process.env.RENOVATION_FIT_RUNTIME_ROOT === moduleRoot
  ? process.env.RENOVATION_FIT_SOURCE_ROOT : moduleRoot;

export function isWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}

function physicalPath(value) {
  let ancestor = path.resolve(value); const missing = [];
  while (!existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("No existing parent for cache directory.");
    missing.unshift(path.basename(ancestor)); ancestor = parent;
  }
  return path.join(realpathSync.native(ancestor), ...missing);
}

export function workspacePaths(source = sourceRoot, environment = process.env) {
  source = realpathSync.native(source);
  const identity = (process.platform === "win32" ? source.toLowerCase() : source).replaceAll("\\", "/");
  const id = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  const cacheHome = physicalPath(environment.RENOVATION_FIT_CACHE_HOME || path.join(
    process.platform === "win32" ? (environment.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"))
      : (environment.XDG_CACHE_HOME || path.join(os.homedir(), ".cache")), "RenovationFit"));
  if (isWithin(source, cacheHome)) throw new Error("RENOVATION_FIT_CACHE_HOME must be outside the source checkout.");
  const root = path.join(cacheHome, "workspaces", id);
  return { source, root, runtime: path.join(root, "source"), logs: path.join(root, "logs"), temp: path.join(root, "tmp"),
    artifacts: path.join(root, "artifacts"), bundles: path.join(root, "bundles"), cache: path.join(root, "cache"),
    export: path.join(root, "source", "frontend", "out") };
}

export function workspaceEnvironment(paths) {
  return { ...process.env, RENOVATION_FIT_SOURCE_ROOT: paths.source, RENOVATION_FIT_RUNTIME_ROOT: paths.runtime,
    RENOVATION_FIT_EXPORT_DIR: paths.export, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp,
    UV_CACHE_DIR: path.join(paths.cache, "uv"), PYTHONPYCACHEPREFIX: path.join(paths.cache, "pycache"),
    RUFF_CACHE_DIR: path.join(paths.cache, "ruff"), MYPY_CACHE_DIR: path.join(paths.cache, "mypy"),
    COVERAGE_FILE: path.join(paths.cache, "coverage", ".coverage"),
    npm_config_cache: path.join(paths.cache, "npm"), npm_config_store_dir: path.join(paths.cache, "pnpm"),
    PNPM_CONFIG_STORE_DIR: path.join(paths.cache, "pnpm"),
    BROWSER_ARTIFACTS: paths.artifacts };
}

function targetPath(runtime, relative) {
  const target = path.resolve(runtime, relative);
  if (!relative || path.isAbsolute(relative) || !isWithin(runtime, target) || target === runtime ||
    relative.split(/[\\/]/).some(part => [".git", "node_modules", ".venv"].includes(part)))
    throw new Error("Invalid source manifest path: " + relative);
  for (let parent = target; parent !== runtime; parent = path.dirname(parent)) {
    if (existsSync(parent) && lstatSync(parent).isSymbolicLink() && !isWithin(runtime, realpathSync.native(parent)))
      throw new Error("Source manifest must not write through an external link: " + relative);
  }
  return target;
}

export function prepareWorkspace(paths = workspacePaths()) {
  for (const directory of [paths.root, paths.runtime]) {
    if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw new Error("The disposable workspace must not be a directory link.");
  }
  for (const directory of [paths.runtime, paths.logs, paths.temp, paths.artifacts, paths.bundles,
    path.join(paths.cache, "coverage")]) mkdirSync(directory, { recursive: true });
  const manifestPath = path.join(paths.root, "source-manifest.json");
  const previous = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
  const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: paths.source, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0").filter(Boolean);
  const environments = ["", "frontend"].flatMap(relative => {
    const directory = path.join(paths.source, relative);
    return existsSync(directory) ? readdirSync(directory).filter(name => /^\.env(?:\..*)?$/.test(name))
      .map(name => path.join(relative, name)) : [];
  });
  const next = {};
  const dependencyPath = relative => relative.split(/[\\/]/).some(part => [".git", "node_modules", ".venv"].includes(part));
  for (const relative of new Set([...tracked, ...environments])) {
    if (dependencyPath(relative)) continue;
    const source = targetPath(paths.source, relative);
    if (!existsSync(source)) continue; // A tracked deletion is still listed until it is committed.
    const stat = lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink()) continue; // Never traverse submodules or linked checkouts.
    const target = targetPath(paths.runtime, relative);
    const signature = `${stat.size}:${stat.mtimeMs}`;
    if (previous[relative] !== signature || !existsSync(target)) {
      mkdirSync(path.dirname(target), { recursive: true }); copyFileSync(source, target);
    }
    next[relative] = signature;
  }
  for (const relative of Object.keys(previous)) {
    // Ignore obsolete dependency entries without ever following or deleting their links.
    if (dependencyPath(relative)) continue;
    if (!(relative in next)) {
      const target = targetPath(paths.runtime, relative);
      if (existsSync(target) && lstatSync(target).isFile()) unlinkSync(target);
    }
  }
  for (const relative of ["node_modules", "frontend/node_modules", ".venv"]) {
    const installed = path.join(paths.source, relative);
    const target = path.join(paths.runtime, relative);
    if (existsSync(installed) && !existsSync(target)) {
      mkdirSync(path.dirname(target), { recursive: true });
      symlinkSync(installed, target, process.platform === "win32" ? "junction" : "dir");
    }
  }
  const temporary = manifestPath + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify(next)); renameSync(temporary, manifestPath);
  return paths;
}

function watchSource(paths) {
  const observers = []; let timer; let pending = false;
  const update = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (pending) return;
      pending = true;
      try { prepareWorkspace(paths); } catch (error) { console.error("Could not refresh local source copy:", error.message); }
      finally { pending = false; }
    }, 60);
  };
  // Avoid recursive watchers on installed packages, Git metadata and user data.
  for (const relative of ["frontend/app", "frontend/components", "frontend/lib", "frontend/types", "frontend/public", "public", "deployment"]) {
    const directory = path.join(paths.source, relative);
    if (existsSync(directory)) observers.push(watch(directory, { recursive: true }, update));
  }
  for (const relative of ["", "frontend"]) {
    const directory = path.join(paths.source, relative);
    if (existsSync(directory)) observers.push(watch(directory, (_, name) => {
      if (name && !["node_modules", ".git", "data"].includes(String(name))) update();
    }));
  }
  return () => { clearTimeout(timer); for (const observer of observers) observer.close(); };
}

export async function runWorkspace(project, task, extra = []) {
  const paths = prepareWorkspace();
  const cwd = project === "." ? paths.runtime : targetPath(paths.runtime, project);
  const sourceProject = project === "." ? paths.source : targetPath(paths.source, project);
  const packageFile = JSON.parse(readFileSync(path.join(sourceProject, "package.json"), "utf8"));
  const commands = packageFile.localWorkspace?.commands?.[task];
  if (!commands?.length) throw new Error("No local workspace command configured for " + task);
  const stopWatching = task === "dev" ? watchSource(paths) : () => {};
  const environment = workspaceEnvironment(paths);
  try {
    for (let index = 0; index < commands.length; index++) {
      const [binary, ...args] = commands[index];
      let executable = binary === "node" ? process.execPath : binary;
      if (binary === "pnpm") {
        const manager = process.env.npm_execpath;
        if (!manager || !existsSync(manager)) throw new Error("Run this command through pnpm so its package-manager executable is available.");
        if (/\.[cm]?js$/.test(manager)) { executable = process.execPath; args.unshift(manager); }
        else { executable = manager; if (/bun(?:\.exe)?$/i.test(manager) && args[0] === "dlx") args[0] = "x"; }
      }
      if (binary === "node" && args[0] && !args[0].startsWith("-") && !path.isAbsolute(args[0])) args[0] = path.resolve(cwd, args[0]);
      const forwarded = index === commands.length - 1 ? extra : [];
      const code = await new Promise((resolve, reject) => {
        const child = spawn(executable, [...args, ...forwarded], { cwd, env: environment, stdio: "inherit" });
        const stop = () => child.kill();
        process.once("SIGINT", stop); process.once("SIGTERM", stop);
        child.on("error", reject);
        child.on("exit", code => {
          process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); resolve(code ?? 1);
        });
      });
      if (code !== 0) return code;
    }
    return 0;
  } finally { stopWatching(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "paths") console.log(JSON.stringify(workspacePaths()));
  else if (process.argv[2] === "prepare") console.log(JSON.stringify(prepareWorkspace()));
  else {
    const [, , project = "frontend", task = "dev", ...args] = process.argv;
    process.exitCode = await runWorkspace(project, task, args);
  }
}
