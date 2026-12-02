// "Play on PC" starts a program without a shell, and only pages of this server may ask for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startSeconds, startArgs, openWith, openWithDefault } from "../../app/(main)/api/play-local/launch";
import { originAccess } from "../../proxy";

test("a start time is a number or nothing", () => {
  assert.equal(startSeconds(12.5), 12.5);
  assert.equal(startSeconds("30"), 30);
  for (const bad of ["1 & calc", "1; rm -rf ~", "$(id)", "`id`", -5, NaN, Infinity, null, undefined, {}, [], ""]) {
    assert.equal(startSeconds(bad), 0, String(bad));
  }
});

test("players get the file and the start as separate arguments, never a command line", () => {
  const evil = '/media/a"; calc; ".mkv';
  assert.deepEqual(openWith("vlc", evil, 30), { file: "vlc", args: [evil, "--start-time=30"] });
  assert.deepEqual(openWith("/usr/bin/mpv", evil, 30).args, [evil, "--start=30"]);
  assert.deepEqual(startArgs("C:\\mpc-hc64.exe", 1.5), ["/start", "1500"]);
  assert.deepEqual(startArgs("other", 30), []);
  assert.deepEqual(openWith("vlc", evil, 0).args, [evil]);
  assert.deepEqual(openWithDefault("win32", evil), { file: "explorer.exe", args: [evil] });
  assert.deepEqual(openWithDefault("darwin", evil), { file: "open", args: [evil] });
  assert.deepEqual(openWithDefault("linux", evil), { file: "xdg-open", args: [evil] });
});

test("origins: this server's pages, the TV app from disk, or another website", () => {
  assert.equal(originAccess(null, "192.168.1.5:2886"), "same");
  assert.equal(originAccess("http://192.168.1.5:2886", "192.168.1.5:2886"), "same");
  assert.equal(originAccess("http://localhost:2886", "localhost:2886"), "same");
  assert.equal(originAccess("null", "192.168.1.5:2886"), "tv");
  assert.equal(originAccess("file://", "192.168.1.5:2886"), "tv");
  assert.equal(originAccess("https://evil.example", "192.168.1.5:2886"), "foreign");
  assert.equal(originAccess("http://192.168.1.5:9999", "192.168.1.5:2886"), "foreign");
  assert.equal(originAccess("http://192.168.1.5:2886", null), "foreign");
  assert.equal(originAccess("not a url", "x"), "foreign");
});

test("HLS route parameters: numbers and the segmenter's own files only", async () => {
  const { isStreamRequest } = await import("../../app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/params");
  assert.equal(isStreamRequest("12", "0", "0", "playlist.m3u8"), true);
  assert.equal(isStreamRequest("12", "1", "1520.5", "seg_007.ts"), true);
  assert.equal(isStreamRequest("12", "0", "123.456789123456", "playlist.m3u8"), true); // the TV sends currentTime as it is
  for (const [m, a, s, f] of [
    ["1", "0", "0", "../../../../etc/passwd"], ["1", "0", "0", "..\\\\..\\\\win.ini"], ["1", "0", "0", "/etc/passwd"],
    ["1/../../victim", "0", "0", "playlist.m3u8"], ["1", "0x1", "0", "playlist.m3u8"], ["1", "0", "-5", "playlist.m3u8"],
    ["1", "0", "0", "seg_007.ts/../../x"], ["1", "0", "0", ""], ["1", "0", "1e9", "playlist.m3u8"], ["1", "0", "12.5.1", "playlist.m3u8"], ["", "0", "0", "seg_000.ts"],
  ]) assert.equal(isStreamRequest(m, a, s, f), false, `${m} ${a} ${s} ${f}`);
});

test("the TV origin is refused on routes only this server's pages may use", async () => {
  const { proxy } = await import("../../proxy");
  const { NextRequest } = await import("next/server");
  const call = (method: string, path: string, origin: string | null) => {
    const headers: Record<string, string> = { host: "192.168.1.5:2886" };
    if (origin) headers.origin = origin;
    return proxy(new NextRequest(`http://192.168.1.5:2886${path}`, { method, headers }));
  };
  for (const path of ["/api/turn-config", "/api/play-local", "/api/admin", "/api/clear-db"]) {
    assert.equal(call("GET", path, "null").status, 403, `GET ${path}`);
    assert.equal(call("POST", path, "null").status, 403, `POST ${path}`);
  }
  assert.notEqual(call("GET", "/api/config", "null").status, 403);
  assert.equal(call("POST", "/api/config", "https://evil.example").status, 403);
  assert.equal(call("GET", "/api/config", "https://evil.example").headers.get("access-control-allow-origin"), null);
});
