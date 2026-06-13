# GTM Browser Demo

External controller UI + OpenComputer sandboxed browser worker.

The controller runs on your machine. The sandbox runs Chromium, noVNC, and a
small browser-control API. The controller proxies both browser-stream traffic
and API calls through OpenComputer preview auth.

```bash
npm install
OPENCOMPUTER_API_KEY=... ANTHROPIC_API_KEY=... npm run launch
```

The launcher prints a local controller URL. Open it, choose LinkedIn, X, or a custom URL, then log in through the streamed Chromium browser.

After logging in, click **Save Auth Profile** in the controller. This stops the streamed Chromium process, archives its browser profile, encrypts it locally under `.gtm-demo/`, and restores it into the next sandbox launched from this project. The profile contains session cookies, so treat `.gtm-demo/profile.key` and `.gtm-demo/profile.tgz.enc` as sensitive local files.

Set `GTM_SAVE_PROFILE_ON_EXIT=0` if you do not want the launcher to attempt a profile save when you stop it with Ctrl-C.

Optional proxy status config:

```bash
GTM_DEMO_PROXY_URL=... GTM_DEMO_PROXY_LABEL="Residential US" npm run launch
```

The proxy values are surfaced in the demo UI only. Real proxy routing is not
implemented in this first version.

## CLI / Token Mode

The CLI tab demonstrates the "bring your own CLI" path. The controller sends a
command and token to the sandbox worker. The worker injects the token as
`X_TOKEN` and `GTM_CLI_TOKEN`, then executes an allowlisted CLI command without
using a shell.

The demo installs a small `xctl` executable into the sandbox:

```bash
xctl auth url --client-id <x-client-id>
xctl auth login --code <returned-code>
xctl auth login --token demo-token
xctl auth status
xctl dm send --to @utpal --text "Hey Utpal, hello from the GTM demo."
```

`xctl auth url` creates a real X OAuth 2.0 PKCE authorization URL using the
callback URL `http://127.0.0.1:8787/callback`. Add that exact callback URL to
your X app settings. After approving, copy the `code` query parameter from the
redirect URL and run `xctl auth login --code <returned-code>`.

`xctl auth login` stores credentials under `/home/sandbox/.config/xctl/auth.json`.
`dm send` dry-runs by default. Add `--send` to call the real X DM API:

```bash
xctl dm send --to @utpal --text "Hey Utpal, hello from the GTM demo." --send
```

In a customer deployment, `xctl` can be replaced with a real customer-owned CLI
and `GTM_ALLOWED_CLI_COMMANDS` can be set to the allowed executable names.
