<script setup lang="ts">
import {
  ChevronDownIcon,
  LayersIcon,
  MenuIcon,
  TrendingUpIcon,
  XIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import MarketCoin from "@/components/MarketCoin.vue";
import { useLithosStore, useZcStore } from "@/stories";
import type { ZcMarket } from "@/types/zc";

const zc = useZcStore();
const lithos = useLithosStore();
const route = useRoute();
const markets = [
  { name: "zc-lithos", label: "Collateral Market", icon: LayersIcon },
  { name: "zc-lithos-forwards", label: "Difficulty Futures", icon: TrendingUpIcon }
];
const inLithos = computed(() => markets.some(({ name }) => name === route.name));
const pages = computed(() => [
  { name: "zc-market", label: "Yield Curve" },
  { name: "zc-listings", label: "Market" },
  { name: "zc-studio", label: "Studio" },
  { name: "zc-auctions", label: "Auctions", count: zc.auctionsCount },
  { name: "zc-portfolio", label: "Portfolio", count: zc.portfolio.attentionCount }
]);

const root = ref<HTMLElement>();
const menuButton = ref<HTMLButtonElement>();
const lithosButton = ref<HTMLButtonElement>();
const menuOpen = ref(false);
const lithosOpen = ref(false);

function toggleMenu() {
  menuOpen.value = !menuOpen.value;
  lithosOpen.value = menuOpen.value && inLithos.value;
}

function close() {
  menuOpen.value = false;
  lithosOpen.value = false;
}

function dismiss() {
  if (menuOpen.value && menuButton.value?.offsetHeight) menuButton.value.focus();
  else if (lithosOpen.value) lithosButton.value?.focus();
  close();
}

function closeOutside(event: Event) {
  if (!root.value?.contains(event.target as Node)) close();
}

watch(() => route.fullPath, close);
onMounted(() => {
  document.addEventListener("pointerdown", closeOutside);
  document.addEventListener("focusin", closeOutside);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", closeOutside);
  document.removeEventListener("focusin", closeOutside);
});
</script>

<template>
  <nav ref="root" class="app-nav" aria-label="SigmaFi" @keydown.esc="dismiss">
    <button
      ref="menuButton"
      type="button"
      class="menu-toggle"
      aria-controls="app-links"
      :aria-expanded="menuOpen"
      :aria-label="menuOpen ? 'Close navigation' : 'Open navigation'"
      @click="toggleMenu"
    >
      <x-icon v-if="menuOpen" size="20" />
      <menu-icon v-else size="20" />
    </button>

    <div id="app-links" class="nav-body" :class="{ 'is-open': menuOpen }">
      <div class="pages">
        <router-link
          v-for="page in pages"
          :key="page.name"
          :to="{ name: page.name }"
          class="nav-pill"
          :class="{ 'is-active': route.name === page.name }"
          @click="close"
        >
          {{ page.label }}
          <span
            v-if="page.count"
            class="sf-mono count"
            :class="{ attention: page.name === 'zc-portfolio' }"
            :title="page.name === 'zc-portfolio' ? 'Positions needing attention' : undefined"
            >{{ page.count }}</span
          >
        </router-link>
        <div class="lithos">
          <button
            ref="lithosButton"
            type="button"
            class="nav-pill"
            :class="{ 'is-active': inLithos }"
            aria-controls="lithos-markets"
            :aria-expanded="lithosOpen"
            @click="lithosOpen = !lithosOpen"
          >
            Lithos
            <span
              v-if="lithos.claimableCount"
              class="sf-mono count claimable"
              title="Matured Lithos coinbases ready to claim"
              >{{ lithos.claimableCount }}</span
            >
            <chevron-down-icon class="chevron" size="14" />
          </button>
          <transition name="sf-pop">
            <div v-show="lithosOpen" id="lithos-markets" class="markets sf-popover">
              <router-link
                v-for="market in markets"
                :key="market.name"
                :to="{ name: market.name }"
                active-class="selected"
                @click="close"
              >
                <component :is="market.icon" size="16" />
                {{ market.label }}
                <span
                  v-if="market.name === 'zc-lithos' && lithos.claimableCount"
                  class="sf-mono count claimable"
                  >{{ lithos.claimableCount }}</span
                >
              </router-link>
            </div>
          </transition>
        </div>
      </div>
      <div v-if="route.name !== 'zc-lithos-forwards'" class="preferences">
        <!-- Market Switch -->
        <div class="sf-seg" role="tablist" aria-label="Active market">
          <button
            v-for="m in ['ERG', 'SigUSD'] as ZcMarket[]"
            :key="m"
            type="button"
            role="tab"
            :aria-selected="zc.activeMarket === m"
            class="sf-seg-btn px-2.5 py-1 text-[11.5px]"
            :class="zc.activeMarket === m ? 'is-active tone-cobalt' : ''"
            @click="zc.setActiveMarket(m)"
          >
            <market-coin :market="m" :size="15" bare />
            <span>{{ m }}</span>
          </button>
        </div>

        <!-- Duration Unit (d / blk) -->
        <div class="sf-seg" role="group" aria-label="Duration display unit">
          <button
            type="button"
            :aria-pressed="zc.durationUnit === 'days'"
            title="Show durations in days and dates"
            class="sf-seg-btn sf-mono px-2 py-1 text-[11px]"
            :class="zc.durationUnit === 'days' ? 'is-active' : ''"
            @click="zc.setDurationUnit('days')"
          >
            Days
          </button>
          <button
            type="button"
            :aria-pressed="zc.durationUnit === 'blocks'"
            title="Show durations in blocks and heights"
            class="sf-seg-btn sf-mono px-2 py-1 text-[11px]"
            :class="zc.durationUnit === 'blocks' ? 'is-active' : ''"
            @click="zc.setDurationUnit('blocks')"
          >
            Blk
          </button>
        </div>
      </div>
    </div>
  </nav>
</template>

<style scoped>
.app-nav,
.nav-body {
  display: contents;
}
.menu-toggle {
  display: none;
}
.pages,
.preferences,
.nav-pill,
.markets a {
  display: flex;
  align-items: center;
}
.pages {
  gap: 2px;
}
.preferences {
  order: 1;
  margin-left: auto;
  gap: 8px;
}
.nav-pill,
.markets a {
  gap: 6px;
  padding-inline: 10px;
  height: 32px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--sf-muted);
  white-space: nowrap;
  transition:
    color 0.18s,
    background-color 0.18s;
}
.nav-pill:hover,
.markets a:hover,
.menu-toggle:hover,
.menu-toggle[aria-expanded="true"] {
  background: var(--sf-well-soft);
  color: var(--sf-ink);
}
.nav-pill.is-active {
  background: var(--sf-seg-active);
  color: var(--sf-ink);
  box-shadow:
    var(--sf-rim-top),
    0 1px 4px rgba(10, 16, 32, 0.14),
    0 0 0 1px var(--sf-seg-active-ring);
}
.count {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--sf-cobalt-soft);
  color: var(--sf-cobalt);
  font-size: 10px;
  font-weight: 600;
}
.claimable {
  background: var(--sf-bid-soft);
  color: var(--sf-bid);
}
.attention {
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
}
.lithos {
  position: relative;
}
.chevron {
  transition: transform 0.2s var(--sf-ease);
}
[aria-expanded="true"] .chevron {
  transform: rotate(180deg);
}
.markets {
  position: absolute;
  top: calc(100% + 12px);
  left: 0;
  z-index: 2;
  display: grid;
  gap: 2px;
  min-width: 208px;
  padding: 6px;
  border-radius: 8px 16px 16px;
  background: var(--sf-card);
}
.markets a {
  gap: 10px;
  height: 40px;
  border-radius: 10px;
  font-size: 13px;
  color: var(--sf-ink-2);
}
.markets .selected {
  color: var(--sf-cobalt);
  background: var(--sf-cobalt-soft);
  font-weight: 600;
}

