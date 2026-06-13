import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { promisify } from "node:util";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { chromium, type BrowserContext, type Page } from "playwright";

const execFileP = promisify(execFile);

const PROFILE_DIR = "/home/sandbox/gtm-chromium-profile";
const MAX_AGENT_STEPS = 12;

type Step = { at: number; message: string; level: "info" | "ok" | "fail" };
type Job = {
  id: string;
  started: number;
  task: string;
  targetUrl: string;
  status: "running" | "done" | "fail" | "stopped";
  steps: Step[];
  error?: string;
};

type CliStep = { at: number; message: string; level: "info" | "ok" | "fail" };

type AgentDecision = {
  done: boolean;
  reason: string;
  action?: {
    type: "click" | "fill" | "press" | "wait" | "goto";
    selector?: string;
    role?: string;
    name?: string;
    text?: string;
    label?: string;
    value?: string;
    url?: string;
    key?: string;
    ms?: number;
    note: string;
  };
};

const jobs = new Map<string, Job>();
let browserContext: BrowserContext | null = null;
let page: Page | null = null;
let currentUrl = "";
let stopRequested = false;

function splitCommandLine(command: string) {
  const args: string[] = [];
  let current = "";
  let quote: "'" | "\"" | null = null;
  let escaped = false;

  for (const ch of command) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote) throw new Error("unterminated quote in command");
  if (escaped) current += "\\";
  if (current) args.push(current);
  return args;
}

function redact(value: string, token: string) {
  return token ? value.split(token).join("<redacted>") : value;
}

function chromiumExecutablePath() {
  const cacheRoot = "/home/sandbox/.cache/ms-playwright";
  try {
    const chromiumDir = readdirSync(cacheRoot).find((name) => /^chromium-\d+$/.test(name));
    if (chromiumDir) {
      const path = `${cacheRoot}/${chromiumDir}/chrome-linux/chrome`;
      if (existsSync(path)) return path;
    }
  } catch {}
  return undefined;
}

function addStep(job: Job, message: string, level: Step["level"] = "info") {
  job.steps.push({ at: Date.now(), message, level });
  console.log(`[${job.id.slice(0, 8)}] ${message}`);
}

async function reapBrowsers() {
  await execFileP("bash", ["-lc", [
    "pkill -9 -f '[c]hrome-headless-shell' 2>/dev/null",
    "pkill -9 -f '[c]hrome/chrome' 2>/dev/null",
    "pkill -9 -f '[m]s-playwright' 2>/dev/null",
    "pkill -9 -f '[l]ibretto' 2>/dev/null",
    "sleep 0.3",
    "true",
  ].join("; ")], { timeout: 10_000 }).catch(() => {});
}

async function closeBrowser() {
  try { await browserContext?.close(); } catch {}
  browserContext = null;
  page = null;
}

async function flushAndCloseBrowser() {
  if (page && !page.isClosed()) {
    try { await page.waitForTimeout(500); } catch {}
  }
  await closeBrowser();
  await new Promise((r) => setTimeout(r, 500));
}

async function ensureBrowser(url?: string) {
  if (!browserContext || !page || page.isClosed()) {
    await closeBrowser();
    browserContext = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: false,
      executablePath: chromiumExecutablePath(),
      viewport: { width: 1360, height: 820 },
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--window-size=1360,820",
        "--window-position=40,40",
      ],
    });
    page = browserContext.pages()[0] || await browserContext.newPage();
  }
  if (url) {
    currentUrl = url;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
  }
  return page;
}

async function askClaude(prompt: string) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set");

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.GTM_DEMO_MODEL || "claude-sonnet-4-6",
      max_tokens: 1200,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!resp.ok) throw new Error(`Claude API ${resp.status}: ${await resp.text()}`);
  const data = await resp.json() as { content: Array<{ type: string; text: string }> };
  return data.content.find((c) => c.type === "text")?.text || "";
}

function extractJsonObject(raw: string) {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const text = fenced?.[1] || raw;
  const start = text.indexOf("{");
  if (start === -1) throw new Error(`Planner did not return JSON: ${raw}`);

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }

    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`Planner returned incomplete JSON: ${raw}`);
}

