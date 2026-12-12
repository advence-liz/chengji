import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

// Opaque fingerprints detect retired identifiers without preserving them in project source.
const retired = new Set([
  '7b398c310869c4b88891399c70bd510b88f99e47c17ee58147110ab025b92ddb',
  'b8c1a460ed1939769789ede7d9dfce753281400b32dfe89ff3dbb2103143b551',
  'c6eb84e42fb3043d26cd46ea7453ecdb33794b32ee57e90afe5009cb8bfd3f22',
  '88669879cd6ae5e264a9fc42557664248ab45f267dc9906240e6f732ce7366fe',
  'd8204ecd5f3e92cb1a898f7fdb6d96d32670e8fb886286d90178ccbd1c3fd1de',
  'f9433f55ce262478136d7a9a11c90ed4d53b78b6bd2ec2ab84b82b32fe40099c',
  'de670148ebcd5220b50308aeb4446b826db31cf7eb0de793dc30c4a9bdfb7338',
  '11cd2a052e6d187c262a524b7149f99e3060145c362f400bc89899444d7317dd',
  '845df64164c16e6b70dd97c88c4cb0c8b4680a33debc37c20cf181de792a75a3',
  '254fbe2d592cce3c03cc7689f87132e4536f4fc7db91012582c5fdccbe0490d1',
  'fbb1030ed8e07e0c2362d41c384b96a38fc5d971ccb62d33115ffd53b175e3be',
]);
const ignored = new Set(['node_modules','.git','.data','dist','test-results','coverage','playwright-report','.expo']);
const textFile = /(?:\.(?:ts|tsx|js|mjs|mts|cjs|py|md|html|svg|json|ya?ml|sh)|(?:^|\/)(?:CLAUDE|README)\.md)$/i;
function files(root: string, directory = root): string[] {
  return readdirSync(directory,{withFileTypes:true}).flatMap(entry => {
    if (ignored.has(entry.name)) return [];
    const path = join(directory,entry.name);
    if (entry.isDirectory()) return files(root,path);
    if (!entry.isFile() || !textFile.test(path)) return [];
    const local = relative(root,path);
    if (local.startsWith('.claude/') && !/^\.claude\/(?:rules|skills)\//.test(local)) return [];
    return [path];
  });
}
it('does not retain project comparison, intermediate review or source-history rollback materials', () => {
  const intermediates = [
    'doc/architecture/server-capability-gaps.html',
    '.data/capability-completeness-review.html',
    '.data/full-capability-review-contract.json',
    '.data/history-backup-20261211.git',
    '.data/history-clean-20261211.git',
  ];
  expect(intermediates.filter(path => existsSync(join(process.cwd(),path)))).toEqual([]);
});

it('keeps project source, documentation and distributable inputs free of retired identifiers and personal home paths', () => {
  const root = process.cwd();
  const findings: string[] = [];
  for (const path of files(root)) {
    const text = readFileSync(path,'utf8');
    const rawTokens = text.toLowerCase().match(/[a-z][a-z0-9_-]*/g) ?? [];
    const tokens = new Set([...rawTokens, ...rawTokens.flatMap(token => token.split(/[-_]/))]);
    if ([...tokens].some(token => retired.has(createHash('sha256').update(token).digest('hex')))) findings.push(`${relative(root,path)}: retired identifier`);
    if (/(?:\/Users\/|\/home\/)[^\s/"'<>]+\//.test(text)) findings.push(`${relative(root,path)}: personal home path`);
  }
  expect(findings, 'Use generic capabilities, caller-selected identity, and project-relative source references').toEqual([]);
});