@container navspace (930px <= width < 1120px) {
  .nav-pill,
  .preferences button {
    padding-inline: 6px;
  }
}
@container navspace (width < 930px) {
  .menu-toggle {
    display: grid;
    order: -1;
    place-items: center;
    width: 38px;
    height: 38px;
    color: var(--sf-ink);
    border-radius: 11px;
  }
  /* The flyout includes preferences on phones. On tablets they stay in the header. */
  .nav-body,
  .pages {
    position: absolute;
    z-index: 3;
    top: calc(100% + 8px);
    left: 0;
    width: min(calc(100vw - 26px), var(--menu-width, 350px));
    max-height: calc(100dvh - var(--sf-header-h) - 20px);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 8px;
    border: 1px solid var(--sf-line-strong);
    border-radius: 10px 18px 18px;
    background: var(--sf-card);
    box-shadow: var(--sf-rim-top), var(--sf-shadow-popover);
  }
  .pages {
    display: none;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
  }
  .nav-body.is-open .pages {
    display: grid;
  }
  @media (min-width: 480px) and (max-height: 400px) {
    .app-nav {
      --menu-width: 490px;
    }
    .pages {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .markets {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  .nav-pill {
    height: 42px;
    width: 100%;
    padding-inline: 12px;
    border-radius: 10px;
    font-size: 14px;
    color: var(--sf-ink-2);
  }
  .lithos {
    display: contents;
  }
  .chevron {
    margin-left: auto;
  }
  .markets {
    position: static;
    grid-column: 1 / -1;
    padding: 4px;
    border: 0;
    box-shadow: none;
    background: var(--sf-well-soft);
    border-radius: 12px;
  }
}
@container navspace (width < 610px) {
  .nav-body {
    display: none;
  }
  .nav-body.is-open {
    display: block;
  }
  .pages {
    position: static;
    width: auto;
    max-height: none;
    overflow: visible;
    padding: 0;
    border: none;
    box-shadow: none;
  }
  .preferences {
    border-top: 1px solid var(--sf-line);
    margin-top: 6px;
    padding-top: 10px;
    justify-content: space-between;
    flex-wrap: wrap;
  }
  .preferences button {
    min-height: 32px;
  }
}
</style>
