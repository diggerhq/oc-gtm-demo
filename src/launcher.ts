import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Sandbox, SecretStore } from "@opencomputer/sdk/node";

import { startController } from "./controller.js";

const SECRET_STORE = "gtm-browser-demo";
const APP_PORT = 3000;
const VNC_PORT = 6080;
const DISPLAY = ":99";
const PROFILE_DIR = "/home/sandbox/gtm-chromium-profile";
const PROFILE_ARCHIVE = "/home/sandbox/gtm-chromium-profile.tgz";
const PROFILE_STORE_DIR = join(process.cwd(), ".gtm-demo");
const PROFILE_KEY_PATH = join(PROFILE_STORE_DIR, "profile.key");
const PROFILE_ARCHIVE_PATH = join(PROFILE_STORE_DIR, "profile.tgz.enc");
const PROFILE_MAGIC = Buffer.from("GTM1");

const CHROMIUM_RUNTIME_DEPS = [
  "libnss3",
  "libnspr4",
  "libatk1.0-0",
  "libatk-bridge2.0-0",
  "libcups2",
  "libdrm2",
  "libxkbcommon0",
  "libxcomposite1",
  "libxdamage1",
  "libxfixes3",
  "libxrandr2",
  "libxext6",
  "libgbm1",
  "libpango-1.0-0",
  "libcairo2",
  "libasound2",
  "fonts-liberation",
  "libnss3-tools",
  "xvfb",
  "x11vnc",
  "novnc",
  "websockify",
  "openbox",
  "xterm",
];

async function runChecked(sandbox: Sandbox, label: string, command: string, timeout = 15 * 60_000) {
  console.log(label);
  const result = await sandbox.commands.run(command, { timeout });
  const out = result.stdout.trim();
  const err = result.stderr.trim();
  if (out) console.log(out);
  if (err) console.error(err);
  if (result.exitCode !== 0) throw new Error(`${label} failed with exit code ${result.exitCode}${err ? `: ${err}` : ""}`);
}

async function ensureSecretStore() {
  const stores = await SecretStore.list();
  let store = stores.find((s) => s.name === SECRET_STORE);
  if (!store) {
    console.log(`Creating secret store "${SECRET_STORE}" with egress *...`);
    store = await SecretStore.create({ name: SECRET_STORE, egressAllowlist: ["*"] });
  } else {
    await SecretStore.update(store.id, { egressAllowlist: ["*"] });
  }
  await SecretStore.setSecret(store.id, "GTM_DEMO_DUMMY", "placeholder-to-register-proxy-session");
}

function getProfileKey() {
  mkdirSync(PROFILE_STORE_DIR, { recursive: true });
  if (existsSync(PROFILE_KEY_PATH)) {
    const key = Buffer.from(readFileSync(PROFILE_KEY_PATH, "utf8").trim(), "base64");
    if (key.length !== 32) throw new Error(`${PROFILE_KEY_PATH} must contain a 32-byte base64 key`);
    return key;
  }
  const key = randomBytes(32);
  writeFileSync(PROFILE_KEY_PATH, key.toString("base64"), { mode: 0o600 });
  return key;
}

function encryptProfileArchive(archive: Uint8Array) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getProfileKey(), iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(archive)), cipher.final()]);
  return Buffer.concat([PROFILE_MAGIC, iv, cipher.getAuthTag(), encrypted]);
}

function decryptProfileArchive(archive: Buffer) {
  if (!archive.subarray(0, PROFILE_MAGIC.length).equals(PROFILE_MAGIC)) {
    throw new Error("profile archive has an unknown format");
  }
  const ivStart = PROFILE_MAGIC.length;
  const tagStart = ivStart + 12;
  const dataStart = tagStart + 16;
  const decipher = createDecipheriv("aes-256-gcm", getProfileKey(), archive.subarray(ivStart, tagStart));
  decipher.setAuthTag(archive.subarray(tagStart, dataStart));
  return Buffer.concat([decipher.update(archive.subarray(dataStart)), decipher.final()]);
}

