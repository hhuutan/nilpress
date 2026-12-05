declare namespace Cloudflare {
  interface Env {
    DB: D1Database
    MEDIA: R2Bucket
    FORM_FILES: R2Bucket
    INDEXNOW_KEY: string
    TELEGRAM_BOT_TOKEN: string
    TELEGRAM_CHAT_ID: string
  }
}
