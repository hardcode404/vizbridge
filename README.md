<div align="center">

<img src="./images/vizbridge_logo.svg" alt="VizBridge Logo" width="112" />

# VizBridge

**Desktop MCP Workspace Manager & Local Coding Harness**

[![Releases](https://img.shields.io/github/v/release/hardcode404/vizbridge?include_prereleases&style=flat-square)](https://github.com/hardcode404/vizbridge/releases)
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

VizBridge is a desktop MCP workspace app designed to feel closer to a local coding IDE when you work from web AI chats.

### Workspace, Multi-Folder & Commands
- **One Instance, Multiple Folders, Multiple Conversations:** Run separate MCP servers side-by-side (each with its own local port, auth token, and tunnel), create instances with multiple folders and a custom name (or rename instances anytime), and work across all attached folders simultaneously (`<folderName>/<path>` and explicit `cwd`/`folder` targeting) so parallel chats never collide. Every folder includes quick **Open Folder**, **Terminal**, **VS Code**, and **Git branch/dirty** indicators.
- **All Folders Chat Scope & Command Hygiene:** Scope conversations to a single folder or **All Folders**, filter command history per folder, clear exited commands in one click, and automatically reconcile stale/dead commands after PC sleep or hibernation.
- **Multi-Pin Conversations & Live Agent Activity:** Pin one or multiple active conversations so edits, commands, and plan milestones coming from parallel web chats stay attached to the right thread automatically, with a live header indicator while tools are running.
- **Docked Markdown Preview, Sidebars & Themes:** Click any conversation, checkpoint, rule, or skill to read formatted Markdown, unified file diffs, or plan checklists in the docked right panel. Toggle the left sidebar (`Ctrl+B`) or right preview panel (`Ctrl+\`) anytime, and switch between true-black **Night Mode**, **Day Mode**, or **Match System**.

### Living Memory, Diffs & Automatic Storage Hygiene
- **Permanent Living Conversations (`CONV-XXXX`) & Per-Folder Isolation:** Every conversation gets a short Resume ID (e.g., `CONV-E100`; legacy `CTX-XXXX` IDs remain supported) that survives restarts. Multi-folder instances strictly isolate conversations, context meters, commands, and background jobs per folder—even over pooled/stateless HTTP sessions—and report passive `context_budget` telemetry instead of intrusive banners.
- **Per-Conversation Diffs, Rollback & Slimmed Archives:** Inspect red/green unified diffs per edit, revert an individual step, or roll back an entire conversation with disk-backed snapshots (`~/.vizbridge/gui-snapshots/`). Multi-select conversations or checkpoints to archive or delete in bulk; deleting an instance automatically archives its conversations, checkpoints, and slimmed unified diffs so you can restore them into another instance later.
- **Automatic Storage Hygiene:** Built-in caps keep `~/.vizbridge/` lean over time:
  - `trash/` auto-prunes entries older than **7 days** or exceeding **250 MB** (oldest first), and automatically bypasses cache/temp folders (`.qa-profile`, `_edge_*`, `_chrome_*`, `DawnWebGPUCache`, `node_modules`, `.cache`, etc.) and single items over **100 MB**.
  - Active rollback snapshots enforce **32 MB per conversation** and **128 MB global** budgets; archiving or deleting conversations/instances removes their active snapshot folders, orphaned folders clean up on startup, and legacy bloated archives auto-compact automatically.
- **Context Settings (512k Default) & Safer Directory Listing:** Live context meter in the header (`128k / 256k / 512k / 1M / Off`), configurable thresholds, image token estimates, and a per-folder cap on `list_directory` (25 items by default) so asset or render-frame folders do not flood your chat context.

### Remote Access, LAN Mobile & Host Controls
- **Cloudflare Quick Tunnel or Tailscale Funnel:** Use Cloudflare for zero-setup temporary links, or Tailscale Funnel for a permanent URL that stays the same across restarts—plus one-click Tailscale hostname rotation (`vb-xxxxxx`), live auth token rotation, and a weekly security check-in popup.
- **LAN Mobile Control & Host PC Power Controls:** Optionally serve a password-protected (`scrypt`), mobile-friendly web dashboard on your home Wi-Fi or private Tailscale IP (with virtual-adapter filtering and 30-day automatic sign-in) so you can approve prompts, start/stop instances, rotate tokens, inspect chats/logs, or trigger host PC **Sleep / Hibernate / Shutdown** from desktop or mobile.

### Rules, Skills, Browser & External Hub
- **App-Level & Instance-Level System Instructions + Custom Branding:** Define global instructions in **Settings → System Instructions** and add folder-targeted instructions under **Rules & Skills** (**All Folders** or specific attached folders). Customize the MCP display name and icon (`.svg`, `.png`, or `.webp`).
- **Auto-Loaded Project Rules & PC/Project Skills:** Automatically injects `AGENTS.md`, `.vizbridgerules`, `CLAUDE.md`, or `.cursorrules` from the active folder, and auto-discovers `SKILL.md` skills from user PC folders (`~/.vizbridge/skills`, `~/.gemini/skills`, `~/.agents/skills`, `~/.claude/skills`, plus custom paths) and project folders (`read_skill`).
- **Smart Permissions, Headless Browser & External MCP / Local LLM Hub:** Approve a command once or click **Always Allow** per command prefix, optionally enable **Relaxed MCP Client Permission Hints**, inspect local pages with headless Edge/Chrome (`browser_navigate`, `browser_screenshot`, `browser_interact`, `read_image`), and bridge external MCP servers (like `blender-mcp`) or local OpenAI-compatible LLM servers (`llama.cpp`, Unsloth, Ollama, LM Studio) through the same URL.

---

## Quick Start (Desktop App)

Download a prebuilt Windows installer or portable `.exe` from [GitHub Releases](https://github.com/hardcode404/vizbridge/releases), or run from source with **Node.js 18+**:

```bash
git clone https://github.com/hardcode404/vizbridge.git
cd vizbridge
npm install
npm run gui
```

To build Windows installers (`dist/VizBridge Setup <version>.exe`, portable `dist/VizBridge <version>.exe`, and unpacked build):

```bash
npm run build:win
```

### Connecting to Your AI Chat Client

1. Click **+ New Instance** in the sidebar, pick one or more project folders, and optionally give the instance a custom name (you can also rename instances or attach/detach folders later).
2. Wait a few seconds until the status cluster turns green (**Server Online · Tunnel Online**).
3. Click **Copy MCP URL** and paste it into your AI client's MCP / connector settings (Claude, ChatGPT, Gemini, DeepSeek, or any standard MCP client).
4. Optional: add folder-targeted instructions in **Rules & Skills**, configure **LAN & Mobile**, or customize your MCP name and icon in **Settings → Branding & Appearance**.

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
3. Open the displayed **Wi-Fi LAN** URL (`http://192.168.x.x:3790`) or encrypted **Tailscale Private** URL (`http://100.x.y.z:3790`) in your mobile browser (virtual/WSL/Hyper-V adapters are filtered out automatically) and sign in once.

- **30-Day Auto-Login:** Uses an `HttpOnly`, `SameSite=Strict` session cookie backed by `~/.vizbridge/lan-sessions.json` so your phone stays signed in automatically for 30 days.
- **Brute-Force Protection & Instant Revoke:** Locks out an IP for 10 minutes after 5 failed password attempts, and includes a **Sign Out All Devices** button in Settings.
- **Full Mobile Controls:** Approve or deny pending prompts, start/stop instances, re-sync tunnels, switch approval modes, copy/rotate auth tokens, inspect conversation memory or roll back edits, monitor live commands and logs, and put the host PC to **Sleep**, **Hibernate**, or **Shut Down**.

---

## Conversations, Context Checkpoints & Archive

1. **Live Context Meter & Passive Budget Telemetry:** Shown in the workspace header (`148k / 512k`). Adjust budget, warning/urgent percentages, idle auto-reset, image token estimates, and `list_directory` caps under **Settings → Context & Skills**. Tool responses include lightweight passive `context_budget` metadata at elevated/near-limit thresholds.
2. **Updating Living Memory (`compact_context`):** Updates the active conversation's persistent Markdown memory in place with a clear title, short **Resume ID** (`CONV-XXXX`), plan checklist, edited files, recent commands, running background jobs, and `git status`—scoped strictly to the target folder.
3. **Resuming in a New Chat (`resume_context`):** Click **Copy Resume Prompt** on any conversation or checkpoint card and paste it into a fresh chat. VizBridge loads that conversation and activates its attached workspace folder automatically.
4. **Archive & Cross-Instance Restore:** Archiving a conversation—or deleting an instance—moves its conversations, checkpoints, and slimmed unified diffs into **Archived Chats** while cleaning up active snapshot folders. Multi-select any archived items to restore them into another active instance or delete them permanently.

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
- **Bounded undo snapshots & self-cleaning trash:** Active edits save disk-backed rollback snapshots (capped at 32 MB/conversation and 128 MB global). `delete_file` moves normal files to `~/.vizbridge/trash` (auto-pruned after 7 days or 250 MB) while bypassing trash for cache/temp directories and items over 100 MB (explicitly shown in the approval prompt).
- **Always blocked MCP commands:** Disk formatting, host shutdown/reboot/sleep/hibernate (host power controls are strictly manual via the desktop UI or authenticated LAN Mobile dashboard), privilege elevation (`sudo`/`runas`), registry/boot edits, firewall/Defender tampering, piped remote scripts, and encoded shell payloads.
- **Token auth, stealth responses & loopback default:** Local MCP servers bind to `127.0.0.1` by default, require your Bearer token on every MCP endpoint, and return generic `401`/`404` responses without service fingerprinting.
- **Dedicated LAN port isolation:** LAN Mobile Control binds on its own local port (default `3790`, disabled by default) and is never wired to public Cloudflare or Tailscale Funnel endpoints.

---

## CLI & Docker Usage

### Terminal CLI

You can run the terminal CLI directly without the desktop app:

```bash
node bridge.js /path/to/your/project
```

| Option / Env Var | Default | What it does |
| :--- | :--- | :--- |
| `--mode=<default\|auto\|review\|turbo>` | `default` | Sets the command/edit approval mode. |
| `--context-budget <tokens>` / `BRIDGE_CONTEXT_BUDGET` | `512000` | Sets the context meter budget (`0` disables notices). |
| `BRIDGE_BRAND_TITLE` | `VizBridge` | Custom MCP server display name. |
| `BRIDGE_LIST_DIR_MAX_PER_FOLDER` | `25` | Caps entries returned per folder by `list_directory` (`0` = unlimited). |
| `BRIDGE_RELAXED_TOOL_HINTS` | `0` | Set to `1` to relax non-readonly MCP hints for lower-friction chat approvals. |
| `--disable-shell` | off | Disables shell execution tools while keeping file tools active. |

### Docker Sandbox

Run the MCP server inside an isolated, non-root Alpine container with a read-only root filesystem, dropped Linux capabilities, and loopback-only port binding (`127.0.0.1:3000`):

```bash
export BRIDGE_WORKSPACE="/path/to/your/project"
export BRIDGE_TOKEN="$(openssl rand -hex 24)"
docker compose up -d --build
```

The MCP endpoint is then available locally at `http://127.0.0.1:3000/mcp` with `Authorization: Bearer <BRIDGE_TOKEN>`. See [`secure-folder-mcp/README.md`](./secure-folder-mcp/README.md) for standalone server options.

---

## Running Tests

Run the full Node test suite:

```bash
node --test \
  secure-folder-mcp/test_context.js \
  secure-folder-mcp/test_activity.js \
  secure-folder-mcp/test_workspace_intel.js \
  secure-folder-mcp/test_command_policy.js \
  secure-folder-mcp/test_attach_input.js \
  secure-folder-mcp/test_browser_tools.js \
  secure-folder-mcp/test_mcp_hub.js \
  secure-folder-mcp/test_host_binding.js \
  electron/instance-manager.test.js \
  electron/lan-server.test.js \
  cloudflared.test.js \
  tunnel-manager.test.js
```

Additional protocol and Docker checks:

```bash
npm test              # secure-folder-mcp/test_client.js
npm run test:docker   # Docker sandbox checks (requires Docker)
```

---

## Credits & License

VizBridge is a fork of [Manimaran-tech/bridge](https://github.com/Manimaran-tech/bridge). Distributed under the **MIT License** — see `LICENSE` for details.
