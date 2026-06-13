import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

import { Hono } from "hono";
import { serve } from "@hono/node-server";
import WebSocket, { WebSocketServer } from "ws";

const __dirname = dirname(fileURLToPath(import.meta.url));
const noVncRoot = normalize(join(__dirname, "../node_modules/@novnc/novnc"));

export type ControllerConfig = {
  port: number;
  sandboxApiUrl?: string;
  sandboxVncUrl?: string;
  previewToken?: string;
  sandboxId?: string;
  proxyLabel?: string;
  saveProfile?: () => Promise<void>;
};

function envConfig(): ControllerConfig {
  return {
    port: Number(process.env.PORT || process.env.GTM_CONTROLLER_PORT || 5177),
    sandboxApiUrl: process.env.SANDBOX_API_URL,
    sandboxVncUrl: process.env.SANDBOX_VNC_URL,
    previewToken: process.env.SANDBOX_PREVIEW_TOKEN,
    sandboxId: process.env.SANDBOX_ID,
    proxyLabel: process.env.GTM_DEMO_PROXY_LABEL,
  };
}

function joinUrl(base: string, path: string, search = "") {
  const b = base.replace(/\/+$/, "");
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${b}${p}${search}`;
}

async function proxyFetch(baseUrl: string, token: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("X-OC-Preview-Token", token);
  return fetch(joinUrl(baseUrl, path), { ...init, headers });
}

export function startController(config: ControllerConfig) {
  const app = new Hono();

  app.get("/", (c) => c.html(renderHtml(config)));

  app.get("/novnc/*", (c) => {
    const reqPath = c.req.path.replace(/^\/novnc\/?/, "") || "core/rfb.js";
    const fullPath = normalize(join(noVncRoot, reqPath));
    if (!fullPath.startsWith(noVncRoot)) return c.text("bad path", 400);
    try {
      const data = readFileSync(fullPath);
      const type =
        fullPath.endsWith(".js") ? "text/javascript; charset=utf-8" :
        fullPath.endsWith(".css") ? "text/css; charset=utf-8" :
        fullPath.endsWith(".html") ? "text/html; charset=utf-8" :
        "application/octet-stream";
      return c.body(new Uint8Array(data), 200, { "content-type": type });
    } catch {
      return c.text("not found", 404);
    }
  });

  app.get("/vnc-client", (c) => c.html(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    html, body, #screen { width: 100%; height: 100%; margin: 0; overflow: hidden; background: #050609; }
    #status { position: fixed; left: 12px; top: 12px; z-index: 10; color: #dfe7f3; background: rgba(0,0,0,.72); border: 1px solid rgba(255,255,255,.2); border-radius: 6px; padding: 6px 8px; font: 12px system-ui, sans-serif; }
  </style>
</head>
<body>
  <div id="status">connecting to sandbox display...</div>
  <div id="screen"></div>
  <script type="module">
    const status = document.getElementById("status");
    window.addEventListener("error", (event) => { status.textContent = "client error: " + event.message; });
    window.addEventListener("unhandledrejection", (event) => { status.textContent = "client rejection: " + (event.reason?.message || event.reason); });
    try {
      status.textContent = "loading noVNC module...";
      const mod = await import("/novnc/core/rfb.js");
      const RFB = mod.default || mod.RFB;
      if (!RFB) throw new Error("RFB export not found");
      const screen = document.getElementById("screen");
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const url = proto + "//" + location.host + "/sandbox/vnc/websockify";
      status.textContent = "opening websocket...";
      const rfb = new RFB(screen, url, { credentials: {} });
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.showDotCursor = true;
      rfb.addEventListener("connect", () => { status.textContent = "connected"; setTimeout(() => status.style.display = "none", 1200); });
      rfb.addEventListener("disconnect", (event) => { status.style.display = "block"; status.textContent = event.detail.clean ? "disconnected" : "display disconnected unexpectedly"; });
      rfb.addEventListener("credentialsrequired", () => { status.textContent = "credentials required"; });
      rfb.addEventListener("securityfailure", (event) => { status.textContent = "security failure: " + (event.detail.reason || "unknown"); });
    } catch (err) {
      status.textContent = "VNC client failed: " + (err?.message || err);
    }
  </script>
</body>
</html>`));

  app.get("/vnc-ws-test", (c) => c.html(`<!doctype html>
<html><body style="font:14px system-ui;background:#111;color:#eee">
<div id="s">starting websocket test...</div>
<script>
const s = document.getElementById("s");
const ws = new WebSocket("ws://" + location.host + "/sandbox/vnc/websockify");
ws.onopen = () => { s.textContent = "websocket open"; ws.close(); };
ws.onerror = () => { s.textContent = "websocket error"; };
ws.onclose = (e) => { s.textContent += " closed code=" + e.code + " clean=" + e.wasClean; };
</script></body></html>`));

  app.get("/api/config", (c) => c.json({
    sandboxId: config.sandboxId || null,
    connected: Boolean(config.sandboxApiUrl && config.previewToken),
    profilePersistence: Boolean(config.saveProfile),
    proxy: process.env.GTM_DEMO_PROXY_URL
      ? { configured: true, label: config.proxyLabel || "configured" }
      : { configured: false },
  }));

  app.post("/api/profile/save", async (c) => {
    if (!config.saveProfile) return c.json({ error: "profile persistence is not configured" }, 400);
    try {
      await config.saveProfile();
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/api/cli/run", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/cli/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: String(body.token || ""),
        command: String(body.command || ""),
      }),
    });
    return c.json(await resp.json(), resp.status as 200);
  });

  app.get("/api/sandbox/status", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/status");
    return c.json(await resp.json(), resp.status as 200);
  });

  app.post("/api/browser/start", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/browser/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return c.json(await resp.json(), resp.status as 200);
  });

  app.post("/api/browser/task", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/browser/task", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return c.json(await resp.json(), resp.status as 200);
  });

  app.post("/api/browser/paste", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/browser/paste", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: String(body.text || "") }),
    });
    return c.json(await resp.json(), resp.status as 200);
  });

  app.get("/api/browser/observe", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/browser/observe");
    return c.json(await resp.json(), resp.status as 200);
  });

  app.get("/api/browser/task/:id", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, `/api/browser/task/${c.req.param("id")}`);
    return c.json(await resp.json(), resp.status as 200);
  });

  app.post("/api/browser/stop", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/browser/stop", { method: "POST" });
    return c.json(await resp.json(), resp.status as 200);
  });

  app.post("/api/browser/reset", async (c) => {
    if (!config.sandboxApiUrl || !config.previewToken) return c.json({ error: "sandbox not configured" }, 400);
    const resp = await proxyFetch(config.sandboxApiUrl, config.previewToken, "/api/browser/reset", { method: "POST" });
    return c.json(await resp.json(), resp.status as 200);
  });

  app.all("/sandbox/vnc/*", async (c) => {
    if (!config.sandboxVncUrl || !config.previewToken) return c.text("sandbox VNC not configured", 400);
    const url = new URL(c.req.url);
    const path = url.pathname.replace(/^\/sandbox\/vnc/, "") || "/";
    const target = joinUrl(config.sandboxVncUrl, path, url.search);
    const headers = new Headers(c.req.raw.headers);
    headers.set("Authorization", `Bearer ${config.previewToken}`);
    headers.set("X-OC-Preview-Token", config.previewToken);
    headers.delete("host");
    const resp = await fetch(target, {
      method: c.req.method,
      headers,
      body: c.req.method === "GET" || c.req.method === "HEAD" ? undefined : c.req.raw.body,
      redirect: "manual",
    });
    return new Response(resp.body, {
      status: resp.status,
      headers: resp.headers,
    });
  });

  const server = serve({ fetch: app.fetch, port: config.port, hostname: "127.0.0.1" }, (info) => {
    console.log(`controller: http://${info.address}:${info.port}`);
  });

  attachVncWebSocketProxy(server as ReturnType<typeof createServer>, config);
  return server;
}

