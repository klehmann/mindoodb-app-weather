/**
 * Mindoo Weather's tools for AI agents (WebMCP through Haven).
 *
 * With them an agent answers "What's the weather in Dresden tomorrow?": it
 * looks the place up, reads the forecast and, if the user wants to see it,
 * shows the place as a card in the app.
 *
 * - `createWeatherAgentTools(deps)` returns plain tool objects. It knows
 *   nothing about Vue or the bridge; tests pass fakes for the Open-Meteo
 *   calls and call `execute` directly.
 * - Names carry no prefix. Haven adds `agentToolPrefix` from haven-app.json
 *   (`weather`), so agents see `weather_forecast_get`.
 * - Results use plain words and units ("Light rain", "°C") instead of the
 *   API's WMO codes and snake_case fields.
 * - Nothing here writes data: the app has no database. `location_show` only
 *   changes what the app shows, for this launch.
 */
import { MindooDBAppAgentToolError, type MindooDBAppAgentTool } from "mindoodb-app-sdk";

import { classifyAqi } from "@/domain/airQuality";
import { formatTemperatureWithUnit } from "@/domain/formatting";
import type {
  AirQualitySnapshot,
  DailyPoint,
  HourlyPoint,
  LocationForecast,
  ResolvedLocation,
} from "@/domain/types";
import { classifyUvIndex } from "@/domain/uvIndex";
import { conditionI18nKey } from "@/domain/weatherCode";
import { windDirectionFromDegrees } from "@/domain/windDirection";
import type { AppLocale } from "@/i18n";
import en from "@/i18n/en";
import type { Units } from "@/services/launchParams";

/** One card in the carousel, as the agent sees it. */
export type WeatherAgentCard = {
  /** The text the card was configured with (launch parameter or `location_show`). */
  query: string;
  location: ResolvedLocation | null;
  /** True for a card `location_show` added; it is gone when the app restarts. */
  temporary: boolean;
};

/** What the tools need from the app. Small on purpose: easy to fake in tests. */
export type WeatherAgentDeps = {
  locale: () => AppLocale;
  units: () => Units;
  cards: () => WeatherAgentCard[];
  /** Index of the first card on screen. */
  activeIndex: () => number;
  /** Scroll to the card for `location`, adding it for this launch if there is none. */
  show: (location: ResolvedLocation) => Promise<{ index: number; added: boolean }>;
  resolveLocation: (query: string, locale: AppLocale) => Promise<ResolvedLocation>;
  searchLocations: (name: string, locale: AppLocale, limit: number) => Promise<ResolvedLocation[]>;
  fetchForecast: (location: ResolvedLocation, units: Units, locale: AppLocale) => Promise<LocationForecast>;
  fetchAirQuality: (location: ResolvedLocation, locale: AppLocale) => Promise<AirQualitySnapshot>;
};

const FORECAST_DAYS = 10;
const MAX_HOURLY_DAYS = 3;
const SEARCH_DEFAULT = 5;
const SEARCH_MAX = 10;

// ── Words for codes ───────────────────────────────────────────────────
// Agents get English labels; they answer in the user's language themselves.

function englishText(key: string): string {
  let node: unknown = en;
  for (const part of key.split(".")) {
    node = node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined;
  }
  return typeof node === "string" ? node : key;
}

const conditionText = (code: number) => englishText(conditionI18nKey(code));

function unitLabels(units: Units) {
  return units === "imperial"
    ? { temperature: "°F", windSpeed: "mph", precipitation: "inch", pressure: "hPa", visibility: "m" }
    : { temperature: "°C", windSpeed: "km/h", precipitation: "mm", pressure: "hPa", visibility: "m" };
}

function describePlace(location: ResolvedLocation) {
  return {
    name: location.displayName,
    region: location.admin1 ?? null,
    country: location.country ?? null,
    countryCode: location.countryCode ?? null,
    latitude: location.latitude,
    longitude: location.longitude,
    timezone: location.timezone,
  };
}

/** "Dresden, Saxony, Germany": the label agents should read back to the user. */
function placeLabel(location: ResolvedLocation) {
  return [location.displayName, location.admin1, location.country]
    .filter((part, index, all) => part && all.indexOf(part) === index)
    .join(", ");
}

// ── Input helpers ─────────────────────────────────────────────────────

