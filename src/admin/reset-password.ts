// `node dist/admin/reset-password.js`: forget the admin password. The next
// start prints a new setup code, and the mail servers stay as they are.

import fs from "node:fs";
import path from "node:path";
import { SettingsFile } from "./settings.js";

try {
  const settings = new SettingsFile(process.env.DATA_DIR ?? path.join(process.cwd(), "data"));
  if (!settings.get().adminPassword) {
    fs.writeSync(1, "No admin password is set. Restart the proxy for a setup code in its log.\n");
  } else {
    settings.update(() => ({ adminPassword: undefined }));
    fs.writeSync(1, "The admin password is removed. Restart the proxy and use the setup code from its log to set a new one.\n");
  }
} catch (e) {
  fs.writeSync(2, `legacy-proxy: ${(e as Error).message}\n`);
  process.exit(1);
}
