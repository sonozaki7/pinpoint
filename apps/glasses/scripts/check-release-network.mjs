// Release guard for the pinned EvenHub CLI 0.2.0 EHPK v1 writer.
// The format constants are exercised against packages made by that actual CLI,
// including its directory records and SHA-512 footer; this is not a ZIP reader.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { loadEnv } from "vite";

const CLOUD = "https://pinpoint-api.qolso.com";
const HEADER_BYTES = 20, FOOTER_BYTES = 68;
const FILE_TAG = 0xbaa9bae4, DIRECTORY_TAG = 0xbaa9bae5, FOOTER_TAG = 0xbaa9bae3;
const MAX_PACKAGE = 64 * 1024 * 1024, MAX_FILE = 32 * 1024 * 1024;
const MAX_TOTAL = 128 * 1024 * 1024, MAX_RECORDS = 4096, MAX_MANIFEST = 64 * 1024;
const MASK = Buffer.from("EVEN REALITIES");
const unmask = (buffer) => buffer.map((byte, index) => byte ^ MASK[index % MASK.length]);

function fail(message) { throw new Error(message); }
function safeAddress(value) {
  if (typeof value !== "string") return "(invalid address)";
  try {
    const url = new URL(value);
    // Origins omit userinfo, paths, queries and fragments. Never echo an
    // unexpected environment value or URL verbatim in a release log.
    return ["http:", "https:"].includes(url.protocol) ? url.origin : "(unsupported URL scheme)";
  } catch { return "(invalid address)"; }
}
function safeName(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    !/[\x00-\x1f\x7f\\:]/.test(value) && !posix.isAbsolute(value) &&
    value.split("/").every(part => part && part !== "." && part !== "..");
}

export function checkManifest(manifest, label, version) {
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.permissions)) fail(`${label}: invalid app manifest.`);
  const entries = manifest.permissions.filter(entry => entry?.name === "network");
  const addresses = entries.flatMap(entry => Array.isArray(entry.whitelist) ? entry.whitelist : []);
  const unexpected = addresses.filter(address => address !== CLOUD);
  if (unexpected.length) fail(`${label}: unexpected network address(es): ${unexpected.map(safeAddress).join(", ")}. Expected only ${CLOUD}.`);
  if (entries.length !== 1 || addresses.length !== 1) fail(`${label}: expected exactly one network permission listing ${CLOUD} once.`);
  if (manifest.version !== version) fail(`${label}: package version does not match package.json.`);
  if (!safeName(manifest.entrypoint)) fail(`${label}: invalid app entrypoint.`);
}

function requirePackageReader() {
  if (typeof zlib.zstdDecompressSync !== "function") fail("Release packaging requires Node.js 22.15 or newer; ordinary development checks still support Node.js 22.13.");
}

export function readPackageFiles(file) {
  requirePackageReader();
  const info = statSync(file);
  if (!info.isFile() || info.size > MAX_PACKAGE || info.size < HEADER_BYTES + FOOTER_BYTES + 16) fail("Unsupported or incomplete EHPK package.");
  const data = readFileSync(file), trailer = data.length - FOOTER_BYTES;
  if (data.toString("ascii", 0, 4) !== "EHPK" || data.readUInt16LE(4) !== 1 ||
      data.readUInt16LE(6) !== 1 || data.readUInt32LE(8) !== HEADER_BYTES || data.readUInt32LE(16) !== 0) fail("Unsupported EHPK v1 header.");
  const count = data.readUInt32LE(12);
  if (!count || count > MAX_RECORDS || data.readUInt32LE(trailer) !== FOOTER_TAG) fail("Invalid EHPK record count or footer.");
  const checksum = createHash("sha512").update(data.subarray(0, trailer)).digest();
  if (!checksum.equals(data.subarray(trailer + 4))) fail("EHPK integrity checksum does not match.");
  let offset = HEADER_BYTES, total = 0;
  const names = new Set(), directories = new Set(), files = new Map();
  const need = bytes => { if (offset + bytes > trailer) fail("Truncated EHPK record."); };
  for (let index = 0; index < count; index++) {
    need(8);
    const kind = data.readUInt32LE(offset), directory = kind === DIRECTORY_TAG;
    if (!directory && kind !== FILE_TAG) fail("Unsupported EHPK record kind.");
    const header = directory ? 8 : 16;
    need(header);
    if ((directory ? data.readUInt16LE(offset + 4) : data.readUInt16LE(offset + 12)) !== (directory ? 0xaabd : 0xb701)) fail("Unsupported EHPK record encoding.");
    const length = data.readUInt16LE(offset + (directory ? 6 : 14));
    if (!length || length > 1024) fail("Invalid EHPK record name length.");
    need(header + length);
    let name;
    try { name = new TextDecoder("utf-8", { fatal: true }).decode(unmask(data.subarray(offset + header, offset + header + length))); }
    catch { fail("Invalid EHPK record name."); }
    if (!safeName(name) || names.has(name)) fail("Unsafe or duplicate EHPK record name.");
    names.add(name);
    if (index === 0 && (directory || name !== "app.json")) fail("First EHPK record must be app.json.");
    if (name !== "app.json" && name !== "dist" && !name.startsWith("dist/")) fail("Unexpected EHPK build root.");
    if (directory) {
      directories.add(name);
      offset += header + length;
      continue;
    }
    const packed = data.readUInt32LE(offset + 4), unpacked = data.readUInt32LE(offset + 8);
    if (!packed || unpacked > MAX_FILE || (name === "app.json" && unpacked > MAX_MANIFEST) || total + unpacked > MAX_TOTAL) fail("EHPK payload exceeds release limits.");
    need(header + length + packed);
    const start = offset + header + length;
    let content;
    try { content = zlib.zstdDecompressSync(unmask(data.subarray(start, start + packed)), { maxOutputLength: Math.max(1, unpacked) }); }
    catch { fail("Corrupt EHPK compressed payload."); }
    if (content.length !== unpacked) fail("Incorrect EHPK payload size.");
    files.set(name, content);
    total += unpacked;
    offset = start + packed;
  }
  if (offset !== trailer) fail("EHPK records do not exactly fill the package.");
  for (const name of names) {
    const parent = posix.dirname(name);
    if (parent !== "." && !directories.has(parent)) fail("EHPK parent directory is missing.");
  }
  return files;
}