function attachVncWebSocketProxy(server: ReturnType<typeof createServer>, config: ControllerConfig) {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    if (!pathname.startsWith("/sandbox/vnc/")) {
      socket.destroy();
      return;
    }
    if (!config.sandboxVncUrl || !config.previewToken) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      console.log(`vnc websocket client connected: ${req.url}`);
      const vnc = new URL(config.sandboxVncUrl || "");
      vnc.protocol = vnc.protocol === "https:" ? "wss:" : "ws:";
      vnc.pathname = "/websockify";
      vnc.search = "";

      const upstream = new WebSocket(vnc, {
        headers: {
          Authorization: `Bearer ${config.previewToken}`,
          "X-OC-Preview-Token": config.previewToken,
        },
      });

      const closeBoth = () => {
        try { client.close(); } catch {}
        try { upstream.close(); } catch {}
      };

      upstream.on("open", () => {
        console.log(`vnc websocket upstream open: ${vnc.toString()}`);
        client.on("message", (data, isBinary) => upstream.readyState === WebSocket.OPEN && upstream.send(data, { binary: isBinary }));
        upstream.on("message", (data, isBinary) => client.readyState === WebSocket.OPEN && client.send(data, { binary: isBinary }));
      });
      upstream.on("unexpected-response", (_req, res) => {
        console.error(`vnc websocket rejected: ${res.statusCode} ${res.statusMessage}`);
        closeBoth();
      });
      upstream.on("error", (err) => {
        console.error(`vnc websocket error: ${err.message}`);
        closeBoth();
      });
      client.on("error", closeBoth);
      upstream.on("close", closeBoth);
      client.on("close", closeBoth);
    });
  });
}

