import type { RenderContext } from '@nilpress/core'

const SERVICES = ['kitchen', 'bathroom', 'whole-home', 'other']
const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js'

/**
 * The quote request form. It posts urlencoded: text fields only. Photos go through the forms
 * script (`form.script`), which uploads them and then sends the form; without JavaScript the
 * photo input stays hidden and `<noscript>` explains why. The Turnstile widget renders only
 * when both Turnstile keys are set (`turnstileSiteKey` non-null). `forms.js` (added by the
 * route, so only this page loads it) shrinks photos in the browser first.
 */
export function QuoteForm({ ctx }: { ctx: RenderContext }) {
  const form = ctx.form('quote-request')
  const photos = form.attachments.find((a) => a.field === 'photos')
  return (
    <form
      class="quote"
      method="post"
      action={form.action}
      enctype="application/x-www-form-urlencoded"
      data-nilpress-form=""
      data-nilpress-sent={ctx.t('form.sent')}
      data-nilpress-error={ctx.t('photos_failed')}
      data-files-label={ctx.t('files_selected')}
      data-files-max={String(photos?.max ?? 3)}
      data-files-max-message={ctx.t('files_too_many')}
      data-sending={ctx.t('sending')}
    >
      <p>
        <label for="q-name">{ctx.t('field_name')}</label>
        <input id="q-name" name="name" type="text" autocomplete="name" required />
      </p>
      <p>
        <label for="q-phone">{ctx.t('field_phone')}</label>
        <input id="q-phone" name="phone" type="tel" autocomplete="tel" required />
      </p>
      <p>
        <label for="q-service">{ctx.t('field_service')}</label>
        <select id="q-service" name="service">
          <option value="">{ctx.t('choose')}</option>
          {SERVICES.map((s) => (
            <option value={s}>{ctx.t(`service_${s}`)}</option>
          ))}
        </select>
      </p>
      <p>
        <label for="q-message">{ctx.t('field_message')}</label>
        <textarea id="q-message" name="message" rows={5} />
      </p>
      {photos !== undefined ? (
        <>
          <p data-nilpress-files="" hidden>
            <label for="q-photos">{ctx.t('field_photos')}</label>
            <input
              id="q-photos"
              name={photos.field}
              type="file"
              accept={photos.accept.join(',')}
              multiple
              aria-describedby="q-photos-help"
            />
            <span id="q-photos-help" class="help">
              {ctx.t('field_photos_help')}
            </span>
            <output class="files" for="q-photos" aria-live="polite" />
          </p>
          <noscript>
            <p class="help">{ctx.t('photos_need_js')}</p>
          </noscript>
        </>
      ) : null}
      <p class="hp" aria-hidden="true">
        <input type="text" name={form.honeypot} tabindex={-1} autocomplete="off" />
      </p>
      {form.turnstileSiteKey !== null ? (
        <>
          <div class="cf-turnstile" data-sitekey={form.turnstileSiteKey} />
          <script src={TURNSTILE_SCRIPT} async defer />
        </>
      ) : null}
      <p>
        <button type="submit">{ctx.t('submit')}</button>
      </p>
      {form.script !== null ? <script src={form.script} defer /> : null}
    </form>
  )
}
