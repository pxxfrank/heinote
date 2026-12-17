#!/usr/bin/env node
/**
 * Generates server/changelog-content.ts from changelog.json (human-friendly
 * Chinese release notes), with an automatic git-log fallback for any release
 * version missing from changelog.json so users never see an empty update log.
 *
 * Modes:
 *   node scripts/gen-changelog.mjs                     Write server/changelog-content.ts
 *   node scripts/gen-changelog.mjs --check             Verify generated file is in sync
 *   node scripts/gen-changelog.mjs --release-notes TAG Print Markdown notes for TAG (empty if none)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_PATH = join(ROOT, "changelog.json");
const OUT_PATH = join(ROOT, "server", "changelog-content.ts");
const VALID_CATEGORIES = new Set(["feature", "improvement", "fix"]);

function normalizeVersion(raw) {
  return String(raw ?? "").trim().replace(/^v/i, "");
}

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(normalizeVersion(v));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || "" };
}

function compareVersionsDesc(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return b.localeCompare(a);
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return -1;
  if (!pb.pre) return 1;
  return pb.pre.localeCompare(pa.pre);
}

function classifyCommit(subject) {
  const trimmed = String(subject ?? "").trim();
  if (!trimmed) return null;
  if (/^(?:chore|docs|test|ci|build|release)(?:\([^)]*\))?[:!]/i.test(trimmed)) return null;
  if (/^Merge\s/i.test(trimmed)) return null;
  if (/^v?\d+\.\d+\.\d+$/i.test(trimmed)) return null;

  const conventional = /^([a-z]+)(?:\(([^)]*)\))?!?:\s*(.+)$/i.exec(trimmed);
  if (conventional) {
    const type = conventional[1].toLowerCase();
    const desc = conventional[3].trim();
    if (!desc) return null;
    if (type === "feat") return { category: "feature", text: desc };
    if (type === "fix") return { category: "fix", text: desc };
    if (type === "perf" || type === "style" || type === "refactor") {
      return { category: "improvement", text: desc };
    }
    return null;
  }
  if (/^fix\b/i.test(trimmed)) return { category: "fix", text: trimmed };
  return { category: "improvement", text: trimmed };
}

function runGit(args) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function fallbackReleaseFromGit(targetVersion, { allowHeadFallback = false } = {}) {
  const normTarget = normalizeVersion(targetVersion);
  if (!normTarget) return null;
  const tagsRaw = runGit(["tag", "--sort=-v:refname"]);
  const tags = tagsRaw ? tagsRaw.split("\n").map((t) => t.trim()).filter((t) => parseSemver(t)) : [];
  const exactTag = tags.find((t) => normalizeVersion(t) === normTarget);
  let range = "";
  let date = "";
  if (exactTag) {
    const idx = tags.indexOf(exactTag);
    const prevTag = tags[idx + 1];
    range = prevTag ? `${prevTag}..${exactTag}` : exactTag;
    date = runGit(["log", "-1", "--format=%cs", exactTag]);
  } else if (allowHeadFallback) {
    const latestTag = tags[0];
    range = latestTag ? `${latestTag}..HEAD` : "HEAD";
    date = runGit(["log", "-1", "--format=%cs", "HEAD"]);
  } else {
    return null;
  }
  const logRaw = runGit(["log", "--no-merges", "--format=%s", range]);
  if (!logRaw) return null;
  const items = [];
  const seen = new Set();
  for (const line of logRaw.split("\n")) {
    const entry = classifyCommit(line);
    if (!entry) continue;
    const key = `${entry.category}:${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(entry);
  }
  if (items.length === 0) return null;
  return { version: normTarget, date, items };
}

function loadReleases() {
  const raw = JSON.parse(readFileSync(SOURCE_PATH, "utf8"));
  if (!Array.isArray(raw)) {
    throw new Error("changelog.json must be a JSON array");
  }
  const byVersion = new Map();
  for (const entry of raw) {
    const version = normalizeVersion(entry?.version);
    if (!parseSemver(version)) {
      throw new Error(`Invalid version in changelog.json: ${JSON.stringify(entry?.version)}`);
    }
    const items = [];
    for (const item of Array.isArray(entry?.items) ? entry.items : []) {
      const category = String(item?.category ?? "").trim();
      const text = String(item?.text ?? "").trim();
      if (!VALID_CATEGORIES.has(category) || !text) {
        throw new Error(`Invalid changelog item in ${version}: ${JSON.stringify(item)}`);
      }
      items.push({ category, text });
    }
    if (items.length === 0) continue;
    byVersion.set(version, {
      version,
      date: typeof entry?.date === "string" ? entry.date.trim() : "",
      items,
    });
  }

  // Fallback: if current package.json version is missing from changelog.json,
  // derive entries from git log since the previous tag so releases never ship blank.
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const currentVersion = normalizeVersion(pkg.version);
  if (currentVersion && !byVersion.has(currentVersion)) {
    const derived = fallbackReleaseFromGit(currentVersion, { allowHeadFallback: true });
    if (derived) byVersion.set(derived.version, derived);
  }

  return Array.from(byVersion.values()).sort((a, b) => compareVersionsDesc(a.version, b.version));
}

function cleanRepoUrl(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^git\+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
}

function resolveRepoUrl(override) {
  const custom = cleanRepoUrl(override);
  if (custom) return custom;
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const rawRepo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    const fromPkg = cleanRepoUrl(rawRepo);
    if (fromPkg) return fromPkg;
  } catch {
    /* fallback below */
  }
  return "https://github.com/pxxfrank/heinote";
}

