import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { selectPrunableCliAssets } from "../scripts/prune-cli-release-assets.mjs";
import { startServer } from "../server/index.ts";
import { compareSemver, selectChangelogReleases, type ChangelogRelease } from "../server/changelog.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_RELEASES: ChangelogRelease[] = [
  { version: "0.1.90", date: "2026-12-09", items: [{ category: "feature", text: "桌面无密码首启" }] },
  { version: "0.1.89", date: "2026-12-09", items: [{ category: "feature", text: "桌面一键热更新" }] },
  { version: "0.1.88", date: "2026-12-09", items: [{ category: "improvement", text: "优化待办样式" }] },
  { version: "0.1.87", date: "2026-12-09", items: [{ category: "fix", text: "修复 GB18030 导入" }] },
  { version: "0.1.86", date: "2026-12-09", items: [{ category: "feature", text: "推出桌面端安装包" }] },
];

test("selectChangelogReleases filters (from, to] range and respects limit", () => {
  assert.ok(compareSemver("0.1.90", "0.1.89") > 0);
  assert.ok(compareSemver("0.1.10", "0.1.9") > 0);
  assert.equal(compareSemver("v0.1.90", "0.1.90"), 0);

  const range = selectChangelogReleases({
    releases: SAMPLE_RELEASES,
    currentVersion: "0.1.90",
    from: "0.1.87",
    to: "0.1.90",
  });
  assert.equal(range.totalReleases, 3);
  assert.equal(range.displayedReleases, 3);
  assert.equal(range.rangeStart, "0.1.88");
  assert.equal(range.rangeEnd, "0.1.90");
  assert.deepEqual(range.releases.map((r) => r.version), ["0.1.90", "0.1.89", "0.1.88"]);

  const capped = selectChangelogReleases({
    releases: SAMPLE_RELEASES,
    currentVersion: "0.1.90",
    from: "0.1.85",
    to: "0.1.90",
    limit: 2,
  });
  assert.equal(capped.totalReleases, 5);
  assert.equal(capped.displayedReleases, 2);
  assert.equal(capped.rangeStart, "0.1.89");
  assert.equal(capped.rangeEnd, "0.1.90");
});

test("GET /api/changelog serves embedded history and range slices without auth", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-changelog-"));
  const server = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    appVersion: "0.1.90",
  });
  t.after(async () => {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const fullRes = await fetch(`${server.url}/api/changelog`);
  assert.equal(fullRes.status, 200);
  const full = await fullRes.json() as {
    currentVersion: string;
    totalReleases: number;
    displayedReleases: number;
    releases: ChangelogRelease[];
  };
  assert.equal(full.currentVersion, "0.1.90");
  assert.ok(full.totalReleases >= 40);
  assert.equal(full.displayedReleases, 40);
  assert.equal(full.releases[0].version, "0.1.90");

  const deltaRes = await fetch(`${server.url}/api/changelog?from=0.1.86&to=0.1.90`);
  assert.equal(deltaRes.status, 200);
  const delta = await deltaRes.json() as {
    totalReleases: number;
    rangeStart: string;
    rangeEnd: string;
    releases: ChangelogRelease[];
  };
  assert.equal(delta.totalReleases, 4);
  assert.equal(delta.rangeStart, "0.1.87");
  assert.equal(delta.rangeEnd, "0.1.90");
  assert.deepEqual(delta.releases.map((r) => r.version), ["0.1.90", "0.1.89", "0.1.88", "0.1.87"]);
});