function invalid(message: string, requiredAction?: string): never {
  throw new MindooDBAppAgentToolError("INVALID_INPUT", message, requiredAction);
}

function optionalString(input: Record<string, unknown>, field: string): string | undefined {
  const value = input[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") invalid(`${field} must be a string.`);
  return value.trim() || undefined;
}

function optionalInteger(input: Record<string, unknown>, field: string, min: number, max: number) {
  const value = input[field];
  // 0 is what some agents send for "not set".
  if (value === undefined || value === null || value === 0) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function optionalUnits(input: Record<string, unknown>): Units | undefined {
  const value = optionalString(input, "units");
  if (value === undefined) return undefined;
  if (value !== "metric" && value !== "imperial") invalid('units must be "metric" or "imperial".');
  return value;
}

function optionalCoordinates(input: Record<string, unknown>) {
  const { latitude, longitude } = input;
  const unset = (value: unknown) => value === undefined || value === null;
  if (unset(latitude) && unset(longitude)) return undefined;
  // Both 0 is the placeholder some agents send, not a point in the Gulf of Guinea.
  if (latitude === 0 && longitude === 0) return undefined;
  if (
    typeof latitude !== "number" ||
    typeof longitude !== "number" ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  ) {
    invalid("latitude and longitude go together: latitude from -90 to 90, longitude from -180 to 180.");
  }
  return { latitude, longitude };
}

function addDays(isoDate: string, days: number) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function weekday(isoDate: string) {
  return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
}

// ── Tools ─────────────────────────────────────────────────────────────

export function createWeatherAgentTools(deps: WeatherAgentDeps): MindooDBAppAgentTool[] {
  async function lookUp(query: string) {
    try {
      return await deps.resolveLocation(query, deps.locale());
    } catch (error) {
      if (error instanceof Error && error.name === "GeocodingError" && (error as { kind?: string }).kind === "notFound") {
        throw new MindooDBAppAgentToolError(
          "NOT_FOUND",
          `No place called "${query}" was found.`,
          "check the spelling, add the country (\"Springfield, USA\") or call weather_locations_search",
        );
      }
      throw new MindooDBAppAgentToolError(
        "FAILED",
        `The place lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        "try again in a moment",
      );
    }
  }

  /** The place an agent means: coordinates, a name, or the card on screen. */
  async function pickPlace(input: Record<string, unknown>): Promise<ResolvedLocation> {
    const coordinates = optionalCoordinates(input);
    const name = optionalString(input, "location");
    if (coordinates) {
      const label = name ?? `${coordinates.latitude.toFixed(3)}, ${coordinates.longitude.toFixed(3)}`;
      return { query: label, displayName: label, timezone: "auto", ...coordinates };
    }
    if (name) return lookUp(name);
    const cards = deps.cards();
    const card = cards[deps.activeIndex()] ?? cards[0];
    if (!card?.location) {
      throw new MindooDBAppAgentToolError(
        "INVALID_INPUT",
        "No location given and the app shows no card that could stand in for it.",
        "pass location, for example \"Dresden\"",
      );
    }
    return card.location;
  }

  async function forecastFor(location: ResolvedLocation, units: Units) {
    try {
      return await deps.fetchForecast(location, units, deps.locale());
    } catch (error) {
      throw new MindooDBAppAgentToolError(
        "FAILED",
        `The weather service did not answer: ${error instanceof Error ? error.message : String(error)}`,
        "try again in a moment",
      );
    }
  }

  const getContext: MindooDBAppAgentTool = {
    name: "get_context",
    description:
      "What Mindoo Weather shows right now: the location cards in their order (query, place, temporary), " +
      "which card is first on screen (activeCardIndex), and the units the app uses. " +
      'Call it to resolve "here" or "this city" and to know which places the user follows.',
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async execute() {
      const cards = deps.cards();
      return {
        units: deps.units(),
        unitLabels: unitLabels(deps.units()),
        activeCardIndex: cards.length ? Math.min(deps.activeIndex(), cards.length - 1) : null,
        cards: cards.map((card, index) => ({
          index,
          query: card.query,
          place: card.location ? describePlace(card.location) : null,
          temporary: card.temporary,
        })),
      };
    },
  };

  const locationsSearch: MindooDBAppAgentTool = {
    name: "locations_search",
    description:
      "Look up places by name with the Open-Meteo geocoder, best match first. Use it when a name is ambiguous " +
      '("Springfield", "Frankfurt") to pick the right one, then pass its latitude and longitude to ' +
      "weather_forecast_get or weather_location_show. Adding the country to the name narrows the search " +
      '("Frankfurt, Oder").',
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: 'Place name, optionally with region or country, e.g. "Dresden".' },
        limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX, description: `How many places (default ${SEARCH_DEFAULT}).` },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async execute(input) {
      const name = optionalString(input, "name");
      if (!name) invalid("name must be a non-empty string.");
      const limit = optionalInteger(input, "limit", 1, SEARCH_MAX) ?? SEARCH_DEFAULT;
      let places: ResolvedLocation[];
      try {
        places = await deps.searchLocations(name, deps.locale(), limit);
      } catch (error) {
        throw new MindooDBAppAgentToolError(
          "FAILED",
          `The place lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          "try again in a moment",
        );
      }
      return {
        places: places.map((place) => ({ label: placeLabel(place), ...describePlace(place) })),
        ...(places.length ? {} : { hint: "Nothing found. Check the spelling or try the name in another language." }),
      };
    },
  };

  const forecastGet: MindooDBAppAgentTool = {
    name: "forecast_get",
    description:
      "Weather for a place: current conditions and a daily forecast for up to 10 days, optionally hour by hour. " +
      'For "What\'s the weather in Dresden tomorrow?" pass location "Dresden" and date "tomorrow". ' +
      '"today" and "tomorrow" count in the place\'s own time zone; `localTime` in the result says what time it is there. ' +
      "Without location, it uses the card first on screen. Each day has the condition in words, min/max temperature, " +
      "chance of precipitation, UV index and sunrise/sunset; `current` and `airQuality` are included when the range starts today. " +
      "Read-only: it does not change what the app shows (use weather_location_show for that).",
    inputSchema: {
      type: "object",
      properties: {
        location: {
          type: "string",
          description: 'Place name, e.g. "Dresden" or "Springfield, USA". Omit for the card on screen.',
        },
        latitude: { type: "number", description: "With longitude, instead of a name (from weather_locations_search)." },
        longitude: { type: "number" },
        date: {
          type: "string",
          description: '"today", "tomorrow" or a date YYYY-MM-DD within the next 10 days. Default: today.',
        },
        days: {
          type: "integer",
          minimum: 1,
          maximum: FORECAST_DAYS,
          description: "How many days from date. Default: 1 when date is given, otherwise 3.",
        },
        hourly: {
          type: "boolean",
          description: `Also return hour by hour values for the first ${MAX_HOURLY_DAYS} days of the range.`,
        },
        units: {
          type: "string",
          enum: ["metric", "imperial"],
          description: "Default: the units the app shows (see weather_get_context).",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async execute(input) {
      const units = optionalUnits(input) ?? deps.units();
      const dateInput = optionalString(input, "date");
      const days = optionalInteger(input, "days", 1, FORECAST_DAYS) ?? (dateInput ? 1 : 3);
      const hourly = input.hourly === true;
      const place = await pickPlace(input);
      const forecast = await forecastFor(place, units);

      const today = forecast.current.time.slice(0, 10);
      const first = forecast.daily[0]?.date ?? today;
      const last = forecast.daily.at(-1)?.date ?? today;
      let start: string;
      if (!dateInput || dateInput.toLowerCase() === "today") start = today;
      else if (dateInput.toLowerCase() === "tomorrow") start = addDays(today, 1);
      else if (/^\d{4}-\d{2}-\d{2}$/.test(dateInput)) start = dateInput;
      else invalid('date must be "today", "tomorrow" or YYYY-MM-DD.');
      if (start < first || start > last) {
        invalid(
          `The forecast covers ${first} to ${last} (local date at the place is ${today}); ${start} is outside.`,
          "ask for a date in that range",
        );
      }

      const selected = forecast.daily.filter((day) => day.date >= start).slice(0, days);
      const includesToday = selected[0]?.date === today;
      const hourlyDates = new Set(selected.slice(0, MAX_HOURLY_DAYS).map((day) => day.date));

      let airQuality: AirQualitySnapshot | null = null;
      if (includesToday) {
        airQuality = await deps.fetchAirQuality(place, deps.locale()).catch(() => null);
      }

      return {
        place: { label: placeLabel(forecast.location), ...describePlace(forecast.location) },
        localTime: forecast.current.time,
        units: unitLabels(units),
        ...(includesToday ? { current: describeCurrent(forecast, units) } : {}),
        ...(airQuality ? { airQuality: describeAirQuality(airQuality) } : {}),
        days: selected.map((day) => describeDay(day, today)),
        ...(hourly
          ? {
              hourly: forecast.hourly
                .filter((hour) => hourlyDates.has(hour.time.slice(0, 10)))
                .filter((hour) => !includesToday || hour.time >= forecast.current.time.slice(0, 13))
                .map(describeHour),
            }
          : {}),
        ...(selected.length < days ? { note: `The forecast ends on ${last}.` } : {}),
        source: "Open-Meteo",
      };
    },
  };

  const locationShow: MindooDBAppAgentTool = {
    name: "location_show",
    description:
      "Show a place in the app: scrolls to its card, or adds a card for it when the app has none. " +
      "An added card stays until the app restarts; the app's configured locations are not changed " +
      "(the user sets those in Haven's launch parameters). Use it when the user wants to see the weather, " +
      'e.g. "show me Dresden". Pass a name or latitude/longitude from weather_locations_search.',
    inputSchema: {
      type: "object",
      properties: {
        location: { type: "string", description: 'Place name, e.g. "Dresden".' },
        latitude: { type: "number", description: "With longitude, instead of a name." },
        longitude: { type: "number" },
      },
      additionalProperties: false,
    },
    async execute(input) {
      if (!optionalString(input, "location") && !optionalCoordinates(input)) {
        invalid("Pass location or latitude and longitude.");
      }
      const place = await pickPlace(input);
      const { index, added } = await deps.show(place);
      return {
        shown: { index, label: placeLabel(place), added },
        ...(added ? { note: "Added for this launch only; it is gone when the app restarts." } : {}),
      };
    },
  };

  return [getContext, locationsSearch, forecastGet, locationShow];
}

// ── Result shapes ─────────────────────────────────────────────────────

function describeCurrent(forecast: LocationForecast, units: Units) {
  const current = forecast.current;
  const uv = current.uvIndex;
  return {
    time: current.time,
    condition: conditionText(current.weatherCode),
    temperature: current.temperature,
    feelsLike: current.apparentTemperature,
    summary: `${conditionText(current.weatherCode)}, ${formatTemperatureWithUnit(current.temperature, units)}`,
    humidityPercent: current.humidity,
    wind: {
      speed: current.windSpeed,
      fromDirection: windDirectionFromDegrees(current.windDirectionDeg).cardinal,
      degrees: current.windDirectionDeg,
    },
    pressureHpa: current.pressureMsl,
    uvIndex: uv === null ? null : { value: uv, level: englishText(classifyUvIndex(uv).i18nKey) },
    visibilityMeters: current.visibility,
    isDay: current.isDay,
  };
}

function describeDay(day: DailyPoint, today: string) {
  const uv = day.uvIndexMax;
  return {
    date: day.date,
    weekday: weekday(day.date),
    ...(day.date === today ? { relative: "today" } : day.date === addDays(today, 1) ? { relative: "tomorrow" } : {}),
    condition: conditionText(day.weatherCode),
    temperatureMin: day.tempMin,
    temperatureMax: day.tempMax,
    precipitationProbabilityPercent: day.precipitationProbabilityMax,
    uvIndexMax: uv === null ? null : { value: uv, level: englishText(classifyUvIndex(uv).i18nKey) },
    sunrise: day.sunrise,
    sunset: day.sunset,
  };
}

function describeHour(hour: HourlyPoint) {
  return {
    time: hour.time,
    condition: conditionText(hour.weatherCode),
    temperature: hour.temperature,
    precipitationProbabilityPercent: hour.precipitationProbability,
  };
}

function describeAirQuality(snapshot: AirQualitySnapshot) {
  return {
    scale: snapshot.scale === "us" ? "US AQI" : "European AQI",
    index: snapshot.index,
    level: englishText(classifyAqi(snapshot.index, snapshot.scale).i18nKey),
    pm25: snapshot.pm25,
    pm10: snapshot.pm10,
    ozone: snapshot.ozone,
  };
}
