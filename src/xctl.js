#!/usr/bin/env node

import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

const configBase = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const configDir = path.join(configBase, "xctl");
const authPath = path.join(configDir, "auth.json");
const oauthPath = path.join(configDir, "oauth-pkce.json");
const defaultRedirectUri = "http://127.0.0.1:8787/callback";
const defaultScopes = ["users.read", "dm.write", "offline.access"];

function readFlag(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return "";
  return args[index + 1] || "";
}

function hasFlag(args, name) {
  return args.includes(name);
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

function readAuth() {
  try {
    return JSON.parse(fs.readFileSync(authPath, "utf8"));
  } catch {
    return null;
  }
}

function writeAuth(auth) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(authPath, JSON.stringify(auth, null, 2), { mode: 0o600 });
}

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkce() {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function writeOauthState(state) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(oauthPath, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function readOauthState() {
  try {
    return JSON.parse(fs.readFileSync(oauthPath, "utf8"));
  } catch {
    return null;
  }
}

async function exchangeCode({ clientId, code, redirectUri, verifier }) {
  const body = new URLSearchParams({
    code,
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const response = await fetch("https://api.x.com/2/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await response.json().catch(async () => ({ raw: await response.text().catch(() => "") }));
  if (!response.ok) {
    throw new Error(`token exchange failed (${response.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

async function xFetch(tokenValue, pathValue, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("authorization", `Bearer ${tokenValue}`);
  if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(`https://api.x.com${pathValue}`, { ...options, headers });
  const json = await response.json().catch(async () => ({ raw: await response.text().catch(() => "") }));
  if (!response.ok) {
    throw new Error(`X API ${response.status}: ${JSON.stringify(json)}`);
  }
  return json;
}

async function resolveRecipient(tokenValue, recipient) {
  const trimmed = recipient.trim();
  if (/^\d+$/.test(trimmed)) return { id: trimmed, username: null, name: null };

  const username = trimmed.replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) {
    throw new Error("--to must be a numeric X user ID or exact @handle");
  }

  const user = await xFetch(tokenValue, `/2/users/by/username/${encodeURIComponent(username)}?user.fields=username,name`);
  if (!user?.data?.id) throw new Error(`Could not resolve @${username}`);
  return {
    id: String(user.data.id),
    username: user.data.username || username,
    name: user.data.name || null,
  };
}

async function sendDm(tokenValue, participantId, text) {
  return await xFetch(tokenValue, `/2/dm_conversations/with/${participantId}/messages`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

const args = process.argv.slice(2);
const storedAuth = readAuth();
const token = process.env.X_TOKEN || process.env.GTM_CLI_TOKEN || storedAuth?.accessToken || "";

if (args[0] === "auth" && args[1] === "url") {
  const clientId = readFlag(args, "--client-id");
  const redirectUri = readFlag(args, "--redirect-uri") || defaultRedirectUri;
  const scopes = (readFlag(args, "--scope") || defaultScopes.join(" ")).split(/\s+/).filter(Boolean);
  if (!clientId) fail("--client-id is required");

  const { verifier, challenge } = createPkce();
  const state = base64url(crypto.randomBytes(16));
  writeOauthState({ clientId, redirectUri, scopes, verifier, state, createdAt: new Date().toISOString() });

  const url = new URL("https://x.com/i/oauth2/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");

  console.log(JSON.stringify({
    cli: "xctl",
    action: "auth.url",
    authorizeUrl: url.toString(),
    redirectUri,
    scopes,
    next: "Open authorizeUrl, approve, copy the code query param, then run: xctl auth login --code <code>",
  }, null, 2));
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "login") {
  const suppliedToken = readFlag(args, "--token") || process.env.X_TOKEN || process.env.GTM_CLI_TOKEN || "";
  const clientId = readFlag(args, "--client-id");
  const code = readFlag(args, "--code");
  const oauthState = readOauthState();
  let accessToken = suppliedToken;
  let refreshToken = "";
  let scopes = defaultScopes;
  let source = suppliedToken ? "token" : "authorization_code";

  if (!accessToken && code) {
    const effectiveClientId = clientId || oauthState?.clientId;
    const verifier = oauthState?.verifier;
    const redirectUri = readFlag(args, "--redirect-uri") || oauthState?.redirectUri || defaultRedirectUri;
    if (!effectiveClientId) fail("--client-id is required when no saved OAuth state exists");
    if (!verifier) fail("missing PKCE verifier; run xctl auth url --client-id <client-id> first");
    const tokenResponse = await exchangeCode({ clientId: effectiveClientId, code, redirectUri, verifier });
    accessToken = tokenResponse.access_token;
    refreshToken = tokenResponse.refresh_token || "";
    scopes = String(tokenResponse.scope || oauthState?.scopes?.join(" ") || defaultScopes.join(" ")).split(/\s+/).filter(Boolean);
    source = "oauth_pkce";
  }

  if (!accessToken) {
    console.log(JSON.stringify({
      cli: "xctl",
      action: "auth.login",
      status: "needs_authorization",
      next: "Run: xctl auth url --client-id <client-id>, then xctl auth login --code <returned-code>",
    }, null, 2));
    process.exit(0);
  }
  writeAuth({
    accessToken,
    refreshToken,
    createdAt: new Date().toISOString(),
    scopes,
    source,
  });
  try { fs.rmSync(oauthPath, { force: true }); } catch {}
  console.log(JSON.stringify({
    cli: "xctl",
    action: "auth.login",
    status: "stored",
    config: authPath,
    scopes,
  }, null, 2));
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({
    cli: "xctl",
    action: "auth.status",
    authenticated: Boolean(storedAuth?.accessToken),
    config: authPath,
    scopes: storedAuth?.scopes || [],
    createdAt: storedAuth?.createdAt || null,
  }, null, 2));
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "logout") {
  try { fs.rmSync(authPath, { force: true }); } catch {}
  console.log(JSON.stringify({ cli: "xctl", action: "auth.logout", status: "removed" }, null, 2));
  process.exit(0);
}

if (!token) fail("Run xctl auth login first, or provide X_TOKEN/GTM_CLI_TOKEN");
if (args[0] !== "dm" || args[1] !== "send") {
  fail("usage: xctl auth login | xctl dm send --to @handle --text \"message\" [--send]");
}

const to = readFlag(args, "--to");
const text = readFlag(args, "--text");
const send = hasFlag(args, "--send");

if (!to) fail("--to is required");
if (!text) fail("--text is required");

const recipient = send ? await resolveRecipient(token, to) : { id: null, username: to.replace(/^@/, ""), name: null };
const response = send ? await sendDm(token, recipient.id, text) : null;

const result = {
  cli: "xctl",
  action: "dm.send",
  recipient: {
    input: to,
    id: recipient.id,
    username: recipient.username,
    name: recipient.name,
  },
  text,
  mode: send ? "sent" : "dry_run",
  token: process.env.X_TOKEN || process.env.GTM_CLI_TOKEN ? "injected" : "stored",
  id: response?.data?.dm_event_id || response?.data?.id || `${send ? "dm" : "dry"}_${Date.now()}`,
  response,
};

console.log(JSON.stringify(result, null, 2));
