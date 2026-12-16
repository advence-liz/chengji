<script setup lang="ts">
import { computed } from 'vue';
import ReleaseLink from './ReleaseLink.vue';

const props = defineProps<{ locale?: 'zh' | 'en' }>();
const english = computed(() => props.locale === 'en');
const rows = computed(() => english.value
  ? [
      { computer: 'macOS Apple silicon (M1 / M2 / M3 / M4)', asset: 'Chengji-macos-arm64.zip', label: 'Download for Apple silicon', app: 'Chengji.app' },
      { computer: 'macOS Intel', asset: 'Chengji-macos-x64.zip', label: 'Download for Intel', app: 'Chengji.app' },
      { computer: 'Windows x64', asset: 'Chengji-windows-x64.zip', label: 'Download for Windows', app: 'Chengji.exe' },
    ]
  : [
      { computer: 'macOS Apple 芯片（M1 / M2 / M3 / M4）', asset: 'Chengji-macos-arm64.zip', label: '下载 Apple 芯片版', app: 'Chengji.app' },
      { computer: 'macOS Intel 芯片', asset: 'Chengji-macos-x64.zip', label: '下载 Intel 芯片版', app: 'Chengji.app' },
      { computer: 'Windows x64', asset: 'Chengji-windows-x64.zip', label: '下载 Windows 版', app: 'Chengji.exe' },
    ]);
</script>

<template>
  <table>
    <thead>
      <tr>
        <th>{{ english ? 'Your computer' : '你的电脑' }}</th>
        <th>{{ english ? 'Direct download' : '直接下载' }}</th>
        <th>{{ english ? 'App after extraction' : '解压后打开' }}</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="row in rows" :key="row.asset">
        <td>{{ row.computer }}</td>
        <td><ReleaseLink :asset="row.asset">{{ row.label }}</ReleaseLink></td>
        <td><code>{{ row.app }}</code></td>
      </tr>
    </tbody>
  </table>
</template>
