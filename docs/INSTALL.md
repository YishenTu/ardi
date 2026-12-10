# Install Ardi

Requires Node.js 22.19 or newer and the Pi coding agent; Pi needs that Node too, and its pi.dev installer may provide it. Check that `pi --version` works in your terminal. The Chrome version runs on macOS, Linux and Windows; on Windows, Pi runs commands in PowerShell, so Git Bash isn't needed. The Ardia version runs on macOS and Linux and also needs its `ardia` CLI for browser control.

1. Extract the download for your browser and open a terminal (PowerShell on Windows) in that folder.
2. Run the matching command. If `node` isn't on your PATH, use the full path to the Node that runs Pi:

   ```sh
   node install-host.mjs ardia
   # For the Chrome download instead:
   node install-host.mjs chrome
   ```

3. In Ardia, the installer adds Ardi to Ardia's plugins: open **Settings → Plugins**, turn on Ardi, and allow Subprocesses and Chrome Extensions. If you loaded Ardi as an unpacked extension before, remove it first; turning it off isn't enough. In Chrome, select the folder printed by the installer: open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**.
4. Open Ardi from the extensions menu.

To upgrade, run the installer from the new download (in Chrome, then reload the extension). You can delete the extracted download after installation.
