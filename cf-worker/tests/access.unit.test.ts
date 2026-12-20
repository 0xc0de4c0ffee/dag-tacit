import { expect, mock, test } from 'bun:test'
import type { WorkerEnv } from '../src/index.ts'

mock.module('cloudflare:workers', () => ({ DurableObject: class {} }))
const { default: worker } = await import('../src/index.ts')
const context = {} as ExecutionContext

test('health honors the limiter before accessing D1', async () => {
  const env = { API_LIMITER: { limit: async () => ({ success: false }) } } as unknown as WorkerEnv
  const response = await worker.fetch(new Request('https://example.com/health'), env, context)
  expect(response.status).toBe(429)
})

test('admin routes stay disabled without a configured bearer token', async () => {
  const env = { ALLOW_LOCAL_ADMIN: 'true' } as unknown as WorkerEnv
  for (const route of ['notify', 'ingest']) {
    const request = new Request(`http://localhost/admin/${route}`, { method: 'POST' })
    expect((await worker.fetch(request, env, context)).status).toBe(401)
  }
})
