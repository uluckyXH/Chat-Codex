import assert from "node:assert/strict";
import dns from "node:dns";
import test from "node:test";
import { WeixinApiClient } from "../../src/channels/weixin/weixin-api.js";
import { downloadWeixinCdnMedia } from "../../src/channels/weixin/weixin-media.js";

const media = "https://cdn.example/image.png";

test("Weixin uploads reuse exactly the given byte range and keep concurrent requests independent", async () => {
  const pool = Buffer.from([0, 11, 12, 13, 14, 15, 16, 17]);
  const payloads = [pool.subarray(1, 4), pool.subarray(4, 7), pool.subarray(7, 7)];
  const api = new WeixinApiClient({ fetch: async (url, init) => {
    const i = Number(new URL(url).pathname.slice(1));
    await new Promise(resolve => setImmediate(resolve));
    const bytes = init?.body;
    assert.ok(bytes instanceof Uint8Array);
    assert.equal(bytes.buffer, pool.buffer);
    assert.equal(bytes.byteOffset, payloads[i].byteOffset);
    assert.deepEqual(Buffer.from(bytes), payloads[i]);
    return new Response(null, { headers: { "x-encrypted-param": "ok" + i } });
  } });
  const results = await Promise.all(payloads.map((body, i) => api.uploadCdnBuffer({ url: "https://cdn.example/" + i, body })));
  assert.deepEqual(results.map(r => r.downloadParam), ["ok0", "ok1", "ok2"]);
});

test("Weixin rejects non-public URLs before downloading, including CDN full URLs and fallbacks", async () => {
  let calls = 0;
  const api = new WeixinApiClient({ fetch: async () => { calls++; return new Response("unexpected"); } });
  for (const url of [
    "not a URL", "file:///tmp/media", "https://person:secret@cdn.example/test", "http://localhost./",
    "http://127.1/", "http://10.2.3.4/", "https://169.254.169.254/", "http://192.168.1.2/",
    "http://172.16.0.1/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "http://[fc00::1]/",
    "http://[fe80::1]/", "http://[2001:db8::1]/", "http://[2002:7f00:1::]/",
  ]) {
    await assert.rejects(api.fetchBinary({ url }), (error: Error) => {
      assert.match(error.message, /公网/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }
  const cdnBaseUrl = "https://cdn.example";
  await assert.rejects(downloadWeixinCdnMedia({ api, cdnBaseUrl, media: { full_url: "http://localhost/file" } }), /公网/);
  await assert.rejects(downloadWeixinCdnMedia({ api, cdnBaseUrl, fallbackUrl: "http://localhost/file" }), /公网/);
  assert.equal(calls, 0);
});

test("Weixin checks DNS at the socket for both HTTP and HTTPS, rejecting mixed address sets", async (t) => {
  const lookup = t.mock.method(dns, "lookup", (host: string, options: dns.LookupOptions, done: (error: null, addresses: dns.LookupAddress[]) => void) => {
    assert.equal(host, "cdn.invalid");
    assert.equal(options.all, true);
    queueMicrotask(() => done(null, [{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }]));
  });
  for (const protocol of ["http", "https"]) {
    const api = new WeixinApiClient(protocol === "http" ? {} : { fetch });
    await assert.rejects(api.fetchBinary({ url: protocol + "://cdn.invalid/image", timeoutMs: 1000 }), /公网/);
  }
  assert.equal(lookup.mock.callCount(), 2);
});

test("Weixin follows public relative redirects manually and never sends chat credentials with media GETs", async () => {
  const urls: string[] = [];
  const api = new WeixinApiClient({ fetch: async (input, init) => {
    urls.push(String(input));
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.method, "GET");
    assert.equal(init?.headers, undefined);
    if (urls.length === 1) return new Response(null, { status: 307, headers: { location: "./next" } });
    if (urls.length === 2) return Response.redirect("https://[2606:4700:4700::1111]/file", 302);
    return new Response("ok", { headers: { "content-type": "image/png" } });
  } });
  const result = await api.fetchBinary({ url: media });
  assert.equal(result.body.toString(), "ok");
  assert.equal(result.contentType, "image/png");
  assert.deepEqual(urls, [media, "https://cdn.example/next", "https://[2606:4700:4700::1111]/file"]);
});

test("Weixin rejects unsafe redirect targets and stops loops, releasing each response", async () => {
  for (const [location, expected, attempts] of [
    ["//127.0.0.1/file", /公网/, 1], ["file:///private/test", /公网/, 1], ["/again", /重定向/, 6],
  ] as const) {
    let cancelled = 0;
    const api = new WeixinApiClient({ fetch: async () => new Response(
      new ReadableStream({ cancel() { cancelled++; } }), { status: 302, headers: { location } },
    ) });
    await assert.rejects(api.fetchBinary({ url: media }), expected);
    assert.equal(cancelled, attempts);
  }
});

test("Weixin caps both declared and streamed sizes even with no idle timeout, allowing the exact limit", async () => {
  for (const declared of [5, 2, undefined]) {
    let cancelled = false;
    const api = new WeixinApiClient({
      mediaMaxBytes: 4, mediaIdleTimeoutMs: 0,
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          if (declared !== 5) {
            controller.enqueue(new Uint8Array(4));
            controller.enqueue(new Uint8Array(1));
          }
        },
        cancel() { cancelled = true; },
      }), { headers: declared ? { "content-length": String(declared) } : {} }),
    });
    await assert.rejects(api.fetchBinary({ url: media, timeoutMs: 500 }), /4 字节/);
    assert.ok(cancelled);
  }
  const api = new WeixinApiClient({ mediaMaxBytes: 4, fetch: async () => new Response("1234", { headers: { "content-length": "4" } }) });
  assert.equal((await api.fetchBinary({ url: media })).body.toString(), "1234");
  assert.throws(() => new WeixinApiClient({ mediaMaxBytes: NaN }), /mediaMaxBytes/);
});

