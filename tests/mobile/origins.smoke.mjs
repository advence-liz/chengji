import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const origins = ['exp://127.0.0.1:8087', 'exp://untrusted.invalid:8087', 'exp://127.0.0.1:8087.untrusted.invalid', 'exp://127.0.0.1:8088'];
async function register(port, origin) {
  const response = await fetch(`http://127.0.0.1:${port}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'expo-origin': origin },
    body: JSON.stringify({ email: `native-origin-${randomUUID()}@example.test`, password: randomUUID(), name: 'Synthetic origin acceptance' }),
    signal: AbortSignal.timeout(20_000),
  });
  return response.status;
}
assert.equal(await register(4326, origins[0]), 403, 'Original fixture reproduces the exact iOS origin rejection');
for (const origin of origins) {
  const status = await register(4328, origin);
  assert.equal(status, origin === origins[0] ? 200 : 403, `Exact native origin policy failed for ${origin}`);
  console.log(JSON.stringify({ port: 4328, origin, status, modelCalls: 0 }));
}
console.log('PASS exact Expo origin accepted; other host, prefix-confusion host and other Metro port rejected. No model requests.');