test("gen-changelog.mjs --release-notes prepends desktop download links and honors --repo", async () => {
  const { stdout: notes102 } = await execFileAsync(
    process.execPath,
    ["scripts/gen-changelog.mjs", "--release-notes", "v0.1.102"],
    { cwd: REPO_ROOT },
  );
  assert.ok(notes102.startsWith("### 桌面客户端下载\n"));
  assert.match(notes102, /https:\/\/github\.com\/pxxfrank\/heinote\/releases\/download\/v0\.1\.102\/HeiNote-Setup-v0\.1\.102-win-x64\.exe/);
  assert.match(notes102, /https:\/\/github\.com\/pxxfrank\/heinote\/releases\/download\/v0\.1\.102\/HeiNote-v0\.1\.102-win-x64\.zip/);
  assert.match(notes102, /https:\/\/github\.com\/pxxfrank\/heinote\/releases\/download\/v0\.1\.102\/HeiNote-v0\.1\.102-macos-arm64\.dmg/);
  assert.match(notes102, /https:\/\/github\.com\/pxxfrank\/heinote\/releases\/download\/v0\.1\.102\/HeiNote-v0\.1\.102-macos-x64\.dmg/);
  assert.match(notes102, /heinote-desktop-app-\*\.tar\.gz/);
  assert.match(notes102, /\/api\/v1\/cli\/install\.sh/);
  assert.match(notes102, /### 新功能/);
  assert.match(notes102, /### 修复/);

  const { stdout: forkNotes } = await execFileAsync(
    process.execPath,
    ["scripts/gen-changelog.mjs", "--release-notes", "v0.1.102", "--repo", "https://github.com/example/fork.git"],
    { cwd: REPO_ROOT },
  );
  assert.match(forkNotes, /https:\/\/github\.com\/example\/fork\/releases\/download\/v0\.1\.102\/HeiNote-Setup-v0\.1\.102-win-x64\.exe/);
  assert.doesNotMatch(forkNotes, /liu-zhengdong\/heinote/);

  const { stdout: futureNotes } = await execFileAsync(
    process.execPath,
    ["scripts/gen-changelog.mjs", "--release-notes", "v99.99.99"],
    { cwd: REPO_ROOT },
  );
  assert.ok(futureNotes.startsWith("### 桌面客户端下载\n"));
  assert.match(futureNotes, /HeiNote-Setup-v99\.99\.99-win-x64\.exe/);
  assert.doesNotMatch(futureNotes, /### 新功能/);

  const { stdout: invalidNotes } = await execFileAsync(
    process.execPath,
    ["scripts/gen-changelog.mjs", "--release-notes", "not-a-semver"],
    { cwd: REPO_ROOT },
  );
  assert.equal(invalidNotes, "");

  const { stdout: missingTagNotes } = await execFileAsync(
    process.execPath,
    ["scripts/gen-changelog.mjs", "--release-notes", "--repo", "https://github.com/example/fork"],
    { cwd: REPO_ROOT },
  );
  assert.equal(missingTagNotes, "");
});

test("selectPrunableCliAssets keeps newest semver tags plus keepTag and ignores non-CLI files", () => {
  const mkCliAssets = (tag, startId) => [
    { id: startId, name: `heinote-cli-${tag}-linux-amd64` },
    { id: startId + 1, name: `heinote-cli-${tag}-linux-amd64.sha256` },
    { id: startId + 2, name: `heinote-cli-${tag}-windows-amd64.exe` },
  ];
  const assets = [
    ...mkCliAssets("v0.1.9", 10),
    ...mkCliAssets("v0.1.99", 20),
    ...mkCliAssets("v0.1.100-rc.1", 30),
    ...mkCliAssets("v0.1.100", 40),
    { id: 90, name: "README.txt" },
    { id: 91, name: "HeiNote-Setup-v0.1.8-win-x64.exe" },
    { id: 92, name: "heinote-runtime-v0.1.8.tar.gz" },
  ];

  // Within keepVersions boundary: nothing is pruned
  assert.deepEqual(selectPrunableCliAssets(assets, { keepVersions: 4 }), []);
  assert.deepEqual(selectPrunableCliAssets(assets, { keepVersions: 10 }), []);

  // Keep newest 2 by semver: v0.1.100 > v0.1.100-rc.1 > v0.1.99 > v0.1.9
  const pruned2 = selectPrunableCliAssets(assets, { keepVersions: 2 });
  assert.deepEqual(
    pruned2.map((a) => a.name),
    [
      "heinote-cli-v0.1.99-linux-amd64",
      "heinote-cli-v0.1.99-linux-amd64.sha256",
      "heinote-cli-v0.1.99-windows-amd64.exe",
      "heinote-cli-v0.1.9-linux-amd64",
      "heinote-cli-v0.1.9-linux-amd64.sha256",
      "heinote-cli-v0.1.9-windows-amd64.exe",
    ],
  );

  // keepTag spares an older version while still pruning intermediate ones
  const prunedWithKeepTag = selectPrunableCliAssets(assets, { keepVersions: 2, keepTag: "0.1.9" });
  assert.deepEqual(
    prunedWithKeepTag.map((a) => a.name),
    [
      "heinote-cli-v0.1.99-linux-amd64",
      "heinote-cli-v0.1.99-linux-amd64.sha256",
      "heinote-cli-v0.1.99-windows-amd64.exe",
    ],
  );

  for (const invalid of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => selectPrunableCliAssets(assets, { keepVersions: invalid }), /positive integer/);
  }
});
