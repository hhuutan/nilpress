/** Seeds the playground that Playwright's `webServer` started (tables, owner, sample content). */
export default async function seed(): Promise<void> {
  const port = Number(process.env.PLAYGROUND_PORT ?? '8787')
  const base = `http://localhost:${port}`
  const res = await fetch(`${base}/__seed`, { method: 'POST', headers: { origin: base } })
  if (!res.ok) throw new Error(`playground seed failed: ${res.status} ${await res.text()}`)
}
