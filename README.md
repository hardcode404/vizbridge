<div align="center">

<img src="./images/vizbridge_logo.svg" alt="VizBridge Logo" width="112" />

# VizBridge

**Desktop MCP Workspace Manager & Local Coding Harness**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-green.svg?style=flat-square&logo=node.js)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg?style=flat-square)](https://github.com/hardcode404/vizbridge)

<p align="center">
  Connect your local project folders, terminal, headless browser, project rules, skills, and local AI/MCP tools to ChatGPT, Claude, Gemini, or DeepSeek with one MCP URL.
</p>

</div>

---

## Screenshots

### Night Mode (Workspace, Conversations & Docked Markdown Preview)
<img src="./images/screenshot_dark.png" alt="VizBridge Night Mode Workspace" width="100%" />

### Day Mode (Light Theme)
<img src="./images/screenshot_light.png" alt="VizBridge Day Mode Workspace" width="100%" />

<details>
<summary>More screenshots: Archived Conversations &amp; Settings</summary>

#### Archived Conversations &amp; Multi-Select Cross-Instance Restore
<img src="./images/screenshot_archive.png" alt="VizBridge Archived Conversations" width="100%" />

#### Settings (Brand Identity, System Instructions, Context &amp; Skills)
<img src="./images/screenshot_settings.png" alt="VizBridge Settings" width="100%" />

</details>

---

## What VizBridge Does

VizBridge is a desktop MCP workspace app designed to feel closer to a local coding IDE when you work from web AI chats:

- **One Instance, Multiple Folders, Multiple Conversations:** Run separate MCP servers side-by-side (each with its own local port, auth token, and tunnel), attach multiple folders to one instance, and work across all attached folders simultaneously (`<folderName>/<path>` and explicit `cwd`/`folder` targeting) so parallel chats never collide. Every folder includes quick **Open Folder**, **Terminal**, **VS Code**, and **Git branch/dirty** indicators.
- **Per-Conversation File Changes, Inline Diffs & Persistent Rollback:** File edits are grouped inside each conversation rather than a flat log. Inspect red/green unified diffs, revert an individual step, or roll back an entire conversation—with disk-backed snapshots (`~/.vizbridge/gui-snapshots/`) that still work after restarting the app.
- **Pin Active Conversation & Live Agent Activity:** Pin any conversation so edits, commands, and plan milestones coming from a web chat stay attached to the right thread automatically, with a live header indicator while tools are running.
- **Docked Markdown Preview & Toggleable Sidebars:** Click any conversation, checkpoint, rule, or skill to read formatted Markdown, file diffs, or plan checklists in the docked right panel. Toggle the left sidebar (`Ctrl+B`) or right preview panel (`Ctrl+\`) anytime.
- **Manual Context Resume by ID & Automatic Archive:** Saved context checkpoints get a clear title and a short Resume ID (such as `CTX-A4C2`) that survive restarts. Multi-select conversations or checkpoints to archive or delete them in bulk. Deleting an instance automatically archives its conversations, checkpoints, and rollback snapshots so you can restore them into another instance later.
- **App-Level & Instance-Level System Instructions:** Define global system instructions in **Settings → System Instructions** (applied to every instance) and add multiple instance-level instructions under **Rules & Skills** targeted at either **All Folders** or specific attached folders.
- **Auto-Loaded Project Rules & PC/Project Skills:** Automatically injects `AGENTS.md`, `.vizbridgerules`, `CLAUDE.md`, or `.cursorrules` from the active folder, and auto-discovers `SKILL.md` skills from your user PC folders (`~/.vizbridge/skills`, `~/.gemini/skills`, `~/.agents/skills`, `~/.claude/skills`, plus custom paths) and project folders (`read_skill`).
- **Custom MCP Icon & Title:** Customize the name and icon reported to connected AI clients (defaults to **VizBridge** with the bundled icon, or upload your own `.svg`, `.png`, or `.webp`).
- **Context Settings (512k Default) & Safer Directory Listing:** Live context meter in the header, configurable token budget (`512,000` default with `128k / 256k / 512k / 1M / Off` presets), warning/urgent thresholds, image token estimates, and a per-folder cap on `list_directory` (25 items by default) so asset or render-frame folders do not flood your chat context.
- **Night & Day Themes:** Clean true-black Night Mode, Day Mode, or Match System preference.
- **Cloudflare Quick Tunnel or Tailscale Funnel:** Use Cloudflare for zero-setup temporary links, or Tailscale Funnel for a permanent URL that stays the same across restarts—plus one-click Tailscale hostname rotation (`vb-xxxxxx`) and a weekly security rotation reminder popup.
- **LAN Mobile Control:** Optionally serve a password-protected (`scrypt`), mobile-friendly web dashboard on your home Wi-Fi or private Tailscale IP with 30-day automatic sign-in so you can approve prompts, start/stop instances, rotate tokens, and inspect chats or logs from your phone.
- **Smart Permissions ("Always Allow" + Relaxed Hints):** Approve a command once or click **Always Allow** for a specific command prefix on that instance, and optionally enable **Relaxed MCP Client Permission Hints** in Settings.
- **Headless Browser & External MCP / Local LLM Hub:** Inspect local pages with Edge/Chrome (`browser_navigate`, `browser_screenshot`, `browser_interact`, `read_image`), and bridge local MCP servers (like `blender-mcp`) or local OpenAI-compatible LLM servers (`llama.cpp`, Unsloth, Ollama, LM Studio) through the same URL.

---

## Quick Start (Desktop App)

Requires **Node.js 18+**.

```bash
npm install
npm run gui
```

To build Windows installers (`dist/VizBridge Setup.exe`, portable `.exe`, and unpacked build):

```bash
npm run build:win
```

### Connecting to Your AI Chat Client

1. Click **+ New Instance** in the sidebar and pick a project folder.
2. Wait a few seconds until the status cluster turns green (**Server Online · Tunnel Online**).
3. Click **Copy MCP URL** and paste it into your AI client's MCP / connector settings (Claude, ChatGPT, Gemini, DeepSeek, or any standard MCP client).
4. Optional: click **+ Attach Folder** to add extra folders to the same instance, add folder-targeted instructions in **Rules & Skills**, or customize your MCP name and icon in **Settings → Branding & Appearance**.

> **Tip for reducing confirmation prompts in Gemini:** Use a permanent **Tailscale Funnel** URL (so Gemini remembers your permissions across restarts), set every action under **Gemini → Customize → Connectors → VizBridge → App actions** to **Always allow** (re-checking after adding new tools), and enable **Relaxed MCP Client Permission Hints** under **Settings → System Instructions**. Starting multi-step coding work inside a Gemini **Task** also runs more smoothly than a regular chat.

---

## Tailscale Funnel Setup (Optional Permanent URL)

Cloudflare Quick Tunnels work immediately with zero setup, but Cloudflare issues a new temporary URL on every restart. If you want a permanent URL:

1. Install [Tailscale](https://tailscale.com/download) and sign in.
2. In the [Tailscale Admin Console → DNS](https://login.tailscale.com/admin/dns), turn on **MagicDNS** and **HTTPS Certificates**.
3. Open **Configure** on an instance (or **Settings → General & Tunnels**) and select **Tailscale Funnel**. Click **Setup Guide** anytime to verify status or pick `tailscale.exe`.
4. On first use, if Funnel is not yet enabled on your tailnet, VizBridge displays an activation link—open it once in your browser.
5. On Windows, if Tailscale reports a permissions error, run `tailscale set --operator=%USERNAME%` once in an Administrator terminal.

Tailscale Funnel supports up to **3 concurrent instances** per machine (HTTPS ports `443`, `8443`, and `10000`). Additional instances can continue using Cloudflare. You can rotate your Tailscale hostname prefix (`vb-xxxxxx`) or MCP auth tokens anytime—or via the built-in **Weekly Security Check-In** reminder popup.

---

## LAN Mobile Control (Phone & Tablet Access)

Control VizBridge from your phone or tablet on your local network without exposing the control panel to the public internet:

1. Open **Settings → LAN & Mobile** in the desktop app.
2. Set an **Access Password** (stored locally as a salted `scrypt` hash) and check **Enable LAN Mobile Control** (default port `3790`), then click **Save Settings**.
3. Open the displayed **Wi-Fi LAN** URL (`http://192.168.x.x:3790`) or encrypted **Tailscale Private** URL (`http://100.x.y.z:3790`) in your mobile browser and sign in once.

- **30-Day Auto-Login:** Uses an `HttpOnly`, `SameSite=Strict` session cookie backed by `~/.vizbridge/lan-sessions.json` so your phone stays signed in automatically for 30 days.
- **Brute-Force Protection & Instant Revoke:** Locks out an IP for 10 minutes after 5 failed password attempts, and includes a **Sign Out All Devices** button in Settings.
- **Full Mobile Controls:** Approve or deny pending prompts, start/stop instances, re-sync tunnels, switch approval modes, copy/rotate auth tokens, inspect conversation memory or roll back edits, and monitor live commands and logs.

---

## Conversations, Context Checkpoints & Archive

1. **Live Context Meter:** Shown in the workspace header (`148k / 512k`). Adjust budget, warning/urgent percentages, idle auto-reset, image token estimates, and `list_directory` caps under **Settings → Context & Skills**.
2. **Saving a Checkpoint (`compact_context`):** Saves a formatted Markdown checkpoint with a clear title, short **Resume ID** (e.g. `CTX-A4C2`), plan checklist, edited files, recent commands, running background jobs, and `git status`.
3. **Resuming in a New Chat (`resume_context`):** Click **Copy Resume Prompt** on any conversation or checkpoint card and paste it into a fresh chat. VizBridge loads that checkpoint and activates its attached workspace folder automatically.
4. **Auto-Archive on Delete:** Deleting an instance moves all of its conversations, checkpoints, and rollback snapshots into **Archived Chats**. Multi-select any archived items to restore them into another active instance or delete them permanently.

All metadata, snapshots, and checkpoints live outside your project folders under `~/.vizbridge/` (if an existing `~/.bridge/` folder is found and `~/.vizbridge/` is empty, VizBridge imports it automatically on first launch).

---

## Approval Modes & Safety

| Mode | Reads | Writes / Edits | Normal Commands | Deletes, Destructive Git, Secret Files | Harmful Commands |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Default** | Allowed | Allowed | Allowed | Asks | Always blocked |
| **Auto** | Allowed | Allowed | Allowed | Asks, except recoverable `delete_file` and build/cache folders | Always blocked |
| **Review** | Allowed | Asks | Asks | Asks | Always blocked |
| **Turbo** | Allowed | Allowed | Allowed | Allowed | Always blocked |

- **Strict folder jail:** Every path is resolved with `realpath` before access; symlinks and traversal outside attached folders are blocked.
- **Persistent undo snapshots & trash:** Edits save disk-backed rollback snapshots per conversation step, and `delete_file` moves files to `~/.vizbridge/trash`.
- **Always blocked commands:** Disk formatting, shutdown/reboot, privilege elevation (`sudo`/`runas`), registry/boot edits, firewall/Defender tampering, piped remote scripts, and encoded shell payloads.
- **Token auth, stealth responses & loopback default:** Local MCP servers bind to `127.0.0.1` by default, require your Bearer token on every MCP endpoint, and return generic `401`/`404` responses without service fingerprinting.
- **Dedicated LAN port isolation:** LAN Mobile Control binds on its own local port (default `3790`, disabled by default) and is never wired to public Cloudflare or Tailscale Funnel endpoints.

---

## CLI & Docker Usage

You can also run the terminal CLI directly without the desktop app:

```bash
node bridge.js /path/to/your/project
# Or via npx:
npx @markmayandi/bridge
```

| Option / Env Var | Default | What it does |
| :--- | :--- | :--- |
| `--mode=<default\|auto\|review\|turbo>` | `default` | Sets the command/edit approval mode. |
| `--context-budget <tokens>` / `BRIDGE_CONTEXT_BUDGET` | `512000` | Sets the context meter budget (`0` disables notices). |
| `BRIDGE_BRAND_TITLE` | `VizBridge` | Custom MCP server display name. |
| `BRIDGE_LIST_DIR_MAX_PER_FOLDER` | `25` | Caps entries returned per folder by `list_directory` (`0` = unlimited). |
| `BRIDGE_RELAXED_TOOL_HINTS` | `0` | Set to `1` to relax non-readonly MCP hints for lower-friction chat approvals. |
| `--disable-shell` | off | Disables shell execution tools while keeping file tools active. |

---

## Running Tests

```bash
npm run test:context
node --test secure-folder-mcp/test_workspace_intel.js
npm run test:activity
npm run test:policy
npm run test:attach
npm run test:host-binding
npm run test:cloudflared
npm run test:tunnel
node --test electron/instance-manager.test.js
node --test electron/lan-server.test.js
```

---

## Credits & License

VizBridge is a fork of [Manimaran-tech/bridge](https://github.com/Manimaran-tech/bridge). Distributed under the **MIT License** — see `LICENSE` for details.
