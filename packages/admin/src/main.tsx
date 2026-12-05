import { render } from 'preact'
import { App } from './app'
import { locale, setLocale } from './lib/i18n'
import { loadSession } from './lib/session'
import './styles/tokens.css'
import './styles/components.css'

/** Boots the admin: the language first (so the first paint is in it), then the session, then the app. */
async function boot(): Promise<void> {
  await setLocale()
  document.documentElement.lang = locale.value
  try {
    await loadSession()
  } catch {
    // Offline or a server error: the app renders signed out and the login screen explains.
  }
  const root = document.getElementById('app')
  if (root !== null) render(<App />, root)
}

void boot()
