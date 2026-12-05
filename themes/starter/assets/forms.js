/*
 * Progressive enhancement for the quote form, next to the forms script that uploads the photos
 * (without JavaScript the form posts its text fields only). Photos are shrunk in the browser
 * to at most 1920 px (JPEG or WebP) before upload, the number of chosen photos is shown, and a
 * second submit is blocked until the forms script reports a failure (`nilpress:error`).
 */
;(() => {
  const MAX_SIDE = 1920
  const QUALITY = 0.82
  const form = document.querySelector('form.quote')
  if (!form) return
  const input = form.querySelector('input[type=file]')
  const output = form.querySelector('output.files')
  const button = form.querySelector('button[type=submit]')
  const maxFiles = Number(form.dataset.filesMax || '3')
  const label = button ? button.textContent : ''
  let submitting = false
  let working = 0

  function canvasToBlob(canvas, type) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, QUALITY))
  }

  /** The file scaled to fit MAX_SIDE, or the original when it cannot or need not be changed. */
  async function shrink(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || typeof createImageBitmap !== 'function') {
      return file
    }
    try {
      const bitmap = await createImageBitmap(file)
      const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
      // Small files that already fit are kept as they are.
      if (scale === 1 && file.size < 400 * 1024) {
        bitmap.close()
        return file
      }
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(bitmap.width * scale)
      canvas.height = Math.round(bitmap.height * scale)
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      bitmap.close()
      let blob = await canvasToBlob(canvas, 'image/webp')
      if (blob?.type !== 'image/webp') blob = await canvasToBlob(canvas, 'image/jpeg')
      if (!blob || blob.size >= file.size) return file
      const ext = blob.type === 'image/webp' ? 'webp' : 'jpg'
      const name = file.name.replace(/\.[^.]+$/, '') || 'photo'
      return new File([blob], `${name}.${ext}`, { type: blob.type, lastModified: Date.now() })
    } catch {
      return file
    }
  }

  function show(count) {
    if (!output) return
    output.textContent =
      count > 0 ? (form.dataset.filesLabel || '{count}').replace('{count}', String(count)) : ''
  }

  if (input) {
    input.addEventListener('change', async () => {
      let files = Array.from(input.files || [])
      input.setCustomValidity('')
      if (files.length > maxFiles) {
        input.setCustomValidity(form.dataset.filesMaxMessage || '')
        input.reportValidity()
        show(0)
        return
      }
      show(files.length)
      if (files.length === 0 || typeof DataTransfer !== 'function') return
      working++
      if (button) button.disabled = true
      try {
        files = await Promise.all(files.map(shrink))
        const transfer = new DataTransfer()
        for (const file of files) transfer.items.add(file)
        input.files = transfer.files
      } finally {
        working--
        if (button && working === 0 && !submitting) button.disabled = false
      }
    })
  }

  form.addEventListener('submit', (event) => {
    if (submitting || working > 0) {
      event.preventDefault()
      return
    }
    submitting = true
    if (button) {
      button.disabled = true
      if (form.dataset.sending) button.textContent = form.dataset.sending
    }
  })

  // The forms script could not send the form: let the visitor try again.
  form.addEventListener('nilpress:error', () => {
    submitting = false
    if (button) {
      button.disabled = false
      button.textContent = label
    }
  })

  // A page restored from the back/forward cache must not stay locked.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      submitting = false
      if (button) button.disabled = false
    }
  })
})()