async function observePage(p: Page) {
  const dom = await p.evaluate(`(() => {
    const escapeCss = (value) => {
      const css = globalThis.CSS;
      return css && css.escape ? css.escape(value) : String(value).replace(/["\\\\]/g, "\\\\$&");
    };

    const cssPath = (el) => {
      const id = el.getAttribute("id");
      if (id) return "#" + escapeCss(id);
      const testId = el.getAttribute("data-testid") || el.getAttribute("data-test") || el.getAttribute("aria-label");
      if (testId) {
        const attr = el.hasAttribute("aria-label") ? "aria-label" : el.hasAttribute("data-testid") ? "data-testid" : "data-test";
        return "[" + attr + "=\\"" + escapeCss(testId) + "\\"]";
      }
      const parts = [];
      let node = el;
      while (node && parts.length < 4 && node !== document.body) {
        const tag = node.tagName.toLowerCase();
        const parent = node.parentElement;
        if (!parent) break;
        const currentTag = node.tagName;
        const siblings = Array.from(parent.children).filter((child) => child.tagName === currentTag);
        const nth = siblings.length > 1 ? ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")" : "";
        parts.unshift(tag + nth);
        node = parent;
      }
      return parts.join(" > ");
    };

    const interactiveSelector = [
      "a",
      "button",
      "input",
      "textarea",
      "select",
      "[role=button]",
      "[role=link]",
      "[role=menuitem]",
      "[role=textbox]",
      "[role=searchbox]",
      "[contenteditable=true]",
      "[data-control-name]",
      "[aria-label]",
    ].join(",");

    const textFor = (el) => (
      el.innerText ||
      el.textContent ||
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("value") ||
      el.getAttribute("title") ||
      ""
    ).replace(/\\s+/g, " ").trim().slice(0, 180);

    const isVisible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom >= 0 &&
        rect.right >= 0 &&
        rect.top <= innerHeight &&
        rect.left <= innerWidth &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        Number(style.opacity || "1") > 0;
    };

    const candidates = Array.from(document.querySelectorAll(interactiveSelector))
      .filter(isVisible)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          selector: cssPath(el),
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || "",
          text: textFor(el),
          bounds: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          editable: el.matches("input,textarea,[contenteditable=true],[role=textbox],[role=searchbox]"),
        };
      })
      .filter((item) => item.selector && (item.text || item.editable))
      .slice(0, 160);
    return {
      title: document.title,
      url: location.href,
      bodyText: document.body.innerText.replace(/\\s+/g, " ").trim().slice(0, 3500),
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
      elements: candidates,
    };
  })()`);
  const accessibility = await p.context().newCDPSession(p)
    .then(async (client) => {
      const tree = await client.send("Accessibility.getFullAXTree");
      await client.detach().catch(() => {});
      return tree.nodes
        .map((node: { role?: { value?: string }; name?: { value?: string }; value?: { value?: string }; ignored?: boolean }) => ({
          role: node.role?.value || "",
          name: node.name?.value || "",
          value: node.value?.value || "",
          ignored: Boolean(node.ignored),
        }))
        .filter((node: { role: string; name: string; value: string; ignored: boolean }) => !node.ignored && node.role && (node.name || node.value))
        .slice(0, 180);
    })
    .catch(() => null);
  return { ...(dom as object), accessibility };
}

