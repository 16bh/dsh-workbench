# Workbench · dsh-workbench

A DeepSeek Harness plugin that gathers your TAPD stories and bugs, GitLab merge requests and GitHub pull requests, issues and discussions into one panel in the left sidebar — one tab per platform, with search, filters and common MR actions.

![GitLab workbench in the Maid Atelier dark theme](assets/overview.png)

## What it does

- **Platform tabs**: TAPD splits into stories and bugs; GitLab into "My MRs" and "Waiting for my review"; GitHub splits into PRs, issues and discussions, grouped by repository with a flat-list toggle.
- **Search and filters**: search by title, project or number, combined with type and status filters. GitHub and GitLab default to open items, drafts included.
- **Actions**: for GitLab MRs, toggle draft/ready, close, or approve. With the Forge bundle enabled, click an MR title to open its diff in the current session in full-screen mode with test files hidden by default. You can post inline review comments there.
- **Settings**: platform order, sub-tab order and connection values, stored in the DSH host credential store.
- **Theme** follows the active DSH light or dark palette and uses dark colors if the host provides no palette.

| Platform | Reads | Authentication |
| --- | --- | --- |
| TAPD | Stories I own, bugs assigned to me | TAPD MCP or the official API |
| GitLab | MRs I created, MRs awaiting my review, plus draft/close/approve | local `glab` |
| GitHub | Unmerged PRs, issues and discussions I created | local `gh` |

![GitHub grouped by project](assets/github-grouped.png)

## Install

Install the tarball attached to the latest release (the asset name carries no version, so updates resolve automatically):

```bash
dsh plugin add https://github.com/16bh/dsh-workbench/releases/latest/download/dsh-workbench.tgz
```

Or install straight from source:

```bash
dsh plugin add github:16bh/dsh-workbench
```

Add `--profile desktop` for the desktop profile. Restart DSH and "Workbench" appears in the left sidebar.

## Configure

Open "Workbench → Settings" and fill in each platform, then hit "Test and save":

- **GitHub**: `github.com`, or an Enterprise host you already logged in to with `gh auth login`.
- **GitLab**: log in with `glab auth login --hostname gitlab.example.com`, then enter the same host.
- **TAPD**: reuses a configured TAPD MCP server (reading `TAPD_ACCESS_TOKEN` from DSH credentials). If no server exists it registers the public read-only TAPD MCP, and falls back to the official TAPD API when MCP queries fail. Workspace IDs and your TAPD nickname are required.

Drag platform tabs or sub-tabs on the workbench to reorder them and save on drop. The settings page also supports reordering. Opening a platform selects its first sub-tab.

![Settings](assets/settings.png)

## Permissions and data

- The TAPD and GitHub connectors are read-only. GitLab reads plus exactly three mutations — toggle draft, close, approve — each re-checking the MR head SHA first.
- Connection values are stored in the DSH host credential store. The credentials themselves stay with the MCP server, `glab` and `gh`; the plugin never stores them.
- The HTTP route only accepts owner-principal requests from the local host and requires a custom header, so cross-site forms or images cannot trigger it.

## Requirements

- DeepSeek Harness `0.2.2-rc.5` or newer.
- Optional: `glab` (GitLab), `gh` (GitHub).

## Development

`client.js` is the browser-side source, loaded directly by the DSH host — there is no build step; restart DSH after editing. The host entry point is `index.js`, and the three connectors live in `connectors/`. Platform details: [docs/DETAIL.md](docs/DETAIL.md), [docs/TAPD.md](docs/TAPD.md), [docs/GITLAB.md](docs/GITLAB.md), [docs/GITHUB.md](docs/GITHUB.md).

## License

MIT
