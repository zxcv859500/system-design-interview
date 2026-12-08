import vinext from "vinext";
import { defineConfig } from "vite";
import path from "node:path";
import { randomBytes } from 'node:crypto';
import hostingConfig from "./.openai/hosting.json";
import { readExecutionProfile } from "./scripts/execution-profile.mjs";
import { configureToolEnvironment } from "./scripts/tool-environment.mjs";
import { sites } from "./scripts/vite/sites-vite-plugin";
import { connectorPreview } from "./scripts/vite/connector-preview-plugin.mjs";
import { localChatGPT } from './scripts/local/plan-plugin.mjs';

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

const { d1, r2 } = hostingConfig;

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";
const managedLinux = readExecutionProfile() === "managed-linux";

const localBindingConfig = {
  main: "./worker/index.ts",
  compatibility_flags: ["nodejs_compat"],
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: "site-creator-d1",
          database_id: SITE_CREATOR_PLACEHOLDER_DATABASE_ID,
        },
      ]
    : [],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: "site-creator-r2",
        },
      ]
    : [],
};

export default defineConfig(async ({ command }) => {
  configureToolEnvironment(process.cwd());
  const localPlan = command === 'serve' && !managedLinux;
  const bridgeSecret = localPlan ? randomBytes(32).toString('base64url') : '';
  const lan = localPlan && process.env.SEOLGYE_LAN_ENABLED === '1' ? {
    host: process.env.SEOLGYE_LAN_HOST!, netmask: process.env.SEOLGYE_LAN_NETMASK!, accessCode: process.env.SEOLGYE_LAN_CODE!,
  } : undefined;

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");

  return {
    server: {
      ...(lan ? { hmr: false } : {}),
      cors: false,
      fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.local-chatgpt/**', '**/.local-backend/**', '**/.venv/**', '**/backend/**', '**/.wrangler/**'] },
      ...(managedLinux
        ? { host: "0.0.0.0", allowedHosts: ["terminal.local"] }
        : { host: '127.0.0.1', port: 5173, strictPort: true }),
      ...(isCodexSeatbeltSandbox
        ? { watch: { useFsEvents: false, usePolling: true } }
        : {}),
    },
    plugins: [
      ...(localPlan ? [localChatGPT({ secret: bridgeSecret, port: 5173, directory: path.resolve(process.cwd(), '.local-chatgpt'), lan })] : []),
      vinext(),
      sites({ mockAuth: false }),
      connectorPreview(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        inspectorPort: false,
        config: {
          ...localBindingConfig,
          ...(command === "serve"
            ? {
                vars: {
                  OPENAI_API_KEY: '',
                  ...(localPlan ? {
                    LOCAL_AI_BASE_URL: 'http://127.0.0.1:5173/__local-ai/v1',
                    LOCAL_AI_BRIDGE_SECRET: bridgeSecret,
                  } : {}),
                },
                services: [
                  {
                    binding: "CONNECTORS",
                    service: "sites-connector-preview",
                    entrypoint: "ConnectorPreview",
                  },
                ],
              }
            : {}),
        },
        ...(command === "serve"
          ? {
              auxiliaryWorkers: [
                {
                  config: {
                    name: "sites-connector-preview",
                    main: "./scripts/connector-preview/worker.mjs",
                    compatibility_date: "2026-05-15",
                  },
                },
              ],
            }
          : {}),
      }),
    ],
  };
});
