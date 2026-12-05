/**
 * The user type the API returns, in a module with no Workers types, so the browser-safe
 * `@nilpress/core/shared` entry can export it. `UserStore` lives in `./users`.
 */

/** A user as the API sees it. Never carries the password hash. */
export type User = {
  id: string
  email: string
  name: string | null
  disabled: boolean
  roles: string[]
  createdAt: string
  updatedAt: string
}
