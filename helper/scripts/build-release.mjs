import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { resolveSwiftDependencies } from "./resolve-swift.mjs";

const helper = resolve(import.meta.dirname, "..");
const build = join(helper, ".build");
const release = join(build, "release");
const executables = ["live-mindmap-helper", "live-mindmap-apple", "stt-bench"];
const apm = ".deps/webrtc-apm";

function output(command, args) {
  return execFileSync(command, args, { cwd: helper, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function addFiles(hash, path, accept = () => true) {
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = join(path, entry.name);
    if (entry.name === ".git") continue;
    if (entry.isDirectory()) addFiles(hash, child, accept);
    else if (entry.isFile() && accept(child)) addFile(hash, child);
    else if (entry.isSymbolicLink()) throw new Error(`Cannot fingerprint symlink: ${child}`);
  }
}

function addFile(hash, path) {
  const bytes = readFileSync(path);
  hash.update(JSON.stringify([relative(helper, path), bytes.length]));
  hash.update(bytes);
}

function fingerprint() {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([
    process.arch, output("swift", ["--version"]), output("xcrun", ["--find", "swift"]),
    output("xcrun", ["--sdk", "macosx", "--show-sdk-path"]),
    output("xcrun", ["--sdk", "macosx", "--show-sdk-build-version"]),
  ]));
  const alternateManifests = readdirSync(helper).filter((file) => /^Package@swift-.*\.swift$/.test(file)).sort();
  for (const file of ["Package.swift", "Package.resolved", "scripts/build-release.mjs", ...alternateManifests]) {
    addFile(hash, join(helper, file));
  }
  addFiles(hash, join(helper, "Sources"));
  addFiles(hash, join(helper, apm, "lib"));
  addFiles(hash, join(helper, apm, "src"));
  const generated = join(helper, apm, "build");
  if (existsSync(generated)) addFiles(hash, generated, (file) => /\.(?:h|hpp|inc|modulemap)$/.test(file));
  const abseil = realpathSync(join(helper, apm, "abseil"));
  if (!abseil.startsWith(join(helper, apm, "src") + "/")) throw new Error("External Abseil sources");
  hash.update(relative(helper, abseil));
  return hash.digest("hex");
}

function cacheLocation() {
  if (process.platform !== "darwin" || existsSync(join(helper, ".swiftpm"))
    || existsSync(join(helper, "Packages"))
    || Object.keys(process.env).some((key) =>
      /^(?:SWIFT|TOOLCHAINS$|SDKROOT$|DEVELOPER_DIR$|MACOSX_DEPLOYMENT_TARGET$|CC$|CXX$|CFLAGS$|CXXFLAGS$|LDFLAGS$|CPATH$|.*_INCLUDE_PATH$|LIBRARY_PATH$|DYLD_)/.test(key))) return;
  try {
    const root = output("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return join(root, "live-mindmap-release");
  } catch {
    return;
  }
}

function usable(dir) {
  try {
    for (const file of executables) accessSync(join(dir, file), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function restore(dir) {
  // SwiftPM writes to its platform-specific product directory. Its release entry is a symlink.
  const current = lstatSync(release, { throwIfNoEntry: false });
  if (current && !current.isSymbolicLink()) return false;
  mkdirSync(build, { recursive: true });
  const staging = mkdtempSync(join(build, ".release-link-"));
  try {
    symlinkSync(dir, join(staging, "release"), "dir");
    renameSync(join(staging, "release"), release);
    return true;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function publish(cache, dest, source) {
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(cache, ".release-"));
  try {
    for (const entry of readdirSync(source)) {
      if (executables.includes(entry) || /\.(bundle|dylib)$/.test(entry) || entry === "PackageFrameworks") {
        cpSync(join(source, entry), join(staging, entry), {
          recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
        });
      }
    }
    if (usable(staging) && !existsSync(dest)) renameSync(staging, dest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const cache = cacheLocation();
let key;
if (cache) {
  try {
    key = fingerprint();
    const dest = join(cache, key);
    if (usable(dest) && restore(dest)) {
      process.stdout.write("Reusing cached Swift release build.\n");
      process.exit(0);
    }
  } catch {
  }
}

const args = ["build", "-c", "release", "--package-path", "helper", "-Xswiftc", "-Osize"];
if (existsSync(join(helper, "Package.resolved"))) {
  args.push("--force-resolved-versions");
  if (!existsSync(join(build, "checkouts", "FluidAudio"))) {
    const resolved = resolveSwiftDependencies();
    if (resolved.error) throw resolved.error;
    if (resolved.status !== 0) process.exit(resolved.status ?? 1);
  }
}
const result = spawnSync("swift", args, { cwd: dirname(helper), stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

if (key && cache) {
  try {
    const dest = join(cache, key);
    if (!usable(dest) && key === fingerprint()) {
      const source = realpathSync(release);
      if (source.startsWith(build + "/")) {
        const lock = JSON.parse(readFileSync(join(helper, "Package.resolved"), "utf8"));
        for (const pin of lock.pins) {
          const checkout = join(build, "checkouts", pin.location.split("/").at(-1).replace(/\.git$/, ""));
          if (output("git", ["-C", checkout, "rev-parse", "HEAD"]) !== pin.state.revision
            || output("git", ["-C", checkout, "status", "--porcelain", "--untracked-files=all"])) process.exit(0);
        }
        publish(cache, dest, source);
      }
    }
  } catch {
  }
}