function builtFiles(folder) {
  const files = new Map();
  let total = 0;
  function walk(directory, prefix = "") {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = prefix + entry.name, path = join(directory, entry.name);
      if (!safeName(name)) fail("Unsafe built asset name.");
      if (entry.isDirectory()) walk(path, name + "/");
      else if (entry.isFile()) {
        const size = statSync(path).size;
        if (size > MAX_FILE || total + size > MAX_TOTAL || files.size >= MAX_RECORDS) fail("Build output exceeds release limits.");
        files.set("dist/" + name, readFileSync(path)); total += size;
      } else fail("Build output must not contain links or special files.");
    }
  }
  try { walk(folder); } catch (error) {
    if (error?.code === "ENOENT") fail("Build output is missing. Run build:device before checking a package.");
    throw error;
  }
  return files;
}

export function checkReleaseNetwork(cwd, args = []) {
  const version = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).version;
  const source = JSON.parse(readFileSync(join(cwd, "app.json"), "utf8"));
  checkManifest(source, "app.json", version);
  const [mode, file] = args;
  if (mode === "--package" && file && args.length === 2) {
    const files = readPackageFiles(resolve(cwd, file));
    let manifest;
    try { manifest = JSON.parse(files.get("app.json").toString("utf8")); } catch { fail("Invalid packaged app.json."); }
    checkManifest(manifest, "packaged app.json", version);
    if (manifest.entrypoint !== source.entrypoint || manifest.package_id !== source.package_id) fail("Packaged app identity or entrypoint does not match app.json.");
    if (!files.has("dist/" + manifest.entrypoint)) fail("Packaged app entrypoint is missing.");
    const expected = builtFiles(join(cwd, "dist-even"));
    if (!expected.has("dist/" + source.entrypoint)) fail("Build entrypoint is missing.");
    if (files.size !== expected.size + 1) fail("Packaged assets do not match the finished build.");
    for (const [name, bytes] of expected) {
      if (!files.has(name) || !files.get(name).equals(bytes)) fail(`Packaged asset ${name} is missing or differs from the finished build.`);
    }
    console.log(`Verified ${basename(file)}: complete EHPK integrity, version ${version}, finished build assets, only ${CLOUD} allowed.`);
  } else if ((mode === undefined && args.length === 0) || (mode === "--build-inputs" && args.length === 1)) {
    if (mode === "--build-inputs") {
      requirePackageReader();
      const address = loadEnv("evenhub", cwd).VITE_PINPOINT_SERVER?.trim().replace(/\/+$/, "");
      if (address && address !== CLOUD) fail(`VITE_PINPOINT_SERVER: unexpected release server ${safeAddress(address)}; expected ${CLOUD}.`);
    }
  } else fail("Usage: check-release-network.mjs [--build-inputs | --package FILE]");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { checkReleaseNetwork(process.cwd(), process.argv.slice(2)); }
  catch (error) { console.error(error?.code ? "Could not read release inputs." : error.message); process.exitCode = 1; }
}