function renderHtml(config: ControllerConfig) {
  const hasSandbox = Boolean(config.sandboxApiUrl && config.previewToken && config.sandboxVncUrl);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>GTM Browser Demo</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; background: #f6f7f9; color: #181a1f; }
    header { height: 52px; display: flex; align-items: center; justify-content: space-between; padding: 0 18px; border-bottom: 1px solid #dfe3ea; background: #fff; }
    main { display: grid; grid-template-columns: 360px minmax(0, 1fr); gap: 14px; padding: 14px; height: calc(100vh - 81px); box-sizing: border-box; }
    h1 { font-size: 15px; margin: 0; font-weight: 650; }
    h2 { font-size: 13px; margin: 0 0 10px; }
    .status { font-size: 12px; color: #5f6876; display: flex; gap: 10px; align-items: center; }
    .dot { width: 8px; height: 8px; border-radius: 99px; background: #c23b3b; display: inline-block; }
    .dot.ok { background: #168a4a; }
    .panel { background: #fff; border: 1px solid #dfe3ea; border-radius: 8px; padding: 12px; margin-bottom: 12px; }
    .stack { display: grid; gap: 9px; }
    label { display: grid; gap: 5px; font-size: 12px; color: #49515d; }
    input, select, textarea { font: inherit; font-size: 13px; border: 1px solid #cdd3dd; border-radius: 6px; padding: 8px; background: #fff; color: #181a1f; box-sizing: border-box; width: 100%; }
    textarea { min-height: 92px; resize: vertical; }
    button { border: 1px solid #17191f; background: #17191f; color: #fff; border-radius: 6px; font: inherit; font-size: 13px; padding: 8px 10px; cursor: pointer; }
    button.secondary { background: #fff; color: #17191f; }
    button.danger { background: #8f1d1d; border-color: #8f1d1d; }
    button:disabled { opacity: .45; cursor: not-allowed; }
    .row { display: flex; gap: 8px; }
    .tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
    .tab { background: #f2f4f7; color: #303743; border-color: #d6dce6; }
    .tab.active { background: #17191f; color: #fff; border-color: #17191f; }
    .browser { border: 1px solid #1d222b; background: #07080a; border-radius: 8px; overflow: hidden; height: 100%; min-height: 520px; }
    iframe { width: 100%; height: 100%; border: 0; background: #07080a; }
    .logs { list-style: none; padding: 0; margin: 0; max-height: 240px; overflow: auto; font-size: 12px; line-height: 1.45; }
    .logs li { border-bottom: 1px solid #edf0f4; padding: 6px 0; display: flex; gap: 8px; }
    .codebox { background: #0d1117; color: #d8dee9; border-radius: 6px; padding: 10px; font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; min-height: 120px; white-space: pre-wrap; overflow: auto; }
    .time { min-width: 58px; color: #8992a0; font-variant-numeric: tabular-nums; }
    .okText { color: #157347; }
    .failText { color: #a32020; }
    .muted { color: #6c7582; font-size: 12px; line-height: 1.4; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <h1>GTM Browser Demo</h1>
    <div class="status"><span class="dot ${hasSandbox ? "ok" : ""}"></span><span>${hasSandbox ? `sandbox ${config.sandboxId || "connected"}` : "no sandbox configured"}</span><span id="proxy"></span></div>
  </header>
  <main>
    <section>
      <div class="panel">
        <h2>Execution Method</h2>
        <div class="tabs">
          <button class="tab" data-mode="oauth">OAuth</button>
          <button class="tab" data-mode="cli">CLI / Token</button>
          <button class="tab active" data-mode="browser">Browser</button>
        </div>
        <p class="muted" id="mode-copy">Browser mode streams Chromium from a sandbox and lets the agent click visibly.</p>
      </div>

      <div class="panel stack browser-panel">
        <h2>Target</h2>
        <label>Site
          <select id="target">
            <option value="https://www.linkedin.com/login">LinkedIn</option>
            <option value="https://x.com/i/flow/login">X / Twitter</option>
            <option value="custom">Custom URL</option>
          </select>
        </label>
        <label id="custom-wrap" class="hidden">Custom URL
          <input id="custom-url" placeholder="https://example.com">
        </label>
        <div class="row">
          <button id="open">Open Browser</button>
          <button id="reset" class="secondary">Reset</button>
        </div>
      </div>

      <div class="panel stack browser-panel">
        <h2>Task</h2>
        <textarea id="task">Search for OpenComputer and stop on the results page.</textarea>
        <div class="row">
          <button id="run">Run Task</button>
          <button id="stop" class="danger">Stop</button>
        </div>
      </div>

      <div class="panel stack cli-panel hidden">
        <h2>CLI / Token</h2>
        <label>Token
          <input id="cli-token" type="password" autocomplete="off" placeholder="Optional; injected as X_TOKEN">
        </label>
        <label>Command
          <textarea id="cli-command">xctl auth login --token demo-token</textarea>
        </label>
        <button id="cli-run">Run CLI Command</button>
        <pre class="codebox" id="cli-output">waiting for command...</pre>
      </div>

      <div class="panel stack browser-panel">
        <h2>Paste Bridge</h2>
        <input id="paste-text" type="password" autocomplete="off" spellcheck="false" placeholder="Paste secret here, focus a field in the streamed browser, then send.">
        <button id="paste-send" class="secondary">Paste Into Focused Browser Field</button>
        <p class="muted">Text is forwarded once to the sandbox browser and is not stored by the controller.</p>
      </div>

      <div class="panel stack browser-panel">
        <h2>Auth Profile</h2>
        <button id="save-profile" class="secondary">Save Auth Profile</button>
        <p class="muted">Stops the streamed browser, saves an encrypted local Chromium profile, and restores it on the next launch.</p>
      </div>

      <div class="panel">
        <h2>Progress</h2>
        <ul class="logs" id="logs"><li><span class="time">--</span><span>Idle</span></li></ul>
      </div>
    </section>
    <section class="browser">
      <iframe id="vnc" src="/vnc-client" allow="clipboard-read; clipboard-write"></iframe>
    </section>
  </main>
<script>
const target = document.getElementById("target");
const customWrap = document.getElementById("custom-wrap");
const customUrl = document.getElementById("custom-url");
const openBtn = document.getElementById("open");
const resetBtn = document.getElementById("reset");
const runBtn = document.getElementById("run");
const stopBtn = document.getElementById("stop");
const taskEl = document.getElementById("task");
const cliToken = document.getElementById("cli-token");
const cliCommand = document.getElementById("cli-command");
const cliRun = document.getElementById("cli-run");
const cliOutput = document.getElementById("cli-output");
const pasteText = document.getElementById("paste-text");
const pasteSend = document.getElementById("paste-send");
const saveProfile = document.getElementById("save-profile");
const logs = document.getElementById("logs");
const vnc = document.getElementById("vnc");
const proxy = document.getElementById("proxy");
let poller = null;

document.querySelectorAll(".tab").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const mode = btn.dataset.mode;
    document.getElementById("mode-copy").textContent =
      mode === "browser" ? "Browser mode streams Chromium from a sandbox and lets the agent click visibly." :
      mode === "cli" ? "CLI/token mode runs a user-provided tool in the sandbox with the token injected as an environment variable." :
      "OAuth/Pipedream mode represents connected integrations where an API exists.";
    document.querySelectorAll(".browser-panel").forEach((el) => el.classList.toggle("hidden", mode !== "browser"));
    document.querySelectorAll(".cli-panel").forEach((el) => el.classList.toggle("hidden", mode !== "cli"));
  };
});

async function loadConfig() {
  const c = await fetch("/api/config").then((r) => r.json());
  proxy.textContent = c.proxy?.configured ? "proxy: " + (c.proxy.label || "configured") : "proxy: none";
  saveProfile.disabled = !c.profilePersistence;
}
loadConfig();

target.onchange = () => customWrap.classList.toggle("hidden", target.value !== "custom");
function selectedUrl() {
  return target.value === "custom" ? customUrl.value.trim() : target.value;
}
function vncUrl() {
  return "/vnc-client";
}
function setLog(items) {
  logs.innerHTML = items.map((s) => {
    const cls = s.level === "ok" ? "okText" : s.level === "fail" ? "failText" : "";
    const t = s.at ? new Date(s.at).toLocaleTimeString([], { hour12: false }) : "--";
    return '<li><span class="time">' + t + '</span><span class="' + cls + '">' + escapeHtml(s.message || String(s)) + '</span></li>';
  }).join("") || '<li><span class="time">--</span><span>Idle</span></li>';
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

openBtn.onclick = async () => {
  const url = selectedUrl();
  if (!/^https?:\\/\\//.test(url)) return alert("Enter a URL starting with https://");
  openBtn.disabled = true;
  setLog([{ message: "Opening browser...", level: "info" }]);
  const r = await fetch("/api/browser/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const j = await r.json().catch(() => ({}));
  openBtn.disabled = false;
  if (!r.ok || j.error) return alert(j.error || "failed to open browser");
  setLog([{ message: "Browser open. Log in directly inside Chromium.", level: "ok" }]);
};

runBtn.onclick = async () => {
  const url = selectedUrl();
  runBtn.disabled = true;
  const r = await fetch("/api/browser/task", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task: taskEl.value, targetUrl: url }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { runBtn.disabled = false; return alert(j.error || "failed to start task"); }
  if (poller) clearInterval(poller);
  poller = setInterval(async () => {
    const res = await fetch("/api/browser/task/" + j.jobId);
    if (!res.ok) return;
    const job = await res.json();
    setLog(job.steps || []);
    if (job.status !== "running") {
      clearInterval(poller);
      poller = null;
      runBtn.disabled = false;
    }
  }, 1000);
};

stopBtn.onclick = async () => {
  await fetch("/api/browser/stop", { method: "POST" });
  if (poller) clearInterval(poller);
  poller = null;
  runBtn.disabled = false;
};

cliRun.onclick = async () => {
  cliRun.disabled = true;
  cliOutput.textContent = "running adapter...";
  const r = await fetch("/api/cli/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: cliToken.value,
      command: cliCommand.value,
    }),
  });
  const j = await r.json().catch(() => ({}));
  cliRun.disabled = false;
  if (!r.ok || j.error) {
    cliOutput.textContent = j.error || "cli command failed";
    return;
  }
  cliToken.value = "";
  setLog(j.steps || []);
  cliOutput.textContent = JSON.stringify({ command: j.command, stdout: j.stdout, stderr: j.stderr, exitCode: j.exitCode }, null, 2);
};

pasteSend.onclick = async () => {
  const text = pasteText.value;
  if (!text) return;
  pasteSend.disabled = true;
  const r = await fetch("/api/browser/paste", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  const j = await r.json().catch(() => ({}));
  pasteSend.disabled = false;
  if (!r.ok || j.error) return alert(j.error || "paste failed");
  pasteText.value = "";
  setLog([{ message: "Pasted text into focused browser field.", level: "ok" }]);
};

saveProfile.onclick = async () => {
  saveProfile.disabled = true;
  setLog([{ message: "Saving auth profile. The streamed browser will close.", level: "info" }]);
  const r = await fetch("/api/profile/save", { method: "POST" });
  const j = await r.json().catch(() => ({}));
  saveProfile.disabled = false;
  if (!r.ok || j.error) {
    setLog([{ message: j.error || "profile save failed", level: "fail" }]);
    return alert(j.error || "profile save failed");
  }
  setLog([{ message: "Auth profile saved. Reopen the browser to continue.", level: "ok" }]);
};

resetBtn.onclick = async () => {
  await fetch("/api/browser/reset", { method: "POST" });
  vnc.src = vncUrl();
  setLog([{ message: "Browser session reset.", level: "ok" }]);
};
</script>
</body>
</html>`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startController(envConfig());
}
