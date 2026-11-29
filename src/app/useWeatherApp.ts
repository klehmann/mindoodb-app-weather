/**
 * Top-level orchestrator composable for the weather app.
 *
 * Wires together:
 *
 * - `useHavenSession`  - Haven bridge + viewport
 * - launch-params parsing (derived from `session.launchParameters`)
 * - `useLocations`     - geocoding the query strings
 * - per-location forecast + air-quality state, keyed by query string
 * - `useAutoRefresh`   - periodic data refresh
 *
 * The composable exposes an array of `LocationTile` view models, each
 * representing one card in the carousel. The UI layer stays thin: it
 * renders whatever `tiles.value` says, indexing by `tile.kind` to
 * pick the right sub-component (loading / error / ready).
 *
 * @module app/useWeatherApp
 */
import type { AppLocale } from "@/i18n";
import { computed, reactive, ref, watch, type ComputedRef, type Ref } from "vue";

import type { AirQualitySnapshot, LocationForecast, ResolvedLocation } from "@/domain/types";
import { parseLaunchParams, type Units } from "@/services/launchParams";
import { fetchAirQuality, readCachedAirQuality } from "@/services/airQuality";
import { fetchForecast, readCachedForecast } from "@/services/openMeteo";
import { useHavenSession } from "@/app/useHavenSession";
import { useLocations } from "@/app/useLocations";
import { useAutoRefresh } from "@/app/useAutoRefresh";
import type { GeocodingErrorKind } from "@/services/geocoding";
import type { LocationState } from "@/app/useLocations";

/** Per-location tile view model consumed by the UI. */
export type LocationTile =
  | { kind: "loading"; query: string }
  | { kind: "error"; query: string; error: string; errorKind: GeocodingErrorKind; errorStatus?: number }
  | {
      kind: "ready";
      query: string;
      location: ResolvedLocation;
      forecast: LocationForecast | null;
      airQuality: AirQualitySnapshot | null;
      forecastError: string | null;
      refreshing: boolean;
    };

interface WeatherBag {
  forecast: LocationForecast | null;
  airQuality: AirQualitySnapshot | null;
  forecastError: string | null;
  refreshing: boolean;
}

export interface UseWeatherAppState {
  locale: Ref<AppLocale>;
  units: Ref<Units>;
  refreshIntervalMinutes: Ref<number>;
  tiles: Ref<LocationTile[]>;
  /** Connect to the Haven bridge and start fetching. Call on mount. */
  start: () => Promise<void>;
  /** Force a refresh of all tiles. */
  refreshAll: () => Promise<void>;
  /** Exposed for the background and carousel components. */
  session: ReturnType<typeof useHavenSession>;
  /** Active slide index owned by the carousel; exposed so background can react to it. */
  activeIndex: Ref<number>;
  /** Set by `showLocation`; the carousel scrolls to `index` whenever this changes. */
  focusRequest: Ref<{ index: number; seq: number } | null>;
  /**
   * Scroll to the card for `location`, adding one for this launch when no card
   * shows that place. Used by the agent tools (`weather_location_show`).
   */
  showLocation: (location: ResolvedLocation) => { index: number; added: boolean };
  /** Cards added by `showLocation` (not in the launch parameters). */
  temporaryQueries: ComputedRef<Set<string>>;
}

/** Same place if within about 5 km: geocoder hits for one city differ by a few hundred metres. */
function samePlace(a: ResolvedLocation, b: ResolvedLocation) {
  return Math.abs(a.latitude - b.latitude) < 0.05 && Math.abs(a.longitude - b.longitude) < 0.05;
}

