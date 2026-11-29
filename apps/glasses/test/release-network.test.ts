import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const guard = join(app, "scripts/check-release-network.mjs");
const cli = join(app, "node_modules/.bin/evenhub");
const cloud = "https://pinpoint-api.qolso.com";
const root = mkdtempSync(join(tmpdir(), "pinpoint-release-guard-"));
const supported = typeof (zlib as unknown as { zstdDecompressSync?: unknown }).zstdDecompressSync === "function";
const requiresReleaseNode = { skip: supported ? false : "Release packaging needs Node 22.15; source checks still run on Node 22.13." };
after(() => rmSync(root, { recursive: true, force: true }));
let number = 0;

function fixture(pack = supported) {
  const dir = join(root, String(++number)); mkdirSync(dir);
  const manifest = JSON.parse(readFileSync(join(app, "app.json"), "utf8"));
  manifest.version = "9.8.7";
  manifest.permissions.find((entry: { name: string }) => entry.name === "network").whitelist = [cloud];
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", version: "9.8.7" }));
  writeFileSync(join(dir, "app.json"), JSON.stringify(manifest));
  mkdirSync(join(dir, "dist-even/assets"), { recursive: true });
  writeFileSync(join(dir, "dist-even/index.html"), '<!doctype html><script type="module" src="./assets/app.js"></script><link rel="stylesheet" href="./assets/app.css">');
  writeFileSync(join(dir, "dist-even/assets/app.js"), 'console.log("release fixture");');
  writeFileSync(join(dir, "dist-even/assets/app.css"), 'body{color:green}');
  symlinkSync(join(app, "node_modules"), join(dir, "node_modules"), "dir");
  const produce = () => {
    assert.equal(JSON.parse(readFileSync(join(app, "node_modules/@evenrealities/evenhub-cli/package.json"), "utf8")).version, "0.2.0", "Update golden format tests when upgrading the pinned CLI");
    execFileSync(cli, ["pack", "app.json", "dist-even", "--sdk-ver", "0.0.16", "-o", "fixture.ehpk"], { cwd: dir, stdio: "pipe" });
  };
  if (pack) produce();
  return { dir, manifest, produce, save: () => writeFileSync(join(dir, "app.json"), JSON.stringify(manifest)) };
}
function run(dir: string, args: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [guard, ...args], { cwd: dir, env: { ...process.env, VITE_PINPOINT_SERVER: "", ...env }, encoding: "utf8" });
  return { code: result.status, output: result.stdout + result.stderr };
}
function corrupt(dir: string, mutate: (bytes: Buffer) => Buffer) {
  const file = join(dir, "fixture.ehpk"); writeFileSync(file, mutate(readFileSync(file)));
}
function seal(body: Buffer) {
  const footer = Buffer.alloc(68); footer.writeUInt32LE(0xbaa9bae3); createHash("sha512").update(body).digest().copy(footer, 4);
  return Buffer.concat([body, footer]);
}
function records(bytes: Buffer) {
  const key = Buffer.from("EVEN REALITIES");
  const records: { start: number; end: number; name: string; payload: number }[] = [];
  let start = 20;
  for (let index = 0; index < bytes.readUInt32LE(12); index++) {
    const directory = bytes.readUInt32LE(start) === 0xbaa9bae5, header = directory ? 8 : 16;
    const length = bytes.readUInt16LE(start + (directory ? 6 : 14));
    const name = bytes.subarray(start + header, start + header + length).map((byte, n) => byte ^ key[n % key.length]!).toString();
    const payload = start + header + length;
    const end = payload + (directory ? 0 : bytes.readUInt32LE(start + 4));
    records.push({ start, end, name, payload }); start = end;
  }
  return records;
}

