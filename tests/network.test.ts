import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetworkInterfaceInfo } from "node:os";
import { detectLanAddresses, isLoopbackHost, resolveShareOrigin } from "../server/network.ts";
import { prepareAvatarAsset } from "../server/avatars.ts";
import { applyUpdate } from "../server/update.ts";
import { startServer } from "../server/index.ts";

function fakeIpv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:11:22:33:44:55",
    internal,
    cidr: `${address}/24`,
  };
}

test("isLoopbackHost recognizes IPv4, IPv6, localhost and wildcard", () => {
  assert.equal(isLoopbackHost("127.0.0.1:3000"), true);
  assert.equal(isLoopbackHost("127.0.1.1"), true);
  assert.equal(isLoopbackHost("localhost:3000"), true);
  assert.equal(isLoopbackHost("sub.localhost:8080"), true);
  assert.equal(isLoopbackHost("[::1]:3000"), true);
  assert.equal(isLoopbackHost("0.0.0.0:3000"), true);
  assert.equal(isLoopbackHost("10.0.1.25:3000"), false);
  assert.equal(isLoopbackHost("notes.internal"), false);
});

test("detectLanAddresses prefers physical RFC1918 NIC over virtual/VPN NICs", () => {
  const detected = detectLanAddresses({
    lo0: [fakeIpv4("127.0.0.1", true)],
    docker0: [fakeIpv4("172.17.0.1")],
    utun4: [fakeIpv4("100.64.0.12")],
    en0: [fakeIpv4("10.18.22.9")],
    en5: [fakeIpv4("169.254.10.2")],
  });
  assert.equal(detected.length, 3);
  assert.equal(detected[0]?.address, "10.18.22.9");
  assert.equal(detected[0]?.preferred, true);
  assert.equal(detected[0]?.virtual, false);
  assert.equal(detected[1]?.virtual, true);
  assert.equal(detected[2]?.virtual, true);
});

test("resolveShareOrigin applies priority PUBLIC_URL > non-loopback Host > LAN > loopback_only", () => {
  const lan = detectLanAddresses({ en0: [fakeIpv4("10.20.30.40")] });

  // 1. Explicit PUBLIC_URL wins over everything
  const r1 = resolveShareOrigin({
    publicUrl: "https://notes.corp.local/",
    requestHost: "127.0.0.1:3000",
    listenPort: 3000,
    lanAddresses: lan,
  });
  assert.equal(r1.shareOrigin, "https://notes.corp.local");
  assert.equal(r1.shareOriginSource, "public_url");

  // 2. Non-loopback Host follows caller's intranet address
  const r2 = resolveShareOrigin({
    requestHost: "192.168.8.99:3000",
    requestProtocol: "http",
    listenPort: 3000,
    lanAddresses: lan,
  });
  assert.equal(r2.shareOrigin, "http://192.168.8.99:3000");
  assert.equal(r2.shareOriginSource, "request");

  // 3. Loopback request falls back to best detected LAN address
  const r3 = resolveShareOrigin({
    requestHost: "127.0.0.1:3456",
    requestProtocol: "http",
    listenPort: 3456,
    lanAddresses: lan,
  });
  assert.equal(r3.shareOrigin, "http://10.20.30.40:3456");
  assert.equal(r3.shareOriginSource, "lan");
  assert.deepEqual(r3.lanOrigins, ["http://10.20.30.40:3456"]);

  // 4. Offline loopback without any LAN candidate returns null instead of 127.0.0.1
  const r4 = resolveShareOrigin({
    requestHost: "127.0.0.1:3000",
    requestProtocol: "http",
    listenPort: 3000,
    lanAddresses: [],
  });
  assert.equal(r4.shareOrigin, null);
  assert.equal(r4.shareOriginSource, "loopback_only");
});

test("/api/session exposes LAN shareOrigin when opened via 127.0.0.1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heinote-net-"));
  const server = await startServer({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    serveStatic: false,
    publicUrl: null,
    lanAddresses: [{ address: "10.66.77.88", iface: "en0", virtual: false, preferred: true }],
  });
  try {
    const res = await fetch(`${server.url}/api/session`);
    assert.equal(res.status, 200);
    const body = await res.json() as { shareOrigin: string | null; shareOriginSource: string; lanOrigins: string[] };
    assert.equal(body.shareOrigin, `http://10.66.77.88:${server.port}`);
    assert.equal(body.shareOriginSource, "lan");
    assert.deepEqual(body.lanOrigins, [`http://10.66.77.88:${server.port}`]);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/api/session stays loopback_only when server binds strictly to 127.0.0.1 without lanAddresses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heinote-net-loopback-"));
  const server = await startServer({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    serveStatic: false,
    publicUrl: null,
  });
  try {
    const res = await fetch(`${server.url}/api/session`);
    assert.equal(res.status, 200);
    const body = await res.json() as { shareOrigin: string | null; shareOriginSource: string; lanOrigins: string[] };
    assert.equal(body.shareOrigin, null);
    assert.equal(body.shareOriginSource, "loopback_only");
    assert.deepEqual(body.lanOrigins, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAvatarAsset validates magic bytes and preserves format when sharp is disabled", async () => {
  const prev = process.env.HEINOTE_DISABLE_SHARP;
  process.env.HEINOTE_DISABLE_SHARP = "1";
  try {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const ok = await prepareAvatarAsset(pngHeader, "image/png");
    assert.equal(ok.ext, "png");
    assert.equal(ok.contentType, "image/png");
    assert.deepEqual(ok.bytes, pngHeader);

    // Mismatched content-type vs magic bytes must fail
    await assert.rejects(() => prepareAvatarAsset(pngHeader, "image/jpeg"), /照片格式不符/);

    // Animated WebP (VP8X animation flag) must fail
    const animWebp = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58,
      0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00,
    ]);
    await assert.rejects(() => prepareAvatarAsset(animWebp, "image/webp"), /照片格式不符或包含动画/);
  } finally {
    if (prev === undefined) delete process.env.HEINOTE_DISABLE_SHARP;
    else process.env.HEINOTE_DISABLE_SHARP = prev;
  }
});

test("applyUpdate directs desktop instances to tray hot-update instead of container runner", async () => {
  const prev = process.env.HEINOTE_DESKTOP_MODE;
  process.env.HEINOTE_DESKTOP_MODE = "1";
  try {
    await assert.rejects(
      () => applyUpdate({ repository: "https://github.com/pxxfrank/heinote", version: "0.1.86", dataDir: tmpdir() }, 3000),
      /系统托盘或菜单栏/,
    );
  } finally {
    if (prev === undefined) delete process.env.HEINOTE_DESKTOP_MODE;
    else process.env.HEINOTE_DESKTOP_MODE = prev;
  }
});
