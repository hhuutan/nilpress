/**
 * Routes authorised by an upload ticket alone (the `x-nilpress-ticket` header), never by a
 * session or a token. For them the app resolves no principal (a request with a session cookie
 * costs no D1 call for it) and sets `authMethod` to `'ticket'`, which the CSRF guard lets
 * through: that guard protects requests that browsers authorise on their own (cookies), and a
 * browser never sends a ticket by itself. A cross-site page cannot read one, nor set the header
 * without a CORS preflight, which Nilpress never grants.
 */
const TICKET_ROUTES: readonly { method: string; path: RegExp }[] = [
  // PUT /api/v1/media/uploads/:id/:name (a file of a media upload).
  { method: 'PUT', path: /^\/api\/v1\/media\/uploads\/[^/]+\/[^/]+$/ },
  // PUT /forms/:name/uploads/:submissionId/:n (an attachment of a form submission).
  { method: 'PUT', path: /^\/forms\/[^/]+\/uploads\/[^/]+\/[^/]+$/ },
]

/** Whether `method` and `path` (a URL pathname) are those of a ticket-authorised route. */
export function isTicketRoute(method: string, path: string): boolean {
  return TICKET_ROUTES.some((r) => r.method === method && r.path.test(path))
}

/**
 * Public routes that never look at the principal: the anonymous form intake and its ticket
 * requests. For them the app resolves no principal either (a visitor's session cookie costs no
 * D1 call, nor a session refresh), but unlike ticket routes they keep `authMethod` `'none'`, so
 * the CSRF guard still checks their `Origin`.
 */
const ANONYMOUS_ROUTES: readonly { method: string; path: RegExp }[] = [
  // POST /forms/:name (a submission).
  { method: 'POST', path: /^\/forms\/[^/]+$/ },
  // POST /forms/:name/uploads (a ticket for a submission's attachments).
  { method: 'POST', path: /^\/forms\/[^/]+\/uploads$/ },
]

/** Whether `method` and `path` (a URL pathname) are those of a public anonymous route. */
export function isAnonymousRoute(method: string, path: string): boolean {
  return ANONYMOUS_ROUTES.some((r) => r.method === method && r.path.test(path))
}
