/** Fails on names nobody uses. The generated contract bindings import more than they need, so they are left out. */

import { spawnSync } from "node:child_process";

const args = ["node_modules/typescript/bin/tsc", "--noEmit", "--noUnusedLocals", "--noUnusedParameters", "--pretty", "false"];
const { stdout, status } = spawnSync(process.execPath, args, { encoding: "utf8" });
const found = stdout.split(/\r?\n/).filter((line) => line && !/^src\/(contracts|(app|app\/drill|sandbox)\/bindings)\//.test(line));
if (found.length > 0) {
  console.error(found.join("\n"));
  process.exit(1);
}
if (status !== 0 && !stdout) throw new Error("tsc did not run");
