import type { VNode } from 'preact'
import { useEffect } from 'preact/hooks'
import { navigate, useRoute } from './lib/router'
import { me, schema } from './lib/session'
import { patterns, routeFor } from './routes'
import { NotFound } from './screens/NotFound'
import { Layout } from './shell/Layout'
import { loadShellCounts } from './shell/store'
import { Forbidden } from './ui/Forbidden'
import { IconSprite } from './ui/Icon'
import { Toast } from './ui/Toast'

/**
 * The app: signed-out callers see the login route; signed-in ones get the frame around the
 * screen their URL names, or the 403 screen when its permission predicate fails.
 */
export function App(): VNode {
  const route = useRoute(patterns)
  const def = routeFor(route.pattern)
  const signedIn = me.value !== null && schema.value !== null

  useEffect(() => {
    if (!signedIn && route.pattern !== 'login') {
      // Remember where the caller was heading; the login page honours it after sign-in.
      const back =
        route.path === ''
          ? ''
          : `?next=${encodeURIComponent(`/admin/${route.path}${route.search}`)}`
      navigate(`login${back}`, { replace: true })
    }
    if (signedIn && route.pattern === 'login') navigate('', { replace: true })
  }, [signedIn, route.pattern])

  // The navigation counts load once per session.
  const userId = me.value?.user.id
  useEffect(() => {
    if (userId !== undefined) void loadShellCounts()
  }, [userId])

  if (!signedIn) {
    const Login = routeFor('login')?.component
    return (
      <>
        <IconSprite />
        {Login !== undefined && <Login params={{}} />}
        <Toast />
      </>
    )
  }

  let body: VNode
  if (def === undefined) body = <NotFound />
  else if (def.public === true) body = <NotFound />
  else if (!def.allowed(route.params)) {
    const needs = def.needs?.()
    body = <Forbidden area={def.area(route.params)} {...needs} />
  } else {
    const Screen = def.component
    body = <Screen params={route.params} />
  }
  return (
    <>
      <IconSprite />
      <Layout>{body}</Layout>
    </>
  )
}
