declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    BUCKET?: R2Bucket;
    OPENAI_API_KEY?: string;
    LOCAL_AI_BASE_URL?: string;
    LOCAL_AI_BRIDGE_SECRET?: string;
  }
}