async function restoreProfile(sandbox: Sandbox) {
  if (!existsSync(PROFILE_ARCHIVE_PATH)) return;
  console.log(`Restoring encrypted browser auth profile from ${PROFILE_ARCHIVE_PATH}...`);
  try {
    const archive = decryptProfileArchive(readFileSync(PROFILE_ARCHIVE_PATH));
    await sandbox.files.write(PROFILE_ARCHIVE, archive);
    await runChecked(
      sandbox,
      "Extracting browser auth profile...",
      [
        `sudo rm -rf ${PROFILE_DIR}`,
        `sudo tar -C /home/sandbox -xzf ${PROFILE_ARCHIVE}`,
        `rm -f ${PROFILE_ARCHIVE}`,
        `sudo test -d ${PROFILE_DIR}`,
        `sudo chown -R sandbox:sandbox ${PROFILE_DIR}`,
      ].join(" && "),
    );
  } catch (err) {
    const quarantined = `${PROFILE_ARCHIVE_PATH}.bad-${Date.now()}`;
    renameSync(PROFILE_ARCHIVE_PATH, quarantined);
    console.error(`Profile restore failed; moved archive to ${quarantined}`);
    if (process.env.GTM_REQUIRE_PROFILE_RESTORE === "1") throw err;
  }
}

async function exportProfile(sandbox: Sandbox) {
  console.log("Saving browser auth profile locally...");
  const exists = await sandbox.commands.run(`test -d ${PROFILE_DIR} && echo yes || echo no`).catch(() => ({ stdout: "no" }));
  if (exists.stdout.trim() !== "yes") {
    console.log("No browser auth profile exists yet; skipping profile save.");
    return;
  }
  await runChecked(
    sandbox,
    "Archiving browser auth profile...",
    [
      "pkill -9 -f '[c]hrome/chrome' 2>/dev/null || true",
      "pkill -9 -f '[c]hrome-headless-shell' 2>/dev/null || true",
      "sleep 1",
      `sudo test -d ${PROFILE_DIR}`,
      `sudo chown -R sandbox:sandbox ${PROFILE_DIR} || true`,
      `tar --warning=no-file-changed --ignore-failed-read -C /home/sandbox -czf ${PROFILE_ARCHIVE} gtm-chromium-profile`,
      `chmod 600 ${PROFILE_ARCHIVE}`,
    ].join(" && "),
  );
  const archive = await sandbox.files.readBytes(PROFILE_ARCHIVE);
  await sandbox.commands.run(`rm -f ${PROFILE_ARCHIVE}`).catch(() => {});
  writeFileSync(PROFILE_ARCHIVE_PATH, encryptProfileArchive(archive), { mode: 0o600 });
  console.log(`Saved encrypted browser auth profile to ${PROFILE_ARCHIVE_PATH}`);
}

