/**
 * The forms script (`ctx.form(name).script`, built as the asset `nilpress/forms.js`), plain
 * ES2020. For each `form[data-nilpress-form]` it shows the elements marked
 * `data-nilpress-files` (file inputs a page hides for visitors without JavaScript). On submit
 * with chosen files, it asks `<action>/uploads` for a ticket, PUTs each file to its URL, then
 * posts the other fields as JSON with `_attachments: <ticket>`, and follows the answer's
 * `redirect` or replaces the form with `data-nilpress-sent` (default "Sent. Thank you!").
 * Without chosen files, or when another listener already cancelled the submit, it does nothing
 * and the browser posts the form itself. A failure re-enables the submit button, shows
 * `data-nilpress-error` (default: the server's message) in a `role="alert"` element, and
 * fires `nilpress:error` on the form.
 *
 * A retry keeps the ticket and the files already sent while the chosen files are the same and
 * the ticket is usable: the Turnstile token was spent on that ticket, and only the fields are
 * posted again (after a 422, say). A new file choice, a ticket the server refused (403) or one
 * about to expire drops it, and resets the Turnstile widget so the next ticket gets a new token.
 */
export const FORMS_CLIENT_SOURCE = `;(() => {
  const HEADERS = { 'content-type': 'application/json', accept: 'application/json' }
  const answer = async (res) => {
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw { status: res.status, body }
    return body
  }
  const post = (url, body) =>
    fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) }).then(answer)
  const resetTurnstile = () => {
    try {
      if (window.turnstile) window.turnstile.reset()
    } catch {}
  }

  for (const form of document.querySelectorAll('form[data-nilpress-form]')) {
    for (const el of form.querySelectorAll('[data-nilpress-files]')) el.hidden = false
    // The ticket of the chosen files: { ticket, urls, sent, until }.
    let kept = null
    const drop = () => {
      if (kept) resetTurnstile()
      kept = null
    }
    form.addEventListener('change', (event) => {
      if (event.target.type === 'file') drop()
    })
    form.addEventListener('submit', async (event) => {
      if (event.defaultPrevented) return
      const files = []
      for (const input of form.querySelectorAll('input[type=file][name]')) {
        for (const file of input.files || []) files.push({ field: input.name, file })
      }
      if (files.length === 0) return
      event.preventDefault()
      if (kept && Date.now() > kept.until) drop()
      const button = form.querySelector('[type=submit]')
      if (button) button.disabled = true
      try {
        const fields = {}
        for (const [key, value] of new FormData(form)) {
          if (typeof value === 'string' && !(key in fields)) fields[key] = value
        }
        const action = form.getAttribute('action')
        if (!kept) {
          const until = Date.now() + 14 * 60 * 1000
          const ticket = await post(action + '/uploads', {
            files: files.map((f) => ({ field: f.field, filename: f.file.name, size: f.file.size })),
            turnstileToken: fields['cf-turnstile-response'],
          }).catch((err) => {
            resetTurnstile()
            throw err
          })
          kept = { ticket: ticket.ticket, urls: ticket.files.map((t) => t.url), sent: false, until }
        }
        if (!kept.sent) {
          const { ticket, urls } = kept
          await Promise.all(
            urls.map((url, i) =>
              fetch(url, {
                method: 'PUT',
                headers: { 'x-nilpress-ticket': ticket },
                body: files[i].file,
              }).then(answer),
            ),
          )
          kept.sent = true
        }
        const sent = await post(action, { ...fields, _attachments: kept.ticket })
        kept = null
        if (sent.redirect) {
          location.assign(sent.redirect)
          return
        }
        const done = document.createElement('p')
        done.setAttribute('role', 'status')
        done.textContent = form.dataset.nilpressSent || 'Sent. Thank you!'
        form.replaceWith(done)
      } catch (err) {
        if (err && err.status === 403) drop()
        if (button) button.disabled = false
        let alert = form.querySelector('[data-nilpress-alert]')
        if (!alert) {
          alert = document.createElement('p')
          alert.setAttribute('role', 'alert')
          alert.setAttribute('data-nilpress-alert', '')
          form.append(alert)
        }
        const message = err && err.body && err.body.error && err.body.error.message
        alert.textContent = form.dataset.nilpressError || message || String(err)
        form.dispatchEvent(new Event('nilpress:error'))
      }
    })
  }
})()
`
