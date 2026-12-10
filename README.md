<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/title-dark.svg"><img src=".github/assets/title-light.svg" alt="Ardi" width="112" height="40"></picture></p>

<p align="center"><strong>Pi, in your Ardia's side panel.</strong></p>

<p align="center">A chat panel for the <a href="https://github.com/mantrakp04/ardia">Ardia</a> browser that runs your local <a href="https://github.com/earendil-works/pi">Pi</a> coding agent.<br>Ask about the page you're on, sort out your tabs, or have Pi click, type and read its way through the web.</p>

<p align="center"><a href="#quick-start">Quick start</a> · <a href="#make-it-yours">Make it yours</a> · <a href="#contributing">Contributing</a> · <a href="LICENSE">MIT</a></p>

<p align="center"><img src=".github/assets/screenshot.webp" alt="Ardi in Ardia's side panel, drafting posts about the page the user is on"></p>

<br>

## Features

- **Now supports Chrome.** The same Ardi panel, in the Chrome you already use. Works with your existing tabs and signed-in accounts. [Get started →](#chrome-support)
- **Works across your tabs.** Ardi can list, read and open tabs, look at the images on them, and run anything else through `ardia exec`.
- **Userscripts.** Ask Ardi to change how a site looks or behaves on every visit: it writes a userscript, tests it on the real page and installs it once you're happy.
- **Runs Ardia itself.** Ask Ardi to split a pane, merge windows or switch to dark mode; to change a setting, shortcut or theme for good; to find something in your recent history; or to set up a hook that runs whenever a site opens. Ardia only.
- **Mention tabs with @.** Type `@` to pick an open tab; it goes into your message as a chip, and Pi reads it.
- **Slash commands.** Type `/` to start a new chat (`/new`), free up context (`/compact`), or run one of your skills from `~/.ardi/.agents/skills/`.

## How it works

```
Ardia:  side panel ⇄ background worker ⇄ Ardi's Ardia plugin ⇄ bridge (node) ⇄ pi --mode rpc
Chrome: side panel ⇄ background worker ⇄ native messaging    ⇄ bridge (node) ⇄ pi --mode rpc
```

Extensions can't start local programs, so a small bridge runs Pi and streams its events back. In Ardia, Ardi is a plugin: it bundles the extension and runs the bridge, and keeps the chat list, settings and scheduled jobs. In Chrome, the browser runs the bridge as a native host. Pi's session files under `~/.pi/agent/sessions` are the record of each chat. One build puts all of it in `dist/ardia/`: the plugin, its extension in `ext/`, the bridge and Pi's setup. Chrome gets its own copy in `dist/chrome/`.

## Quick start

You need Pi and the Node.js it runs on (22.19 or newer) on macOS or Linux; the Chrome version also runs on Windows. Building from source also needs [Bun](https://bun.sh). In Ardia, turn on **Settings → Advanced → Command Line → Let the ardia command control Ardia**.

### Download a release

Download `ardi-ardia-<version>.zip` from [Releases](https://github.com/YishenTu/ardi/releases), extract it, and open a terminal in the extracted folder:

```sh
node install-host.mjs ardia
```

The installer puts Ardi in Ardia's plugins folder (`~/.config/ardia/plugins/ardi`). In Ardia, open **Settings → Plugins**, turn on Ardi and allow what it asks for (Subprocesses and Chrome Extensions), then open Ardi from the extensions menu. If you loaded Ardi as an unpacked extension before, remove it first; turning it off isn't enough. You can delete the download afterwards. To upgrade, run the installer from the new release.

### Build from source

```sh
git clone https://github.com/YishenTu/ardi.git
cd ardi
bun install
bun run ardia
```

`bun run ardia` builds Ardi and installs it in Ardia's plugins folder; run it again after each change, and Ardia reloads Ardi on its own. Turn on Ardi in Ardia's **Settings → Plugins** as above.

## Make it yours

| What | Where |
| --- | --- |
| **Prompt** | `src/agent/system-prompt.md` is Pi's entire system prompt. |
| **Tools** | Ardia tools are in `src/targets/ardia/agent/extension/`; Chrome tools are in `src/targets/chrome/agent/extension/`. |
| **Your instructions** | Write them in `~/.ardi/AGENTS.md`; they apply from your next new chat. |
| **Skills** | Drop them in `~/.ardi/.agents/skills/`; they show up in your next new chat. |
| **Which Pi** | Set the Pi CLI path in Settings (the sliders button); leave it empty to use the Pi the installer found. |

After editing the prompt or tools, run `bun run ardia` (for Chrome, `bun run build`, then reload the extension).

## Chrome support

Download and extract `ardi-chrome-<version>.zip` from [Releases](https://github.com/YishenTu/ardi/releases), then run `node install-host.mjs chrome` inside it. Requires Node and Pi, as above.

Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the folder printed by the installer. For a source build, run `bun run build` and `bun run host:install chrome`, and load `dist/chrome/` instead.

For Ardi to install userscripts, open Ardi's **Details** in `chrome://extensions` and turn on **Allow User Scripts**.

## Contributing

Contributor and agent guidelines are in [`AGENTS.md`](AGENTS.md).

## License

[MIT](LICENSE)