async function main() {
  if (!process.env.OPENCOMPUTER_API_KEY) throw new Error("OPENCOMPUTER_API_KEY must be set");
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY must be set");

  const reuseSandboxId = process.env.GTM_REUSE_SANDBOX_ID || "";
  const keepSandbox = process.env.GTM_KEEP_SANDBOX === "1" || Boolean(reuseSandboxId);
  const reprovision = process.env.GTM_REPROVISION === "1" || !reuseSandboxId;

  let sandbox: Sandbox;
  if (reuseSandboxId) {
    console.log(`Reusing browser worker sandbox ${reuseSandboxId}...`);
    sandbox = await Sandbox.connect(reuseSandboxId);
    await sandbox.rotatePreviewAuthToken();
  } else {
    await ensureSecretStore();

    console.log("Launching browser worker sandbox...");
    sandbox = await Sandbox.create({
      timeout: 0,
      cpuCount: 4,
      memoryMB: 16384,
      secretStore: SECRET_STORE,
      previewAuth: { token: "auto" },
      envs: {
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        GTM_DEMO_MODEL: process.env.GTM_DEMO_MODEL || "claude-sonnet-4-6",
        GTM_DEMO_PROXY_URL: process.env.GTM_DEMO_PROXY_URL || "",
        GTM_DEMO_PROXY_LABEL: process.env.GTM_DEMO_PROXY_LABEL || "",
        TMPDIR: "/home/sandbox/tmp",
        DISPLAY,
      },
    });
  }
  console.log(`  sandbox id: ${sandbox.sandboxId}`);

  const shutdown = async () => {
    console.log("\nShutting down...");
    if (process.env.GTM_SAVE_PROFILE_ON_EXIT !== "0") {
      try { await exportProfile(sandbox); } catch (err) { console.error(`Profile save skipped: ${err instanceof Error ? err.message : String(err)}`); }
    }
    if (keepSandbox) {
      console.log(`Keeping sandbox alive: ${sandbox.sandboxId}`);
    } else {
      try { await sandbox.kill(); } catch {}
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    if (reprovision) {
      await runChecked(
        sandbox,
        "Preparing temp and localhost entries...",
        [
          "sudo mkdir -p /tmp/.X11-unix",
          "sudo chmod 1777 /tmp/.X11-unix",
          "mkdir -p /home/sandbox/tmp /home/sandbox/.pki/nssdb /home/sandbox/.libretto",
          "chmod 700 /home/sandbox/tmp",
          "grep -q 'localhost' /etc/hosts || (printf '127.0.0.1 localhost\\n::1 localhost\\n' | sudo tee -a /etc/hosts)",
        ].join(" && "),
      );

      await runChecked(
        sandbox,
        "Installing browser/VNC runtime dependencies...",
        `sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ${CHROMIUM_RUNTIME_DEPS.join(" ")}`,
      );

      await runChecked(
        sandbox,
        "Trusting OpenComputer egress proxy CA for Chromium...",
        [
          "certutil -d sql:/home/sandbox/.pki/nssdb -N --empty-password || true",
          "certutil -d sql:/home/sandbox/.pki/nssdb -A -n opensandbox-proxy -t 'TC,C,T' -i /usr/local/share/ca-certificates/opensandbox-proxy.crt",
        ].join(" && "),
      );

      await runChecked(
        sandbox,
        "Installing browser worker npm dependencies...",
        "cd /home/sandbox && npm init -y >/dev/null && npm install --no-audit --no-fund playwright libretto @ai-sdk/anthropic hono @hono/node-server tsx",
      );

      await runChecked(
        sandbox,
        "Installing Playwright Chromium...",
        "cd /home/sandbox && npx --yes playwright install chromium && npx --yes playwright install chromium-headless-shell",
        20 * 60_000,
      );
    } else {
      await runChecked(
        sandbox,
        "Preparing reused sandbox runtime...",
        [
          "sudo mkdir -p /tmp/.X11-unix",
          "sudo chmod 1777 /tmp/.X11-unix",
          "mkdir -p /home/sandbox/tmp /home/sandbox/.pki/nssdb /home/sandbox/.libretto",
          "chmod 700 /home/sandbox/tmp",
          "pkill -9 -f '[b]rowser-worker.ts' 2>/dev/null || true",
          "pkill -9 -f '[n]px tsx /home/sandbox/browser-worker.ts' 2>/dev/null || true",
          "pkill -9 -f '[c]hrome/chrome' 2>/dev/null || true",
          "pkill -9 -f '[X]vfb' 2>/dev/null || true",
          "pkill -9 -f '[x]11vnc' 2>/dev/null || true",
          "pkill -9 -f '[w]ebsockify' 2>/dev/null || true",
          "pkill -9 -f '[o]penbox' 2>/dev/null || true",
          "pkill -9 -f '[x]term' 2>/dev/null || true",
          "true",
        ].join(" && "),
      );
    }

    await restoreProfile(sandbox);
    await runChecked(
      sandbox,
      "Repairing browser profile ownership...",
      `if [ -d ${PROFILE_DIR} ]; then sudo chown -R sandbox:sandbox ${PROFILE_DIR}; fi`,
    );

    console.log("Starting Xvfb, x11vnc, and noVNC...");
    const xvfb = await sandbox.exec.start("Xvfb", {
      args: [DISPLAY, "-screen", "0", "1440x900x24", "-ac", "+extension", "RANDR"],
      onStderr: (b) => process.stderr.write(`[xvfb] ${new TextDecoder().decode(b)}`),
    });
    await new Promise((r) => setTimeout(r, 1500));

    const openbox = await sandbox.exec.start("openbox", {
      args: [],
      onStderr: (b) => process.stderr.write(`[openbox] ${new TextDecoder().decode(b)}`),
    });
    await new Promise((r) => setTimeout(r, 500));

    const xterm = await sandbox.exec.start("xterm", {
      args: ["-geometry", "100x24+40+40", "-title", "GTM Browser Desktop", "-e", "bash", "-lc", "printf 'GTM browser desktop is ready.\\nClick Open Browser in the controller.\\n'; sleep infinity"],
      onStderr: (b) => process.stderr.write(`[xterm] ${new TextDecoder().decode(b)}`),
    });

    const x11vnc = await sandbox.exec.start("x11vnc", {
      args: ["-display", DISPLAY, "-forever", "-shared", "-nopw", "-rfbport", "5900", "-quiet"],
      onStderr: (b) => process.stderr.write(`[x11vnc] ${new TextDecoder().decode(b)}`),
    });
    await new Promise((r) => setTimeout(r, 1000));

    const websockify = await sandbox.exec.start("websockify", {
      args: [`--web=/usr/share/novnc/`, String(VNC_PORT), "localhost:5900"],
      onStderr: (b) => process.stderr.write(`[websockify] ${new TextDecoder().decode(b)}`),
    });

    console.log("Uploading browser worker and demo CLI...");
    await sandbox.files.write("/home/sandbox/browser-worker.ts", readFileSync(new URL("./browser-worker.ts", import.meta.url), "utf8"));
    await sandbox.files.write("/home/sandbox/xctl.js", readFileSync(new URL("./xctl.js", import.meta.url), "utf8"));
    await runChecked(
      sandbox,
      "Installing demo CLI...",
      "sudo install -m 755 /home/sandbox/xctl.js /usr/local/bin/xctl",
    );

    console.log("Starting browser worker API...");
    const worker = await sandbox.exec.start("bash", {
      args: [
        "-c",
        "ulimit -n 65535 2>/dev/null || true; cd /home/sandbox && exec npx tsx /home/sandbox/browser-worker.ts",
      ],
      cwd: "/home/sandbox",
      onStdout: (b) => process.stdout.write(`[worker] ${new TextDecoder().decode(b)}`),
      onStderr: (b) => process.stderr.write(`[worker!] ${new TextDecoder().decode(b)}`),
    });

    let ready = false;
    for (let i = 0; i < 60; i++) {
      const { stdout } = await sandbox.commands.run(`curl -sS -o /dev/null -w '%{http_code}' http://localhost:${APP_PORT}/api/status || echo 000`);
      if (stdout.trim() === "200") { ready = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!ready) throw new Error("browser worker did not answer on port 3000 within 60s");

    const sandboxApiUrl = `https://${sandbox.getPreviewDomain(APP_PORT)}`;
    const sandboxVncUrl = `https://${sandbox.getPreviewDomain(VNC_PORT)}`;
    const controllerPort = Number(process.env.GTM_CONTROLLER_PORT || 5177);

    startController({
      port: controllerPort,
      sandboxApiUrl,
      sandboxVncUrl,
      previewToken: sandbox.previewAuthToken,
      sandboxId: sandbox.sandboxId,
      proxyLabel: process.env.GTM_DEMO_PROXY_LABEL,
      saveProfile: async () => {
        await fetch(`${sandboxApiUrl}/api/browser/stop`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${sandbox.previewAuthToken}`,
            "X-OC-Preview-Token": sandbox.previewAuthToken,
          },
        }).catch(() => {});
        await exportProfile(sandbox);
      },
    });

    console.log("\n────────────────────────────────────────────");
    console.log(`  controller: http://127.0.0.1:${controllerPort}`);
    console.log(`  sandbox api: ${sandboxApiUrl}`);
    console.log(`  sandbox vnc: ${sandboxVncUrl}`);
    console.log("────────────────────────────────────────────");
    console.log("Press Ctrl-C to shut down.\n");

    await new Promise(() => {});
    void xvfb; void openbox; void xterm; void x11vnc; void websockify; void worker;
  } catch (err) {
    if (!keepSandbox) await sandbox.kill().catch(() => {});
    throw err;
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
