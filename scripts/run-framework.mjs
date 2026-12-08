import { fileURLToPath } from "node:url";

const [command, ...args] = process.argv.slice(2);
if (!["dev", "build"].includes(command)) throw new Error("Expected dev or build.");
// Problem catalogs are served by FastAPI from its database; no seeds are bundled here.
process.chdir(fileURLToPath(new URL('../frontend/', import.meta.url)));

// Import in this process so the preview owner retains its PID and signals.
const cli = new URL('../node_modules/vinext/dist/cli.js', import.meta.url);
process.argv = [process.execPath, fileURLToPath(cli), command,
  ...(command === 'dev' ? ['--port', '5173'] : []), ...args];
await import(cli.href);
