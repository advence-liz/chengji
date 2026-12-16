import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const pkg = JSON.parse(read('package.json'));

describe('public open-source repository', () => {
  it('publishes project, documentation and community governance files under the Chengji name', () => {
    expect(pkg.name).toBe('chengji');
    expect(pkg.license).toBe('Apache-2.0');
    expect(pkg.description).toMatch(/Chengji|澄记/);
    for (const path of [
      'LICENSE', 'LICENSE-DOCS', 'NOTICE', 'README.md', 'README.en.md', 'THIRD_PARTY_NOTICES.md',
      'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'CHANGELOG.md', 'ROADMAP.md',
      '.github/PULL_REQUEST_TEMPLATE.md', '.github/ISSUE_TEMPLATE/config.yml',
      '.github/ISSUE_TEMPLATE/bug_report.md', '.github/ISSUE_TEMPLATE/feature_request.md',
    ]) expect(existsSync(join(root, path)), path).toBe(true);
    expect(read('LICENSE')).toContain('Apache License');
    expect(read('LICENSE')).toContain('Version 2.0, January 2004');
    expect(read('LICENSE-DOCS')).toContain('Attribution 4.0 International');
    expect(read('THIRD_PARTY_NOTICES.md')).toMatch(/Noto Sans CJK/);
    expect(read('THIRD_PARTY_NOTICES.md')).toMatch(/Whisper/);
    expect(read('THIRD_PARTY_NOTICES.md')).toMatch(/MiniLM/);
  });

  it('documents bundled offline transcription and honest desktop screen/system-audio boundaries', () => {
    const readme = read('README.md');
    expect(readme).toContain('桌面版随包内置');
    expect(readme).toContain('Whisper');
    expect(readme).toContain('录制系统声音');
    expect(readme).not.toContain('尚未随包提供转写模型');
    const english = read('README.en.md');
    expect(english).toMatch(/bundled offline Whisper|bundles the checksum-verified|bundled .*Whisper/i);
    expect(english).not.toMatch(/does not currently bundle the transcription/i);
    const notices = read('THIRD_PARTY_NOTICES.md');
    expect(notices).toMatch(/Bundled with the desktop offline transcription runtime/);
    expect(notices).not.toMatch(/not bundled in the desktop package/);
  });

  it('presents public documentation, download and contributing entry points without private-repository wording', () => {
    const readme = read('README.md');
    expect(readme).toContain('# 澄记 Chengji');
    expect(readme).toContain('README.en.md');
    expect(readme).toContain('LICENSE');
    expect(readme).toContain('pages.yml');
    expect(read('README.en.md')).toMatch(/Chengji/);
    const retiredPhrases = ['私有仓库', '文档站保持私有', '不自动开启公开 GitHub Pages', '仓库名称不代表应用已经改名', '不启用公开 GitHub Pages'];
    for (const path of ['README.md', 'doc/index.md', 'doc/guide/quick-start.md', 'doc/technical/documentation-site.md', 'doc/technical/index.md', 'doc/technical/engineering-and-operations.md', 'doc/development.md']) {
      const text = read(path);
      for (const phrase of retiredPhrases) expect(text, `${path}: ${phrase}`).not.toContain(phrase);
    }
    for (const path of ['README.md', 'doc/guide/quick-start.md', 'doc/development.md']) {
      const text = read(path);
      expect(text).not.toMatch(/AI Notes\.app|AI Notes\.exe|AI-Notes-macos|AI-Notes-windows|ai-notes-desktop-macos|ai-notes-desktop-windows/);
    }
  });

  it('uses Chengji as the visible product name across clients while retaining internal compatibility identifiers', () => {
    expect(read('apps/web/index.html')).toContain('<title>澄记 · Chengji</title>');
    expect(read('apps/web/src/desktop-settings.tsx')).toContain('不需要 Chengji 服务端或 Docker');
    expect(read('apps/cli/src/main.ts')).toContain('澄记 Chengji · 个人笔记本地工具');
    expect(read('apps/mobile/App.tsx')).toContain('>澄记</Text>');
    expect(read('apps/mobile/App.tsx')).not.toContain('>AI Notes</Text>');
    expect(JSON.parse(read('apps/mobile/app.json')).expo.name).toBe('Chengji');
    expect(read('apps/desktop/src/main.ts')).toContain("app.setName('Chengji')");
    expect(read('scripts/package-desktop.ts')).toContain("name: 'Chengji'");
    expect(read('scripts/package-desktop.ts')).toContain("executableName: 'Chengji'");
    // Internal identifiers stay stable for existing data, IPC, env vars and protocol links.
    expect(read('apps/desktop/src/main.ts')).toContain("app.getPath('appData')");
    expect(read('scripts/package-desktop.ts')).toContain("appBundleId: 'app.ainotes.desktop'");
    expect(read('scripts/package-desktop.ts')).toContain("schemes: ['ainotes']");
    expect(read('apps/mobile/app.json')).toContain('"slug": "ai-notes-personal"');
  });

  it('avoids secret-scanner false positives in synthetic credential fixtures', () => {
    const memoryFixture = read('apps/api/src/personal-memory.test.ts');
    expect(memoryFixture).not.toContain('-----BEGIN PRIVATE KEY-----');
    expect(memoryFixture).not.toMatch(/sk-ant-api\d+-/);
    expect(read('tests/e2e/background-tasks.spec.ts')).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
  });

  it('keeps GitHub Pages deployment pinned, least-privilege and separate from application packages', () => {
    const workflow = parse(read('.github/workflows/pages.yml'));
    expect(workflow.on.push?.branches).toEqual(['main']);
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect(workflow.permissions).toEqual({ contents: 'read', pages: 'write', 'id-token': 'write' });
    expect(workflow.concurrency).toMatchObject({ group: 'pages', 'cancel-in-progress': false });
    const steps = [...workflow.jobs.build.steps, ...workflow.jobs.deploy.steps] as { uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[];
    for (const step of steps.filter(step => step.uses)) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    expect(steps.some(step => step.uses?.startsWith('actions/configure-pages@'))).toBe(true);
    expect(steps.some(step => step.uses?.startsWith('actions/upload-pages-artifact@') && step.with?.path === 'dist/docs')).toBe(true);
    expect(steps.some(step => step.uses?.startsWith('actions/deploy-pages@'))).toBe(true);
    expect(steps.some(step => step.run?.includes('pnpm docs:build'))).toBe(true);
    expect(JSON.stringify(workflow)).toContain('DOCS_BASE');
    expect(JSON.stringify(workflow)).not.toMatch(/secrets\.|pull_request_target/);
    expect(workflow.jobs.deploy.environment?.name).toBe('github-pages');
  });
});
