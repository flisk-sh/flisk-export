import { chmodSync, statSync } from "node:fs";

const cli = new URL("../dist/cli.js", import.meta.url);
const currentMode = statSync(cli).mode & 0o7777;
const executeBits = 0o111 & ~process.umask();
chmodSync(cli, currentMode | executeBits);
