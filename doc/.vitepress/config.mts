import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vitepress';
import { withMermaid } from 'vitepress-plugin-mermaid';

function resolveRepository(): string | undefined {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const remote = execFileSync('git', ['config', '--get', 'remote.origin.url'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i)?.[1];
  } catch {
    return undefined;
  }
}

const base = process.env.DOCS_BASE ?? '/';
const repository = resolveRepository();
const repositoryUrl = repository ? `https://github.com/${repository}` : undefined;
const releaseLinks = {
  releases: repository ? `https://github.com/${repository}/releases` : 'https://github.com/releases',
  download: repository ? `https://github.com/${repository}/releases/latest/download` : 'https://github.com/releases/latest/download',
};
if (!/^\/(?:[a-zA-Z0-9._-]+\/)*$/.test(base)) throw new Error('DOCS_BASE must be an absolute directory prefix ending in /');

const description = '澄记 Chengji：开源的个人笔记与受控 AI 工作台，项目介绍、完整使用手册和技术方案。';
const searchTranslations = {
  button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
  modal: { noResultsText: '未找到相关文档', resetButtonTitle: '清空搜索', footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' } },
};
const englishSearchTranslations = {
  button: { buttonText: 'Search docs', buttonAriaLabel: 'Search docs' },
  modal: { noResultsText: 'No results found', resetButtonTitle: 'Clear search', footer: { selectText: 'select', navigateText: 'navigate', closeText: 'close' } },
};

export default withMermaid(defineConfig({
  lang: 'zh-CN',
  title: '澄记 Chengji',
  description,
  base,
  outDir: '../dist/docs',
  cacheDir: '../.data/docs-cache',
  cleanUrls: false,
  lastUpdated: false,
  head: [
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: '澄记 Chengji' }],
    ['meta', { property: 'og:description', content: description }],
    ['meta', { name: 'twitter:card', content: 'summary' }],
  ],
  locales: {
    root: {
      label: '简体中文',
      lang: 'zh-CN',
      title: '澄记 Chengji',
      description,
      themeConfig: {
        logo: '/logo.svg',
        siteTitle: '澄记文档',
        releaseLinks,
        nav: [
          { text: '项目介绍', link: '/' },
          { text: '使用手册', link: '/guide/' },
          { text: '技术方案', link: '/technical/' },
          { text: '研发与维护', link: '/development' },
        ],
        sidebar: {
          '/guide/': [{ text: '从记录到整理', items: [
            { text: '产品全貌', link: '/guide/product-overview' },
            { text: '使用手册总览', link: '/guide/' },
            { text: '安装与快速开始', link: '/guide/quick-start' },
            { text: '笔记与资料库', link: '/guide/library' },
            { text: '对话、任务与 Skill', link: '/guide/assistant' },
            { text: '桌面与磁盘原文件', link: '/guide/desktop' },
            { text: '移动端使用', link: '/guide/mobile' },
            { text: '备份与故障处理', link: '/guide/backup-and-troubleshooting' },
          ] }],
          '/technical/': [{ text: '当前产品技术方案', items: [
            { text: '技术文档总览', link: '/technical/' },
            { text: '总体架构与取舍', link: '/technical/overview' },
            { text: '资料、版本与检索', link: '/technical/data-and-search' },
            { text: 'Agent 与运行管理', link: '/technical/agent-runtime' },
            { text: '记忆、任务与恢复', link: '/technical/memory-and-recovery' },
            { text: '权限与凭证安全', link: '/technical/security-and-credentials' },
            { text: 'API 与扩展接口', link: '/technical/api-and-extension' },
            { text: 'Web、Desktop、Mobile 与 CLI', link: '/technical/clients' },
            { text: '工程、验证与交付', link: '/technical/engineering-and-operations' },
            { text: '文档站与公开构建', link: '/technical/documentation-site' },
          ] }],
        },
        outline: { level: [2, 3], label: '本页内容' },
        docFooter: { prev: '上一篇', next: '下一篇' },
        sidebarMenuLabel: '目录', returnToTopLabel: '返回顶部', darkModeSwitchLabel: '主题',
        footer: { message: '开源开发预览版 · 保留开源组件、模型与字体的合法归属', copyright: '文档描述当前实现，不等于所有设备、模型或正式分发均已验收。' },
      },
    },
    en: {
      label: 'English',
      lang: 'en-US',
      title: 'Chengji',
      description: 'Chengji is an open-source personal notes workspace with controlled AI assistance, document search and explicit data boundaries.',
      themeConfig: {
        logo: '/logo.svg',
        siteTitle: 'Chengji Docs',
        releaseLinks,
        nav: [
          { text: 'Overview', link: '/en/' },
          { text: 'Quick start', link: '/en/quick-start' },
          { text: '中文文档', link: '/' },
        ],
        sidebar: {
          '/en/': [{ text: 'Getting started', items: [
            { text: 'Overview', link: '/en/' },
            { text: 'Quick start', link: '/en/quick-start' },
          ] }],
        },
        outline: { level: [2, 3], label: 'On this page' },
        docFooter: { prev: 'Previous', next: 'Next' },
        sidebarMenuLabel: 'Contents', returnToTopLabel: 'Return to top', darkModeSwitchLabel: 'Theme',
        footer: { message: 'Open-source development preview · Third-party licenses and attribution are retained', copyright: 'Documentation describes the current implementation and is not proof of every device, model or signed release.' },
      },
    },
  },
  themeConfig: {
    logo: '/logo.svg',
    siteTitle: '澄记文档',
    search: { provider: 'local', options: { locales: { root: { translations: searchTranslations }, en: { translations: englishSearchTranslations } } } },
    socialLinks: repositoryUrl ? [{ icon: 'github', link: repositoryUrl }] : [],
  },
}));
