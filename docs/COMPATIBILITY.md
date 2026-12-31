# Tested versions

"Supported" here means a version that was run. Anything not listed is untested.

## DeepSeek Harness

| dsh | Test suite | Live run | Environment | Checked |
| --- | --- | --- | --- | --- |
| `0.4.1-alpha.1` | Passes: 314 tests, typecheck, lint, resource replay | Not run | Linux, Node 24.24.0 | 2026-12-31 |
| `0.4.0-rc.2` | Passes: 314 tests, typecheck, lint, resource replay | Released 0.19.3 installs into the `web` profile, both components show Running, a project skill is listed, `find_skills` and `open_skill` are registered, the settings card renders. No tool was called. | Linux, Node 24.24.0 | 2026-12-30 |
| `0.4.0-rc.1` | Not run | 0.19.3: web boots, the settings card saves, `find_skills` and `open_skill` run in a headless task against a stand-in model | Linux | 2026-12-28 |
| `0.3.0-rc.5` | Not run | Settings card (0.19.2), `web` profile | Linux | 2026-12-27 |
| `0.2.x` | Not run | Not tried | | |
| `0.1.5-rc.2` | Passes in CI (the pinned development dependency) | Not repeated for this table | Linux and macOS with Node 22 and 24, Windows with Node 22 | 2026-12-29 (`fd65c00`) |
| `0.1.5-rc.1` | Listed in `dshReleases` since 0.3.2, not re-run for this table | Not repeated for this table | | |

The `0.4.1-alpha.1` run used this repository's sources in the same way. The `0.4.0-rc.2` suite run used this repository's sources, not the 0.19.3
archive, with the `@deepseek-ai` development dependencies moved to that release
and the other dependencies resolved fresh, without the lockfile. CI does not
repeat it. The desktop app, Windows and macOS were not tried on dsh 0.3 or 0.4.

## MCP clients

CI installs the packed archive and drives `dsh-skills-anywhere mcp` over stdio:
discovery, load and resource change rejection.

| Client | Protocol | Environment |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` 1.32.0 | Legacy initialize | Linux and macOS, Node 22 and 24 |
| `@modelcontextprotocol/client` 2.3.0 | `2026-07-28` | Linux and macOS, Node 22 and 24 |

Windows CI runs the test suite but skips this installed-archive check. Branded
MCP applications such as Claude Code, Cursor or Codex are untested here. Earlier
SDK combinations are in [MCP compatibility](MCP-COMPATIBILITY.md).
