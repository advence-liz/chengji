import { expect, it } from 'vitest';
import { databaseConnectionOptions } from './database-config.ts';

it('keeps local Docker connections and enforces verified TLS for remote PostgreSQL', () => {
  const local = databaseConnectionOptions('postgres://ainotes:synthetic@postgres:5432/ainotes');
  expect(local.ssl).toBeUndefined();
  const cloud = databaseConnectionOptions('postgres://synthetic:password@ep-example.us-east-2.aws.neon.tech/notes?sslmode=require&channel_binding=require');
  expect(cloud.ssl).toEqual({ rejectUnauthorized: true });
  expect(cloud.enableChannelBinding).toBe(true);
  expect(new URL(cloud.connectionString).search).toBe('');
});
it('rejects pooled Neon endpoints because migrations and runs require session affinity', () => {
  expect(() => databaseConnectionOptions('postgres://user:password@ep-example-pooler.us-east-2.aws.neon.tech/notes?sslmode=require')).toThrow('direct');
});
it('rejects URL overrides, disabled remote TLS, malformed input and credential-bearing error text', () => {
  for (const input of [
    'postgres://localhost/notes?host=remote.test', 'postgres://localhost/notes?ho%73t=remote.test',
    'postgres://localhost/notes?sslcert=%2Fprivate%2Ffile', 'postgres://user:synthetic-secret@remote.test/notes?sslmode=disable',
    'https://localhost/notes', 'not-a-url',
  ]) {
    let error: unknown;
    try { databaseConnectionOptions(input); } catch (reason) { error = reason; }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain('synthetic-secret');
  }
});
