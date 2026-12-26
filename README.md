# QMD Vault Search

[![Release](https://img.shields.io/github/v/release/dingzy53/obsidian-qmd)](https://github.com/dingzy53/obsidian-qmd/releases/latest)
[![Downloads](https://img.shields.io/badge/dynamic/json?label=downloads&logo=obsidian&color=7c3aed&query=%24%5B%22qmd-vault-search%22%5D.downloads&url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json)](https://community.obsidian.md/plugins/qmd-vault-search)
[![Obsidian](https://img.shields.io/badge/Obsidian-1.13.0%2B-7c3aed?logo=obsidian)](https://obsidian.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Search your [Obsidian](https://obsidian.md) vault with its own **[QMD](https://github.com/tobi/qmd)** index. No runtime dependencies.

<img src="docs/images/hero.png" alt="Searching the vault" width="1280">

## Features

- Fast hybrid search: keyword and semantic results in one list.
- Deep search with LLM query expansion, on demand.
- A related-notes panel that follows the note you are on.
- The index refreshes at startup and once a day.

## Requirements

- Obsidian 1.13.0 or newer, desktop only. Tested on Linux (Flatpak and native) and macOS; Windows is untested.
- [qmd](https://github.com/tobi/qmd) installed, and an index inside the vault that contains the vault. In the vault folder, run:

  ```sh
  qmd init
  qmd collection add .
  ```

  `qmd init` alone creates an empty index; the plugin then says that it has no collections.

**Models:** qmd downloads its models the first time they are needed, into `~/.cache/qmd/models` (or `$XDG_CACHE_HOME/qmd/models`).

- The first `qmd embed` downloads the embedding model (about 330 MB).
- The first deep search downloads the query model (about 1.3 GB), and the reranker (about 640 MB) if *Rerank deep search* is on. The search box shows the progress, and the search waits for the download instead of timing out. Closing the search does not stop the download.
- To download them ahead of time, use the **Search models** button in the settings, or run `qmd pull` in a terminal.

**qmd installed with a Node version manager** (fnm, nvm, Volta, asdf, mise, nodenv, n or pnpm): the plugin also looks in the manager's default folders. If the status bar still says it can't find qmd, set **Path to qmd** in the settings. On macOS, Obsidian started from the Dock or Finder doesn't get the `PATH` set in your shell profile.

**Windows** supports a native `qmd.exe` or the standard npm package with Node.js on `Path`. For a custom installation, set **Path to qmd** to the packaged `qmd.js` or executable. Native Windows behavior still needs verification.

## Installation

**From the community directory** (recommended)

1. Open **Settings → Community plugins** and turn on community plugins if asked.
2. Select **Browse**, search for **QMD Vault Search**, then select **Install** and **Enable**.

You can also open the plugin's page: [community.obsidian.md/plugins/qmd-vault-search](https://community.obsidian.md/plugins/qmd-vault-search).

**Manually**

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/dingzy53/obsidian-qmd/releases/latest).
2. In **Settings → Community plugins**, select the folder icon next to **Installed plugins**. This opens `<vault>/.obsidian/plugins/`.
3. Create a folder named `qmd-vault-search` there and put the three files in it.
4. Select the reload icon next to **Installed plugins**, then enable **QMD Vault Search**.

**Beta versions:** install [BRAT](https://github.com/TfTHacker/obsidian42-brat) and add `dingzy53/obsidian-qmd`.

**Update or remove:** select **Check for updates** or **Uninstall** in **Settings → Community plugins**.

**Upgrading from the `qmd-search` or `obsidian-qmd` folder:** the plugin ID is now `qmd-vault-search`. Copy `data.json` from the old plugin folder into the new one to keep your settings, then delete the old folder.

## How it works

- **The vault's own index.** The plugin runs `qmd` inside the vault folder, so qmd uses `<vault>/.qmd/index.sqlite` and `<vault>/.qmd/index.yml` (created with `qmd init` and `qmd collection add .`). If that index cannot be found the plugin says so and stops; it never falls back to the global index.
- **A warm server.** While Obsidian is open the plugin keeps one `qmd mcp --http` process running so the embedding model stays loaded. A fused keyword + vector search then takes roughly 0.3–0.7 s instead of 10+ s per search through the CLI. The server stops when the plugin is disabled or Obsidian closes.
- **Scheduled refresh.** About 20 seconds after launch, and once a day after a set hour, the plugin runs `qmd update` and, if anything changed, `qmd embed`. When nothing changed it does nothing else.

## Usage

| Surface | Open with | What it does |
|---|---|---|
| Quick search | command **QMD Vault Search: Search** (assign a hotkey) | Type to search; results update as you type. |
| Vault search panel | ribbon icon ✨ or **Open search panel** | The same search in the right sidebar; results stay while you work. |
| Related notes | **Open related notes** | Notes semantically close to the note you are on. Follows the active note. |
| Selection | **Search selected text** | Sends the selection to the search panel. |

Each result shows the note name, its folder, the matched section and an excerpt taken from the note itself (including math and fenced code).

![Quick search](docs/images/search.gif)

Select **Cancel** during deep search to stop waiting. If a model is downloading, the plugin lets it finish in the background. A stalled background download stops after about two minutes without progress, including when the search timeout is disabled. Other downloads in this plugin instance wait their turn.

**Keys in the search box**

| Key | Action |
|---|---|
| ↑ / ↓ | Move through results (↑ on an empty box recalls the last query) |
| Enter | Open the note at the match and flash it |
| Ctrl/Cmd+Enter | Open in a new tab |
| Ctrl/Cmd+Alt+Enter | Open to the right |
| Shift+Enter | Deep search: rerun with LLM query expansion (typically 15–30 s on CPU; can take several minutes on low-RAM machines — see *Deep search timeout* in settings) |
| Alt+Enter | Insert a link to the result at the cursor |

**Mouse:** click opens, Ctrl-click or middle-click opens a new tab, resting on a row in a sidebar panel shows a page preview (after about 2 s, or at once with Ctrl held), right-click gives a menu, and a row can be dragged into a note to make a link.

**Query syntax:** `"exact phrase"` and `-excluded` work for the keyword half of the search. **Folder filter:** type a folder in the field under the search box.

**Excluding folders:** right-click a folder and choose **Exclude from qmd index**, or use *Excluded folders* in settings. Its notes leave search after a short refresh. Their text stays in the index file until you press **Purge**.

The status bar item **qmd ●** shows the state (green ready, yellow starting or indexing, red problem). Click it to update the index, restart the server or open settings.

## Settings

| Setting | Default | Notes |
|---|---|---|
| Index location | vault root | Folder that contains `.qmd`. The row below it shows the index status. |
| Path to qmd | auto-detect | Both path settings expand a leading `~` to your home folder. |
| Excluded folders | none | Saved as `ignore` rules in `.qmd/index.yml`, so `qmd` run from a terminal follows them too. |
| Refresh at startup | on | |
| Refresh daily | on, 04:00 | First chance after that hour while Obsidian is open. |
| Purge removed notes | button | Runs `qmd cleanup` with the server stopped. Notes you include again are embedded again. |
| Embed changed notes | on | Runs `qmd embed` after an update that changed something. |
| Keep a qmd server running | on | Off = keyword search only. Status, log and port show while it is on. |
| Port | 8421 | The next five are tried if it is taken. |
| Search results | 20 | Up to 40. |
| Related notes shown | 10 | |
| Hover preview delay | 2 s | Sidebar panels. Ctrl/Cmd-hover previews at once. |
| Rerank deep search | off | Minutes without a dedicated GPU. Shows *Rerank candidates* when on. |
| Deep search timeout | 10 min (20 with rerank) | Minutes to wait before stopping a deep search (`0` for no limit). Raise or disable on low-RAM machines where loading the query model takes several minutes. |
| Search models | button | Shows which models are downloaded and what the button will fetch. Downloads use `qmd pull`. **Check for updates** lets QMD check cached versions. Needs a network connection. |

All settings appear in Obsidian's settings search.

## Privacy and security

- The plugin sends searches and related-note excerpts to its own `qmd` server on `localhost`. QMD downloads models from Hugging Face when needed and during `qmd pull`. When models are missing and you choose **Download**, the plugin may send `HEAD` requests to `huggingface.co` for cached models without an ETag. These requests contain no note content.
- The plugin uses Node's `child_process` to launch `qmd` for search, indexing, cleanup, status and model downloads. It passes queries as individual arguments. Under Flatpak it uses `flatpak-spawn --host`. On Windows it starts npm installations via `node.exe` and the packaged JavaScript entry point.
- Lookup checks `PATH`, common system and user install folders, Homebrew, npm and Node version managers. On Unix the plugin can run `which`. It uses `fs` to check executable paths, list installed versions, detect Flatpak, read config and model metadata and write missing ETag files when downloading missing models.
- The plugin remembers the process ID, port and project directory of a managed server. For orphan cleanup it checks the recorded process using `/proc/<pid>/cmdline` on Linux, `ps` on macOS or a local PowerShell `Get-CimInstance` query on Windows. Windows uses `taskkill /T` to stop the process tree. The plugin never adopts another running server.
- Changing an exclusion edits the `ignore` list in `.qmd/index.yml`. The plugin stages changes beside the original file. QMD reads and updates the index in the configured project folder, which can be outside the vault.
- Note content is read through Obsidian's vault API. **Copy link** and **Insert link** with no editable note use the clipboard. The plugin never reads the clipboard.
- No telemetry, ads, accounts or payments.

## Limitations

- Keep a backup of models before running `qmd pull` offline. Some QMD versions may remove a cached model if its version check fails.
- Avoid editing `index.yml` simultaneously in multiple applications. The plugin checks for changes before replacing the file but does not share QMD's SQLite write lock.

- `.qmd/index.sqlite` changes whenever the index is refreshed after notes changed. While the server runs, the newest writes sit in `index.sqlite-wal` and are folded into `index.sqlite` when the server stops or restarts.
- A fused search draws on the top 20 keyword and top 20 semantic hits. With a folder filter the plugin tops the list up with a wider keyword search.
- Reranking and query expansion are CPU-bound LLM work; only fast search is instant.
- Until you purge, the vectors of excluded notes still take up places among the nearest matches, so semantic results can be thinner. Including a folder again before a purge needs no re-embedding.

## Development

```bash
npm install
npm run dev      # watch build
npm run build    # type-check and bundle to main.js
npm run lint     # the same eslint-plugin-obsidianmd rules the community-plugin review runs
npm run lint:review
npm test
npm run test:e2e:fast
QMD_PLUGIN_DIR=<vault>/.obsidian/plugins/qmd-vault-search npm run deploy   # build and copy into a vault
```

Then reload the plugin: `obsidian plugin:reload id=qmd-vault-search`. See [AGENTS.md](AGENTS.md) for design notes.

### Releasing

```bash
npm version patch   # bumps package.json, manifest.json and versions.json, commits and tags (no "v" prefix, see .npmrc)
git push --follow-tags
```

The tag triggers the Release workflow. It lints, tests and builds, then attaches `main.js`, `manifest.json` and `styles.css` to a GitHub release. Never upload a `main.js` you built locally: the community directory rebuilds the tagged source with `npm run build` and checks that the result matches the release.

**Community directory.** The plugin is submitted once at [community.obsidian.md](https://community.obsidian.md), from the plugin's page there. Before tagging, run **Review branch** on `main` to preview the automated review (manifest, release assets, source code, build verification). After the first submission, every new GitHub release is picked up automatically, or straight away with **Request review**.

## License

[MIT](LICENSE) © 2026 Ding Zheng Yuan