async function planNext(task: string, history: string[], observation: unknown): Promise<AgentDecision> {
  const raw = await askClaude(
    `You are controlling a live browser for a private GTM demo.\n` +
      `Target task: ${task}\n\n` +
      `Actions already taken:\n${history.length ? history.map((h, i) => `${i + 1}. ${h}`).join("\n") : "(none)"}\n\n` +
      `Current browser observation JSON:\n${JSON.stringify(observation, null, 2)}\n\n` +
      `Choose exactly one next action. Prefer semantic targets over CSS selectors: role/name, label, or visible text from the accessibility tree and elements list. Use CSS selector only if semantic targeting is impossible.\n` +
      `For LinkedIn messaging tasks, use the stable flow when applicable: search/find the named connection, click the Message button for that person, fill the message textbox, then click Send only if the user explicitly asked to send.\n` +
      `Never assume Enter sends a chat/message. If sending a message is required, click a visible Send button. Only mark done after the sent message is visible in the conversation or the input clears after clicking Send.\n` +
      `Do not keep waiting if the page title/bodyText/accessibility tree shows the target UI is already loaded. If a previous click appears to have failed, choose the same semantic target again rather than inventing a brittle selector.\n` +
      `Keep it low-risk: do not submit/send/post irreversible content unless the task explicitly asks for it.\n` +
      `Return ONLY JSON in this shape:\n` +
      `{"done": boolean, "reason": string, "action"?: {"type":"click"|"fill"|"press"|"wait"|"goto", "role"?: "button"|"link"|"textbox"|"searchbox"|"menuitem"|"tab"|"option", "name"?: string, "label"?: string, "text"?: string, "selector"?: string, "value"?: string, "url"?: string, "key"?: string, "ms"?: number, "note": string}}\n`,
  );
  try {
    return JSON.parse(extractJsonObject(raw)) as AgentDecision;
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}; raw planner response: ${raw.slice(0, 1000)}`);
  }
}

function roleName(role: string) {
  const normalized = role.toLowerCase().replace(/\s+/g, "");
  const aliases: Record<string, Parameters<Page["getByRole"]>[0]> = {
    button: "button",
    link: "link",
    textbox: "textbox",
    searchbox: "searchbox",
    menuitem: "menuitem",
    option: "option",
    tab: "tab",
    checkbox: "checkbox",
    combobox: "combobox",
  };
  return aliases[normalized];
}

function safeRegex(value: string) {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

async function firstVisibleLocator(p: Page, action: NonNullable<AgentDecision["action"]>) {
  const candidates = [];
  const role = action.role ? roleName(action.role) : undefined;
  const name = action.name || action.text || action.label || "";
  if (role && name) candidates.push(p.getByRole(role, { name: safeRegex(name) }));
  if (role) candidates.push(p.getByRole(role));
  if (action.label) candidates.push(p.getByLabel(safeRegex(action.label)));
  if (action.text) candidates.push(p.getByText(safeRegex(action.text), { exact: false }));
  if (action.name) candidates.push(p.getByText(safeRegex(action.name), { exact: false }));
  if (action.selector) candidates.push(p.locator(action.selector));
  if ((action.type === "fill" || action.type === "press") && name) {
    candidates.push(p.getByPlaceholder(safeRegex(name)));
    candidates.push(p.locator("[contenteditable=true], [role=textbox], textarea, input").filter({ hasText: safeRegex(name) }));
  }
  if (action.type === "fill" || action.type === "press") {
    candidates.push(p.locator("[contenteditable=true], [role=textbox], textarea, input"));
  }

  for (const candidate of candidates) {
    const count = await candidate.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 8); i++) {
      const locator = candidate.nth(i);
      if (await locator.isVisible({ timeout: 750 }).catch(() => false)) return locator;
    }
  }
  throw new Error(`could not resolve action target: ${JSON.stringify(action)}`);
}

async function clickRobustly(p: Page, action: NonNullable<AgentDecision["action"]>) {
  const locator = await firstVisibleLocator(p, action);
  await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  try {
    await locator.click({ timeout: 15_000 });
    return;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/intercepts pointer events|Timeout .* exceeded|not receiving pointer events|Element is not attached/i.test(message)) throw err;
  }
  await locator.evaluate((el) => {
    el.scrollIntoView({ block: "center", inline: "center" });
    (el as HTMLElement).click();
  });
}

async function fillRobustly(p: Page, action: NonNullable<AgentDecision["action"]>) {
  const locator = await firstVisibleLocator(p, action);
  await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  try {
    await locator.fill(action.value || "", { timeout: 15_000 });
    return;
  } catch {}
  await locator.click({ timeout: 10_000 }).catch(() => locator.evaluate((el) => (el as HTMLElement).focus()));
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await p.keyboard.press(`${mod}+A`).catch(() => {});
  await p.keyboard.insertText(action.value || "");
}

async function performAction(p: Page, action: AgentDecision["action"]) {
  if (!action) throw new Error("missing action");
  if (action.type === "wait") {
    await new Promise((r) => setTimeout(r, Math.max(250, Math.min(action.ms || 1000, 10_000))));
    return;
  }
  if (action.type === "goto") {
    if (!action.url || !/^https?:\/\//.test(action.url)) throw new Error("goto requires an http(s) url");
    currentUrl = action.url;
    await p.goto(action.url, { waitUntil: "domcontentloaded", timeout: 90_000 });
    return;
  }
  if (action.type === "fill") {
    await fillRobustly(p, action);
  } else if (action.type === "click") {
    await clickRobustly(p, action);
  } else if (action.type === "press") {
    if ((action.key || "Enter").toLowerCase() === "enter" && /send|message|dm|chat/i.test(`${action.note} ${action.name || ""} ${action.label || ""} ${action.text || ""}`)) {
      await clickRobustly(p, { type: "click", role: "button", name: "Send", note: "Click Send button instead of pressing Enter" });
      await p.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      return;
    }
    const locator = await firstVisibleLocator(p, action);
    await locator.press(action.key || "Enter", { timeout: 20_000 });
  }
  await p.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
}

async function runJob(job: Job) {
  const history: string[] = [];
  try {
    const p = await ensureBrowser(currentUrl || job.targetUrl);

    for (let i = 1; i <= MAX_AGENT_STEPS; i++) {
      if (stopRequested) {
        job.status = "stopped";
        addStep(job, "Stopped by user.", "fail");
        return;
      }

      addStep(job, `Observing page (${i}/${MAX_AGENT_STEPS})...`);
      const observation = await observePage(p);
      const decision = await planNext(job.task, history, observation);
      addStep(job, decision.reason);
      if (decision.done) {
        job.status = "done";
        addStep(job, "Task complete.", "ok");
        return;
      }
      if (!decision.action) throw new Error("planner returned no action");

      const note = decision.action.note || decision.action.type;
      addStep(job, `Action: ${note}`);
      await performAction(p, decision.action);
      history.push(note);
    }
    throw new Error(`reached ${MAX_AGENT_STEPS} steps without completion`);
  } catch (err) {
    job.status = stopRequested ? "stopped" : "fail";
    job.error = err instanceof Error ? err.message : String(err);
    addStep(job, job.error, "fail");
  }
}

const app = new Hono();

app.get("/api/status", (c) => c.json({
  ok: true,
  currentUrl,
  browserOpen: Boolean(page && !page.isClosed()),
  hasProfile: existsSync(PROFILE_DIR),
  proxy: process.env.GTM_DEMO_PROXY_URL ? { configured: true, label: process.env.GTM_DEMO_PROXY_LABEL || "configured" } : { configured: false },
}));

app.post("/api/cli/run", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const token = String(body.token || "");
  const command = String(body.command || "").trim();
  if (!command) return c.json({ error: "command is required" }, 400);

  const started = Date.now();
  const steps: CliStep[] = [
    { at: started, level: "info", message: "CLI runner received command." },
    { at: started + 1, level: "info", message: token ? "Token will be injected as X_TOKEN and GTM_CLI_TOKEN env vars." : "No token provided; CLI may use its own stored auth." },
  ];

  try {
    const parts = splitCommandLine(command);
    const executable = parts[0];
    const args = parts.slice(1);
    const allowed = new Set((process.env.GTM_ALLOWED_CLI_COMMANDS || "xctl").split(",").map((item) => item.trim()).filter(Boolean));
    if (!allowed.has(executable)) {
      throw new Error(`CLI executable "${executable}" is not allowed. Allowed: ${Array.from(allowed).join(", ")}`);
    }

    steps.push({ at: Date.now(), level: "info", message: `Executing: ${executable} ${args.join(" ")}` });
    const result = await execFileP(executable, args, {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        X_TOKEN: token,
        GTM_CLI_TOKEN: token,
      },
    });
    steps.push({ at: Date.now(), level: "ok", message: "CLI command completed." });
    return c.json({
      ok: true,
      command: { executable, args, env: ["X_TOKEN", "GTM_CLI_TOKEN"] },
      stdout: redact(result.stdout, token),
      stderr: redact(result.stderr, token),
      exitCode: 0,
      steps,
    });
  } catch (err) {
    const anyErr = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    steps.push({ at: Date.now(), level: "fail", message: anyErr.message || String(err) });
    return c.json({
      ok: false,
      error: anyErr.message || String(err),
      stdout: redact(String(anyErr.stdout || ""), token),
      stderr: redact(String(anyErr.stderr || ""), token),
      exitCode: typeof anyErr.code === "number" ? anyErr.code : 1,
      steps,
    }, 500);
  }
});

app.post("/api/browser/start", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const url = String(body.url || "").trim();
  if (!/^https?:\/\//.test(url)) return c.json({ error: "url must start with http:// or https://" }, 400);
  try {
    stopRequested = false;
    await ensureBrowser(url);
    return c.json({ ok: true, currentUrl });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.post("/api/browser/task", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const task = String(body.task || "").trim();
  const targetUrl = String(body.targetUrl || currentUrl || "").trim();
  if (!task) return c.json({ error: "task is required" }, 400);
  if (!/^https?:\/\//.test(targetUrl)) return c.json({ error: "targetUrl must start with http:// or https://" }, 400);
  stopRequested = false;
  const job: Job = { id: randomUUID(), started: Date.now(), task, targetUrl, status: "running", steps: [] };
  jobs.set(job.id, job);
  runJob(job).catch((err) => console.error(`job ${job.id} failed:`, err));
  return c.json({ jobId: job.id });
});

app.post("/api/browser/paste", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const text = String(body.text || "");
  if (!text) return c.json({ error: "text is required" }, 400);
  try {
    const p = await ensureBrowser();
    await p.keyboard.insertText(text);
    return c.json({ ok: true, length: text.length });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.get("/api/browser/observe", async (c) => {
  try {
    const p = await ensureBrowser();
    return c.json(await observePage(p));
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.get("/api/browser/task/:id", (c) => {
  const job = jobs.get(c.req.param("id"));
  if (!job) return c.json({ error: "not found" }, 404);
  return c.json(job);
});

app.post("/api/browser/stop", async (c) => {
  stopRequested = true;
  await flushAndCloseBrowser();
  await reapBrowsers();
  return c.json({ ok: true });
});

app.post("/api/browser/reset", async (c) => {
  stopRequested = true;
  await flushAndCloseBrowser();
  await reapBrowsers();
  rmSync(PROFILE_DIR, { recursive: true, force: true });
  currentUrl = "";
  return c.json({ ok: true });
});

serve({ fetch: app.fetch, hostname: "0.0.0.0", port: 3000 }, (info) => {
  console.log(`gtm browser worker listening on ${info.address}:${info.port}`);
});
