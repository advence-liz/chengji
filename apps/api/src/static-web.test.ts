import Fastify from 'fastify';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { registerStaticWeb } from './static-web.ts';

it('serves the built web app but never disguises missing API paths as HTML', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ai-notes-static-'));
  const app = Fastify();
  try {
    await writeFile(join(root, 'index.html'), '<main>Private notes</main>');
    await registerStaticWeb(app, root);
    const page = await app.inject('/'); expect(page.statusCode).toBe(200); expect(page.body).toContain('Private notes');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    const missing = await app.inject('/api/missing'); expect(missing.statusCode).toBe(404); expect(missing.headers['content-type']).toContain('application/json');
    const traversal = await app.inject('/%2e%2e/package.json'); expect(traversal.body).not.toContain('"dependencies"');
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});
