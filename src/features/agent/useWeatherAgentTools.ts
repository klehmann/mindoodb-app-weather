/**
 * Offers Mindoo Weather's agent tools to Haven once the bridge is connected,
 * and keeps the agent context (the cards and the one on screen) current.
 * Hosts without agent tools have no `session.agent`; then nothing happens.
 *
 * @module features/agent/useWeatherAgentTools
 */
import { computed, watch } from "vue";

import type { UseWeatherAppState } from "@/app/useWeatherApp";
import { fetchAirQuality } from "@/services/airQuality";
import { resolveLocation, searchLocations } from "@/services/geocoding";
import { fetchForecast } from "@/services/openMeteo";

import { createWeatherAgentTools, type WeatherAgentCard } from "./weatherAgentTools";

const CONTEXT_DEBOUNCE_MS = 300;

export function useWeatherAgentTools(app: UseWeatherAppState) {
  const cards = computed<WeatherAgentCard[]>(() =>
    app.tiles.value.map((tile) => ({
      query: tile.query,
      location: tile.kind === "ready" ? tile.location : null,
      temporary: app.temporaryQueries.value.has(tile.query),
    })),
  );

  const tools = createWeatherAgentTools({
    locale: () => app.locale.value,
    units: () => app.units.value,
    cards: () => cards.value,
    activeIndex: () => app.activeIndex.value,
    show: async (location) => app.showLocation(location),
    resolveLocation: (query, locale) => resolveLocation(query, locale),
    searchLocations: (name, locale, limit) => searchLocations(name, locale, limit),
    fetchForecast: (location, units, locale) => fetchForecast(location, units, locale),
    fetchAirQuality: (location, locale) => fetchAirQuality(location, locale),
  });

  /** Small and semantic: which places the user sees, not a UI dump. */
  const context = computed(() => {
    const active = cards.value[app.activeIndex.value];
    return {
      cards: cards.value.map((card) => card.location?.displayName ?? card.query),
      cardOnScreen: active ? (active.location?.displayName ?? active.query) : null,
      units: app.units.value,
    };
  });

  let registered = false;
  watch(
    () => app.session.session.value,
    (session) => {
      const agent = session?.agent;
      if (!agent || registered) return;
      registered = true;
      agent
        .registerTools(tools)
        .then((registration) =>
          console.info(
            `[Mindoo Weather] Agent tools ${registration.enabled ? "offered" : "declared"}:`,
            registration.exposedNames,
          ),
        )
        .catch((error: unknown) => console.warn("[Mindoo Weather] Could not offer agent tools.", error));
      void agent.setContext(context.value).catch(() => undefined);
    },
    { immediate: true },
  );

  let timer: ReturnType<typeof setTimeout> | null = null;
  watch(
    () => JSON.stringify(context.value),
    () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void app.session.session.value?.agent?.setContext(context.value).catch(() => undefined);
      }, CONTEXT_DEBOUNCE_MS);
    },
  );

  return { tools };
}
