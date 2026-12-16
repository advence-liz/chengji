<script setup lang="ts">
import { computed } from 'vue';
import { useData } from 'vitepress';

const props = defineProps<{ asset?: string }>();
const { theme } = useData();
const links = computed(() => theme.value.releaseLinks as { releases: string; download: string });
const href = computed(() => props.asset ? `${links.value.download}/${props.asset}` : links.value.releases);
</script>

<template>
  <a :href="href"><slot /></a>
</template>
