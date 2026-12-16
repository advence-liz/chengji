import DefaultTheme from 'vitepress/theme';
import ReleaseDownloads from './ReleaseDownloads.vue';
import ReleaseLink from './ReleaseLink.vue';
import './custom.css';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('ReleaseDownloads', ReleaseDownloads);
    app.component('ReleaseLink', ReleaseLink);
  },
};
