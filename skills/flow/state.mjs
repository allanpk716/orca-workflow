import os from "node:os";
import path from "node:path";

export function flowStateDir() {
  const home = process.env.HOME || os.userInfo().homedir;
  const stateHome = process.env.XDG_STATE_HOME || path.join(home, ".local/state");
  return path.join(stateHome, "orca-workflow");
}
