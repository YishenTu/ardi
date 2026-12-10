// Ardi's Ardia plugin entry. Ardia runs it, installs the extension in `ext/`
// into each profile, and connects the two.
import { disconnected, message, reply, send } from "ardia/extensions";
import { closeStdin, exit, kill, output, spawn, write } from "ardia/process";
import { get, set } from "ardia/storage";

import { startHost } from "./host";

startHost(
  {
    extensions: { message, disconnected, send, reply },
    process: { spawn, write, closeStdin, kill, output, exit },
    storage: { get, set },
  },
  // The launcher the installer writes (pinned node and pi). A plugin may only
  // set a working directory inside Ardia's folders, so a shell finds it.
  { command: "/bin/sh", args: ["-c", 'exec "$HOME/.ardi/runtime/ardia/launch.sh"'] },
);
