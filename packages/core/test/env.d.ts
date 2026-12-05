declare namespace Cloudflare {
  interface Env {
    DB: D1Database
    DB_AUX: D1Database
    MEDIA: R2Bucket
    FORM_FILES: R2Bucket
  }
}
