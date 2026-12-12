import type { FastifyInstance } from 'fastify';
import staticFiles from '@fastify/static';
import { resolve } from 'node:path';

export async function registerStaticWeb(app: FastifyInstance, root: string) {
  app.addHook('onSend', async (_request, reply) => {
    reply.header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('permissions-policy', 'camera=(), geolocation=(), microphone=(self)');
  });
  await app.register(staticFiles, { root: resolve(root), wildcard: false, index: ['index.html'] });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: '页面或接口不存在', code: 'NOT_FOUND' }));
}
