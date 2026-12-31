// npm run build, then node scripts/experiments/benchmark-memory.mjs [--baseline <other built checkout>]
// Every sample has its own process, synthetic messages and empty home. No credentials or network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const script = fileURLToPath(import.meta.url);
const mib = 1024 * 1024;
const cases = ["headless", "home", "upload", "save", "log-burst", "log-paused"];
const { values } = parseArgs({ options: {
  baseline: { type: "string" }, rounds: { type: "string", default: "5" },
  cases: { type: "string", default: cases.join(",") }, worker: { type: "string" }, root: { type: "string" },
} });

if (values.worker) {
  const root = values.root;
  const fromRoot = createRequire(path.join(root, "package.json"));
  const load = name => import(pathToFileURL(path.join(root, "dist/src", name + ".js")).href);
  const memory = () => process.memoryUsage();
  const result = {};
  const scenario = values.worker;
  if (scenario === "headless" || scenario === "home") {
    await load("cli-main");
    if (scenario === "home") await load("cli/tui/run-tui");
    await wait(300);
    result.feishuLoaded = Number(!!fromRoot.cache[fromRoot.resolve("@larksuiteoapi/node-sdk")]);
  } else if (scenario === "upload") {
    const { WeixinApiClient } = await load("channels/weixin/weixin-api");
    const { uploadLocalMediaToWeixin } = await load("channels/weixin/weixin-media");
    const api = new WeixinApiClient({ fetch: async (url, init) => {
      if (String(url).endsWith("/getuploadurl")) return Response.json({ upload_full_url: "https://cdn.invalid/upload" });
      assert.equal(url, "https://cdn.invalid/upload");
      assert.equal(init.body.byteLength, 16 * mib + 16);
      result.buffersMiB = (memory().arrayBuffers - before) / mib;
      return new Response(null, { headers: { "x-encrypted-param": "fixture" } });
    } });
    const before = memory().arrayBuffers;
    await uploadLocalMediaToWeixin({ api, token: "fixture", filePath: "fixture.bin", toUserId: "user",
      cdnBaseUrl: "https://cdn.invalid", mediaType: "FILE" });
  } else if (scenario === "save") {
    const { saveInboundMedia } = await load("bridge/inbound-media-store");
    const data = Buffer.alloc(16 * mib, 42);
    const before = memory().arrayBuffers;
    const saving = saveInboundMedia({ data, owned: true, message: { id: "m", routeKey: "wx:bot:direct:user",
      channelId: "wx", accountId: "bot" }, attachment: { type: "file", id: "a" }, rootDir: process.cwd() });
    result.buffersMiB = (memory().arrayBuffers - before) / mib;
    const saved = await saving;
    assert.equal(fs.statSync(saved.localPath).size, data.byteLength);
    fs.unlinkSync(saved.localPath);
  } else {
    const { RuntimeLogStore } = await load("cli/tui/runtime-log");
    const { RuntimeLogView } = await load("cli/tui/runtime-view");
    const { render } = await import(pathToFileURL(fromRoot.resolve("ink-testing-library")).href);
    const react = fromRoot("react");
    const store = new RuntimeLogStore();
    const view = render(react.createElement(react.Fragment));
    Object.defineProperties(view.stdout, { columns: { value: 100 }, rows: { value: 24 } });
    view.stdout.emit("resize");
    view.rerender(react.createElement(RuntimeLogView, { store,
      summary: { title: "Fixture", channels: ["wx"], cwd: "/demo", policy: { permissionMode: "approval" }, routePolicy: "test" } }));
    await wait(100);
    if (scenario === "log-paused") {
      view.stdin.write(" ");
      await wait(80);
    }
    view.frames.length = 0;
    const start = performance.now();
    const peak = process.resourceUsage().maxRSS;
    for (let i = 0; i < 300; i++) store.add("progress", "demo", "log-" + i + "测".repeat(1024));
    const marker = scenario === "log-paused" ? "+300 条新日志" : "300 条日志";
    while (!view.lastFrame()?.includes(marker) && performance.now() - start < 10000) await wait(10);
    assert.ok(view.lastFrame()?.includes(marker));
    result.renderMs = performance.now() - start;
    result.peakGrowthMiB = (process.resourceUsage().maxRSS - peak) / 1024;
    assert.equal(store.snapshot().length, 300);
    view.unmount();
  }
  result.rssMiB = memory().rss / mib;
  result.maxRssMiB = process.resourceUsage().maxRSS / 1024;
  console.log(JSON.stringify(result));
} else {
  const rounds = Number(values.rounds);
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
  const selected = values.cases.split(",");
  assert.ok(selected.every(name => cases.includes(name)), "Unknown scenario");
  const builds = [["current", path.resolve(path.dirname(script), "../..")]];
  if (values.baseline) builds.unshift(["baseline", path.resolve(values.baseline)]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-benchmark-"));
  try {
    fs.writeFileSync(path.join(tmp, "fixture.bin"), Buffer.alloc(16 * mib, 42));
    for (const scenario of selected) {
      const samples = new Map();
      for (let round = 0; round < rounds; round++) {
        for (const [label, root] of round % 2 ? [...builds].reverse() : builds) {
          const line = execFileSync(process.execPath, [script, "--worker", scenario, "--root", root], {
            cwd: tmp, encoding: "utf8", timeout: 30000,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: tmp, USERPROFILE: tmp,
              CODEX_HOME: tmp, CHAT_CODEX_STATE_DIR: path.join(tmp, "state"), CHAT_CODEX_LOG_DIR: path.join(tmp, "logs") },
          });
          for (const [key, value] of Object.entries(JSON.parse(line))) {
            const name = label + "." + key;
            if (!samples.has(name)) samples.set(name, []);
            samples.get(name).push(value);
          }
        }
      }
      for (const [metric, sample] of samples) {
        sample.sort((a, b) => a - b);
        const median = (sample[Math.floor((rounds - 1) / 2)] + sample[Math.floor(rounds / 2)]) / 2;
        console.log(scenario, metric, median.toFixed(2), "[" + sample[0].toFixed(2) + ", " + sample.at(-1).toFixed(2) + "]");
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
