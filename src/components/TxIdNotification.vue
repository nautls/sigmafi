<script setup lang="ts">
import { explorerTxUrl } from "@/utils/explorerUtils";

defineProps({ txId: { type: String, required: true } });
</script>

<template>
  <div class="toast toast-top toast-center min-w-max">
    <div class="alert alert-success gap-8">
      Transaction submitted!
      <a
        class="btn btn-ghost hover:bg-opacity-50"
        :href="explorerTxUrl(txId)"
        target="_blank"
        >View on Explorer</a
      >
    </div>
  </div>
</template>