test("accepts cloud-only source without needing the package decompressor", () => {
  const f = fixture(false); assert.equal(run(f.dir).code, 0);
});
test("validates all real pinned-CLI directory/file records, checksum, entrypoint and build assets", requiresReleaseNode, () => {
  const f = fixture(); const result = run(f.dir, ["--package", "fixture.ehpk"]);
  assert.equal(result.code, 0, result.output); assert.match(result.output, /complete EHPK integrity/);
});
test("rejects the actual old public release with development loopback origins when locally available", { skip: !supported || !existsSync(resolve(app, "../../demo/out/release-1.2.0-checks/public-pinpoint.ehpk")) }, () => {
  const f = fixture(); const result = run(f.dir, ["--package", resolve(app, "../../demo/out/release-1.2.0-checks/public-pinpoint.ehpk")]);
  assert.notEqual(result.code, 0); assert.match(result.output, /127\.0\.0\.1/);
});
test("rejects real CLI packages with extra network addresses and reports the bad origin", requiresReleaseNode, () => {
  const f = fixture(); f.manifest.permissions.find((entry: {name: string}) => entry.name === "network").whitelist.push("http://127.0.0.1:8787"); f.save(); f.produce();
  const result = run(f.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /http:\/\/127\.0\.0\.1:8787/);
});
test("rejects missing and duplicate cloud permissions", () => {
  const f = fixture(false), permission = f.manifest.permissions.find((entry: {name: string}) => entry.name === "network");
  for (const addresses of [[], [cloud, cloud]]) { permission.whitelist = addresses; f.save(); assert.notEqual(run(f.dir).code, 0); }
});
test("rejects stale source and packaged versions", requiresReleaseNode, () => {
  const f = fixture(); f.manifest.version = "9.8.6"; f.save(); assert.notEqual(run(f.dir).code, 0); f.produce();
  f.manifest.version = "9.8.7"; f.save(); const result = run(f.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /version/);
});
test("rejects a different packaged app identity or entrypoint even with the right version and origin", requiresReleaseNode, () => {
  for (const field of ["package_id", "entrypoint"]) {
    const f = fixture(), original = f.manifest[field];
    f.manifest[field] = field === "package_id" ? "com.pinpoint.audit.other" : "other.html";
    if (field === "entrypoint") writeFileSync(join(f.dir, "dist-even/other.html"), readFileSync(join(f.dir, "dist-even/index.html")));
    f.save(); f.produce(); f.manifest[field] = original; f.save();
    const result = run(f.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /identity or entrypoint does not match/);
  }
});
test("rejects truncated headers and removed package footer", requiresReleaseNode, () => {
  for (const cut of [12, -1]) { const f = fixture(); corrupt(f.dir, bytes => bytes.subarray(0, cut)); assert.notEqual(run(f.dir, ["--package", "fixture.ehpk"]).code, 0); }
});
test("rejects truncation immediately after the valid first manifest, even with a newly valid footer", requiresReleaseNode, () => {
  const f = fixture(); corrupt(f.dir, bytes => seal(bytes.subarray(0, records(bytes)[0]!.end)));
  const result = run(f.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /Truncated EHPK record/);
});
test("rejects a self-consistent manifest-only archive because the entrypoint is missing", requiresReleaseNode, () => {
  const f = fixture(); corrupt(f.dir, bytes => { const body = Buffer.from(bytes.subarray(0, records(bytes)[0]!.end)); body.writeUInt32LE(1, 12); return seal(body); });
  const result = run(f.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /entrypoint is missing/);
});
test("rejects corrupted payloads both by footer integrity and decompression with a recomputed footer", requiresReleaseNode, () => {
  for (const newFooter of [false, true]) { const f = fixture(); corrupt(f.dir, bytes => { const target = records(bytes).find(record => record.name === "dist/assets/app.js")!; bytes[target.payload] = bytes[target.payload]! ^ 255; return newFooter ? seal(bytes.subarray(0, -68)) : bytes; }); assert.notEqual(run(f.dir, ["--package", "fixture.ehpk"]).code, 0); }
});
test("rejects over-limit decoded sizes and out-of-bounds packed sizes before allocating payloads", requiresReleaseNode, () => {
  for (const fieldOffset of [4, 8]) {
    const f = fixture(); corrupt(f.dir, bytes => { const entry = records(bytes).find(record => record.name === "dist/assets/app.js")!; bytes.writeUInt32LE(0xffffffff, entry.start + fieldOffset); return seal(bytes.subarray(0, -68)); });
    const result = run(f.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /Truncated EHPK record|payload exceeds release limits/);
  }
});
test("rejects an inconsistent record count and a missing required built asset", requiresReleaseNode, () => {
  const count = fixture(); corrupt(count.dir, bytes => { bytes.writeUInt32LE(bytes.readUInt32LE(12) + 1, 12); return seal(bytes.subarray(0, -68)); });
  assert.notEqual(run(count.dir, ["--package", "fixture.ehpk"]).code, 0);
  const missing = fixture(); corrupt(missing.dir, bytes => { const entry = records(bytes).find(record => record.name === "dist/assets/app.js")!; const body = Buffer.concat([bytes.subarray(0, entry.start), bytes.subarray(entry.end, -68)]); body.writeUInt32LE(body.readUInt32LE(12) - 1, 12); return seal(body); });
  const result = run(missing.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /assets do not match|asset .*missing/);
});
test("rejects a package whose asset bytes differ from the finished build", requiresReleaseNode, () => {
  const f = fixture(); writeFileSync(join(f.dir, "dist-even/assets/app.js"), 'console.log("new, not packaged");');
  const result = run(f.dir, ["--package", "fixture.ehpk"]); assert.notEqual(result.code, 0); assert.match(result.output, /differs from the finished build/);
});
test("rejects release overrides from process and mode files without logging credentials", requiresReleaseNode, () => {
  const f = fixture();
  const value = "https://fixture-user:fixture-password@wrong.example.invalid/path?token=fixture-query#fixture-fragment";
  const result = run(f.dir, ["--build-inputs"], { VITE_PINPOINT_SERVER: value });
  assert.notEqual(result.code, 0); assert.match(result.output, /https:\/\/wrong\.example\.invalid/); assert.doesNotMatch(result.output, /fixture-user|fixture-password|fixture-query|fixture-fragment/);
  writeFileSync(join(f.dir, ".env.evenhub.local"), "VITE_PINPOINT_SERVER=http://127.0.0.1:8788\n");
  const mode = spawnSync(process.execPath, [guard, "--build-inputs"], { cwd: f.dir, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "VITE_PINPOINT_SERVER")), encoding: "utf8" });
  assert.notEqual(mode.status, 0); assert.match(mode.stderr, /127\.0\.0\.1:8788/);
});
test("never prints userinfo or query secrets from an unexpected manifest address", () => {
  const f = fixture(false); f.manifest.permissions.find((entry: {name:string}) => entry.name === "network").whitelist.push("https://fixture-user:fixture-password@wrong.example.invalid/?token=fixture-query"); f.save();
  const result = run(f.dir); assert.notEqual(result.code, 0); assert.match(result.output, /https:\/\/wrong\.example\.invalid/); assert.doesNotMatch(result.output, /fixture-user|fixture-password|fixture-query/);
});
