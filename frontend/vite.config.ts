import vinext from 'vinext';
import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { configureToolEnvironment } from '../scripts/tool-environment.mjs';
import { localChatGPT } from '../scripts/local/plan-plugin.mjs';

const frontendRoot = fileURLToPath(new URL('.', import.meta.url));
const workspaceRoot = path.resolve(frontendRoot, '..');
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === 'seatbelt';

export default defineConfig(({ command }) => {
  configureToolEnvironment(workspaceRoot);
  const lan = command === 'serve' && process.env.SEOLGYE_LAN_ENABLED === '1' ? {
    host: process.env.SEOLGYE_LAN_HOST!, netmask: process.env.SEOLGYE_LAN_NETMASK!, accessCode: process.env.SEOLGYE_LAN_CODE!,
  } : undefined;
  return {
    root: frontendRoot,
    resolve: { alias: { '@': frontendRoot } },
    server: {
      host: '127.0.0.1', port: 5173, strictPort: true, cors: false,
      ...(lan ? { hmr: false } : {}),
      fs: {
        allow: [frontendRoot, path.join(workspaceRoot, 'node_modules')],
        deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/.git/**', '**/.local-chatgpt/**', '**/.local-backend/**', '**/.venv/**', '**/backend/**', '**/legacy/**', '**/.wrangler/**'],
      },
      ...(isCodexSeatbeltSandbox ? { watch: { useFsEvents: false, usePolling: true } } : {}),
    },
    plugins: [
      ...(command === 'serve' ? [localChatGPT({
        secret: randomBytes(32).toString('base64url'), port: 5173,
        directory: path.join(workspaceRoot, '.local-chatgpt'), lan,
      })] : []),
      vinext(),
    ],
  };
});
