// `node dist/admin/reset-password.js`: forget the admin password. The next
// start prints a new setup code, and the mail servers stay as they are.

import fs from "node:fs";
import path from "node:path";
import { SettingsFile } from "./settings.js";

try {
  const settings = new SettingsFile(process.env.DATA_DIR ?? path.join(process.cwd(), "data"));
  const missing = !fs.existsSync(settings.file);
  const removed = settings.forgetPassword();
  // Time for a running proxy to write its mail servers again, before anyone restarts it.
  if (missing) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);
  fs.writeSync(
    1,
    removed
      ? "The admin password is removed. Restart the proxy and use the setup code from its log to set a new one.\n"
      : missing
        ? "The settings file was missing. If the proxy is running, it has forgotten the password and written its mail servers to the file again. Restart it and use the setup code from its log to set a new password.\n"
        : "No admin password is set. Restart the proxy for a setup code in its log.\n",
  );
} catch (e) {
  fs.writeSync(2, `legacy-proxy: ${(e as Error).message}\n`);
  process.exit(1);
}
