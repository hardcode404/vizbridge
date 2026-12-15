# Secure Folder MCP Server (`secure-folder-mcp`)

The sandboxed Model Context Protocol (MCP) server powering **VizBridge**. It can be managed automatically by the VizBridge desktop app or run standalone over **stdio** or **Streamable HTTP / SSE**.

---

## Security Guarantees

1. **Strict Folder Sandboxing:** Every path is resolved against your attached workspace root(s). Traversal outside the workspace (e.g., `../../Windows`, `/etc/passwd`, or drive roots) is rejected.
2. **Symlink Escape Protection:** Symlinks pointing outside the allowed workspace are resolved with `realpath` and blocked before access.
3. **Sensitive File Shielding:** Files like `.env`, `.env.*`, `*.pem`, `*.key`, and `id_rsa` are protected by default (override with `--allow-env`).
4. **Safe Deletions & Self-Cleaning Trash:** `delete_file` moves normal files to `~/.vizbridge/trash` (auto-pruned after 7 days or 250 MB) while bypassing trash for cache/temp folders (`.qa-profile`, `_edge_*`, `node_modules`, etc.) and items over 100 MB.
5. **Always-Blocked Shell Commands:** Destructive disk commands, host power commands (`sleep`, `hibernate`, `shutdown`), privilege escalation, piped remote scripts, and encoded shell payloads are blocked.

---

## Included Tools

| Category | Tools |
| :--- | :--- |
| **Files & Search** | `list_directory`, `read_file`, `read_files`, `write_file`, `write_files`, `edit_file` (plus `read`/`write`/`edit`/`str_replace_editor` aliases), `revert_file`, `delete_file` (`recursive: true` for folders), `search_files`, `get_file_info` |
| **Shell & Background Jobs** | `execute_command`, `bash`, `pwsh`, `manage_background_job` / `jobs` |
| **Git & Diagnostics** | `git_status`, `git_diff`, `inspect_dependencies`, `check_diagnostics` |
| **Memory, Workspaces & Skills** | `compact_context`, `resume_context`, `start_conversation`, `list_workspaces`, `select_project_folder`, `get_current_project`, `read_skill`, `manage_plan` / `plan_mode` |
| **Browser, Images & Docs** | `browser_navigate`, `browser_screenshot`, `browser_interact`, `read_image`, `fetch_web_documentation` |

---

## Standalone Usage

### Stdio Mode (Claude Desktop, Cherry Studio, Goose, etc.)

Add to your MCP client configuration (replace paths with your local clone and project directory):

```json
{
  "mcpServers": {
    "vizbridge": {
      "command": "node",
      "args": [
        "/path/to/vizbridge/secure-folder-mcp/server.js",
        "/path/to/your/project"
      ]
    }
  }
}
```

### HTTP / Streamable MCP Mode

```bash
node server.js "/path/to/your/project" --http 3000 --token "your-strong-secret"
```

Expose over HTTPS with Cloudflare Tunnel or Tailscale Funnel, or run in the hardened non-root container documented under [Docker Sandbox](../README.md#docker-sandbox).

---

## Command-Line Options

```bash
node server.js [folder_path] [options]
```

- `folder_path`: Directory to sandbox the client to (defaults to current working directory).
- `--http <port>`: Run as an HTTP/Streamable MCP server on the given port, bound to `127.0.0.1` by default. Set `BRIDGE_HOST` to override the bind interface (for example, `0.0.0.0` inside Docker).
- `--token <secret>`: Bearer token required on HTTP endpoints (auto-generated if omitted).
- `--read-only`: Disables `write_file`, `edit_file`, and `delete_file`.
- `--allow-env`: Permits access to `.env` files (shielded by default).
- `--disable-shell`: Disables shell execution tools (`bash`, `pwsh`, `execute_command`, background jobs).
- `--no-auth`: Explicitly disables HTTP authentication (for isolated local testing only).

---

## Verification & Testing

Run the standalone protocol and security smoke suite:

```bash
node test_client.js
```

Run the unit and integration tests for context isolation, activity tracking, workspace intel/storage hygiene, command policy, browser tools, MCP hub, and host binding:

```bash
node --test test_context.js test_activity.js test_workspace_intel.js test_command_policy.js test_attach_input.js test_browser_tools.js test_mcp_hub.js test_host_binding.js
```