function formatDesktopDownloadSection(version, repoUrl) {
  const tag = `v${normalizeVersion(version)}`;
  const base = `${repoUrl}/releases/download/${tag}`;
  return [
    "### 桌面客户端下载",
    "",
    "| 平台 | 安装包 | 说明 |",
    "| --- | --- | --- |",
    `| **Windows**（推荐） | [HeiNote-Setup-${tag}-win-x64.exe](${base}/HeiNote-Setup-${tag}-win-x64.exe) | 安装器（自动配置内网防火墙放行） |`,
    `| **Windows 便携版** | [HeiNote-${tag}-win-x64.zip](${base}/HeiNote-${tag}-win-x64.zip) | 解压即用，无需管理员权限 |`,
    `| **macOS（Apple Silicon）** | [HeiNote-${tag}-macos-arm64.dmg](${base}/HeiNote-${tag}-macos-arm64.dmg) | M1 / M2 / M3 / M4 芯片 |`,
    `| **macOS（Intel）** | [HeiNote-${tag}-macos-x64.dmg](${base}/HeiNote-${tag}-macos-x64.dmg) | Intel 芯片 |`,
    "",
    "> 下方 Assets 中的 `heinote-desktop-app-*.tar.gz`、`heinote-runtime-*.tar.gz` 与 `.sha256` 为应用内自动更新与服务端部署使用，普通用户无需手动下载。命令行工具 `heinote` CLI 请通过已部署站点的一键脚本安装（`/api/v1/cli/install.sh` 或 `/api/v1/cli/install.ps1`）。",
  ].join("\n");
}

function formatReleaseMarkdown(release) {
  const labels = { feature: "新功能", improvement: "改进", fix: "修复" };
  const groups = { feature: [], improvement: [], fix: [] };
  for (const item of release.items) {
    groups[item.category]?.push(item.text);
  }
  const lines = [];
  for (const key of ["feature", "improvement", "fix"]) {
    if (groups[key].length === 0) continue;
    lines.push(`### ${labels[key]}`, "");
    for (const text of groups[key]) {
      lines.push(`- ${text}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim() + "\n";
}

function renderModule(releases) {
  return [
    "// Generated by scripts/gen-changelog.mjs from changelog.json. Do not edit by hand.",
    "",
    'export type ChangelogCategory = "feature" | "improvement" | "fix";',
    "",
    "export interface ChangelogItem {",
    "  category: ChangelogCategory;",
    "  text: string;",
    "}",
    "",
    "export interface ChangelogRelease {",
    "  version: string;",
    "  date: string;",
    "  items: ChangelogItem[];",
    "}",
    "",
    `export const CHANGELOG_RELEASES: readonly ChangelogRelease[] = ${JSON.stringify(releases, null, 2)};`,
    "",
  ].join("\n");
}

const args = process.argv.slice(2);
const releases = loadReleases();

const notesIdx = args.indexOf("--release-notes");
if (notesIdx !== -1) {
  const repoIdx = args.indexOf("--repo");
  const repoOverride = repoIdx !== -1 && args[repoIdx + 1] && !args[repoIdx + 1].startsWith("--")
    ? args[repoIdx + 1]
    : "";
  const rawTagArg = args[notesIdx + 1] && !args[notesIdx + 1].startsWith("--") ? args[notesIdx + 1] : "";
  const requested = normalizeVersion(rawTagArg);
  if (!parseSemver(requested)) {
    process.exit(0);
  }
  const repoUrl = resolveRepoUrl(repoOverride);
  const sections = [formatDesktopDownloadSection(requested, repoUrl)];
  const match = releases.find((r) => r.version === requested) ?? fallbackReleaseFromGit(requested);
  if (match && match.items.length > 0) {
    sections.push(formatReleaseMarkdown(match).trim());
  }
  process.stdout.write(`${sections.join("\n\n")}\n`);
  process.exit(0);
}

const rendered = renderModule(releases);
if (args.includes("--check")) {
  const current = existsSync(OUT_PATH) ? readFileSync(OUT_PATH, "utf8").replace(/\r\n/g, "\n") : "";
  if (current !== rendered) {
    console.error("server/changelog-content.ts is out of date; run `node scripts/gen-changelog.mjs`.");
    process.exit(1);
  }
  console.log("changelog-content.ts is in sync.");
} else {
  writeFileSync(OUT_PATH, rendered, "utf8");
  console.log(`wrote ${OUT_PATH} (${releases.length} releases)`);
}
