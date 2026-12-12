import { defineConfig } from 'vitepress';
import { withMermaid } from 'vitepress-plugin-mermaid';

const base = process.env.DOCS_BASE ?? '/';
if (!/^\/(?:[a-zA-Z0-9._-]+\/)*$/.test(base)) throw new Error('DOCS_BASE must be an absolute directory prefix ending in /');

export default withMermaid(defineConfig({
  lang: 'zh-CN',
  title: '澄记 · AI Notes',
  description: '个人笔记与受控 AI 工作台：项目介绍、完整使用手册和当前产品技术方案。',
  base,
  outDir: '../dist/docs',
  cacheDir: '../.data/docs-cache',
  cleanUrls: false,
  lastUpdated: false,
  head: [['meta', { name: 'robots', content: 'noindex,nofollow' }]],
  themeConfig: {
    logo: '/logo.svg',
    siteTitle: '澄记文档',
    nav: [
      { text: '项目介绍', link: '/' },
      { text: '使用手册', link: '/guide/' },
      { text: '技术方案', link: '/technical/' },
      { text: '研发与维护', link: '/development' },
    ],
    sidebar: {
      '/guide/': [{ text: '从记录到整理', items: [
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
        { text: '文档站与私有交付', link: '/technical/documentation-site' },
      ] }],
    },
    search: { provider: 'local', options: { locales: { root: { translations: { button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' }, modal: { noResultsText: '未找到相关文档', resetButtonTitle: '清空搜索', footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' } } } } } } },
    outline: { level: [2, 3], label: '本页内容' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    sidebarMenuLabel: '目录', returnToTopLabel: '返回顶部', darkModeSwitchLabel: '主题',
    footer: { message: '个人产品开发预览版 · 保留开源组件、模型与字体的合法归属', copyright: '文档描述当前实现，不等于所有设备、模型或正式分发均已验收。' },
  },
}));