test("Weixin rejects a bad status without reading or echoing a remote error body", async () => {
  let cancelled = false;
  const api = new WeixinApiClient({ fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from("sensitive")); }, cancel() { cancelled = true; },
  }), { status: 403 }) });
  await assert.rejects(api.fetchBinary({ url: media + "?secret" }), { message: "fetch binary 403" });
  assert.ok(cancelled);
  cancelled = false;
  await assert.rejects(api.uploadCdnBuffer({ url: media, body: Buffer.from("test") }), { message: "cdn upload 403" });
  assert.ok(cancelled);
});

test("Weixin's remote download limit is configurable and never disabled by an invalid setting", async (t) => {
  const previous = process.env.CHAT_CODEX_WEIXIN_MEDIA_MAX_MIB;
  t.after(() => {
    if (previous === undefined) delete process.env.CHAT_CODEX_WEIXIN_MEDIA_MAX_MIB;
    else process.env.CHAT_CODEX_WEIXIN_MEDIA_MAX_MIB = previous;
  });
  for (const [setting, limit] of [["2", 2], ["0", 100], ["oops", 100]] as const) {
    process.env.CHAT_CODEX_WEIXIN_MEDIA_MAX_MIB = setting;
    const api = new WeixinApiClient({ fetch: async () =>
      new Response(null, { headers: { "content-length": String(limit * 1024 * 1024 + 1) } }) });
    await assert.rejects(api.fetchBinary({ url: media }), new RegExp(String(limit * 1024 * 1024)));
  }
});

test("Weixin limits header stalls and cancels late responses even when a transport ignores abort", async () => {
  let finish!: (response: Response) => void;
  let cancelled = false;
  const api = new WeixinApiClient({ mediaIdleTimeoutMs: 20, fetch: async () => new Promise(resolve => { finish = resolve; }) });
  await assert.rejects(api.fetchBinary({ url: media }), /长时间没有收到数据/);
  finish(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(cancelled);
});

test("Weixin stops a pending media reader on deadline and on channel shutdown", async () => {
  for (const stop of [true, false]) {
    let cancelled = false;
    const controller = new AbortController();
    const api = new WeixinApiClient({ mediaIdleTimeoutMs: 0, fetch: async () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new Uint8Array([1])); }, cancel() { cancelled = true; },
    })) });
    const pending = api.fetchBinary({ url: media, signal: controller.signal, timeoutMs: stop ? 1000 : 15 });
    if (stop) setImmediate(() => controller.abort());
    await assert.rejects(pending, { name: "AbortError" });
    assert.ok(cancelled);
  }
});