export function useWeatherApp(locale: Ref<AppLocale>): UseWeatherAppState {
  const session = useHavenSession();

  const units = ref<Units>("metric");
  const refreshIntervalMinutes = ref<number>(0);
  const queries = ref<string[]>([]);
  const activeIndex = ref(0);
  const focusRequest = ref<{ index: number; seq: number } | null>(null);
  // Places an agent asked to see (`showLocation`): already resolved, so they
  // skip the geocoder, and they are not saved anywhere.
  const extraLocations = ref<ResolvedLocation[]>([]);

  const locations = useLocations(queries, locale);
  const entries = computed<LocationState[]>(() => [
    ...locations.entries.value,
    ...extraLocations.value.map((location) => ({ query: location.query, status: "resolved" as const, location })),
  ]);
  const temporaryQueries = computed(() => new Set(extraLocations.value.map((location) => location.query)));

  // Forecast + air-quality state, keyed by query string. We intentionally
  // use a keyed map (rather than parallel arrays) so reordering or
  // deduplication of queries doesn't lose state.
  const bags = reactive<Record<string, WeatherBag>>({});

  function ensureBag(query: string): WeatherBag {
    let bag = bags[query];
    if (!bag) {
      bag = reactive({
        forecast: null,
        airQuality: null,
        forecastError: null,
        refreshing: false,
      });
      bags[query] = bag;
    }
    return bag;
  }

  function getResolvedLocation(query: string): ResolvedLocation | null {
    const entry = entries.value.find((e) => e.query === query);
    return entry?.status === "resolved" ? entry.location : null;
  }

  async function refreshOne(query: string) {
    const location = getResolvedLocation(query);
    if (!location) {
      return;
    }
    const bag = ensureBag(query);
    bag.refreshing = true;

    if (!bag.forecast) {
      bag.forecast = readCachedForecast(location, units.value, locale.value);
    }
    if (!bag.airQuality) {
      bag.airQuality = readCachedAirQuality(location, locale.value);
    }

    try {
      bag.forecast = await fetchForecast(location, units.value, locale.value);
      bag.forecastError = null;
    } catch (error) {
      bag.forecastError = error instanceof Error ? error.message : "Forecast fetch failed";
    }

    try {
      bag.airQuality = await fetchAirQuality(location, locale.value);
    } catch {
      // Non-fatal: UI hides the tile when airQuality stays null.
    }

    bag.refreshing = false;
  }

  async function refreshAll() {
    await Promise.all(entries.value.map((entry) => refreshOne(entry.query)));
  }

  async function start() {
    await session.connect();

    // Derive launch params from the session (or fall back to URL query
    // parameters, handy when running the dev server directly outside Haven).
    const rawParams: Record<string, string> = { ...session.launchParameters.value };
    if (!rawParams.locations && typeof window !== "undefined") {
      const urlParams = new URLSearchParams(window.location.search);
      for (const [key, value] of urlParams.entries()) {
        if (value) {
          rawParams[key] = value;
        }
      }
    }

    const parsed = parseLaunchParams(rawParams);
    queries.value = parsed.locationQueries;
    units.value = parsed.units;
    refreshIntervalMinutes.value = parsed.refreshIntervalMinutes;
  }

  // Whenever a location becomes resolved, kick off its forecast fetch.
  // Using a watch keeps the behaviour reactive if the query list changes
  // at runtime (e.g. after Haven re-launches the app with new params).
  watch(
    () => entries.value.map((e) => ({ query: e.query, status: e.status })),
    (current, previous) => {
      const previouslyResolved = new Set(
        (previous ?? []).filter((e) => e.status === "resolved").map((e) => e.query),
      );
      for (const entry of current) {
        if (entry.status === "resolved" && !previouslyResolved.has(entry.query)) {
          void refreshOne(entry.query);
        }
      }
    },
    { deep: true },
  );

  // Refetch forecasts when the user switches units.
  watch(units, () => {
    void refreshAll();
  });

  useAutoRefresh(refreshIntervalMinutes, refreshAll);

  const tiles = computed<LocationTile[]>(() =>
    entries.value.map<LocationTile>((entry) => {
      if (entry.status === "pending") {
        return { kind: "loading", query: entry.query };
      }
      if (entry.status === "error") {
        return {
          kind: "error",
          query: entry.query,
          error: entry.error,
          errorKind: entry.errorKind,
          errorStatus: entry.errorStatus,
        };
      }
      const bag = bags[entry.query];
      return {
        kind: "ready",
        query: entry.query,
        location: entry.location,
        forecast: bag?.forecast ?? null,
        airQuality: bag?.airQuality ?? null,
        forecastError: bag?.forecastError ?? null,
        refreshing: bag?.refreshing ?? false,
      };
    }),
  );

  function showLocation(location: ResolvedLocation) {
    const wanted = location.query.trim().toLowerCase();
    let index = entries.value.findIndex(
      (entry) =>
        entry.status === "resolved" &&
        (samePlace(entry.location, location) || entry.query.trim().toLowerCase() === wanted),
    );
    const added = index < 0;
    if (added) {
      // A unique key: bags and slides are keyed by query.
      const taken = new Set(entries.value.map((entry) => entry.query));
      let query = location.displayName;
      for (let n = 2; taken.has(query); n += 1) query = `${location.displayName} (${n})`;
      extraLocations.value = [...extraLocations.value, { ...location, query }];
      index = entries.value.length - 1;
    }
    focusRequest.value = { index, seq: (focusRequest.value?.seq ?? 0) + 1 };
    return { index, added };
  }

  return {
    locale,
    units,
    refreshIntervalMinutes,
    tiles,
    start,
    refreshAll,
    session,
    activeIndex,
    focusRequest,
    showLocation,
    temporaryQueries,
  };
}
