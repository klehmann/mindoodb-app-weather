import { MindooDBAppAgentToolError } from "mindoodb-app-sdk";
import { describe, expect, it, vi } from "vitest";

import type { AirQualitySnapshot, LocationForecast, ResolvedLocation } from "@/domain/types";
import { GeocodingError } from "@/services/geocoding";

import { createWeatherAgentTools, type WeatherAgentCard, type WeatherAgentDeps } from "./weatherAgentTools";

const dresden: ResolvedLocation = {
  query: "Dresden",
  displayName: "Dresden",
  admin1: "Sachsen",
  country: "Deutschland",
  countryCode: "DE",
  latitude: 51.05,
  longitude: 13.74,
  timezone: "Europe/Berlin",
};
const berlin: ResolvedLocation = { ...dresden, query: "Berlin", displayName: "Berlin", admin1: "Berlin", latitude: 52.52, longitude: 13.41 };

function day(date: string, code: number, min: number, max: number) {
  return {
    date,
    weatherCode: code,
    tempMin: min,
    tempMax: max,
    precipitationProbabilityMax: 40,
    uvIndexMax: 1.2,
    sunrise: `${date}T07:40`,
    sunset: `${date}T16:00`,
  };
}

function forecastFor(location: ResolvedLocation): LocationForecast {
  const daily = ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"].map(
    (date, i) => day(date, i === 1 ? 61 : 3, -1 + i, 4 + i),
  );
  return {
    location,
    current: {
      time: "2026-11-29T10:45",
      temperature: 2.4,
      apparentTemperature: -1.1,
      humidity: 81,
      windSpeed: 12,
      windDirectionDeg: 250,
      pressureMsl: 1012,
      surfacePressure: 990,
      uvIndex: 0.5,
      visibility: 12000,
      isDay: true,
      weatherCode: 3,
    },
    hourly: ["2026-11-29T09:00", "2026-11-29T10:00", "2026-11-29T11:00", "2026-11-30T08:00"].map((time) => ({
      time,
      temperature: 2,
      weatherCode: 61,
      precipitationProbability: 70,
      uvIndex: 0,
    })),
    daily,
    fetchedAt: 0,
  };
}

const airQuality: AirQualitySnapshot = { scale: "european", index: 18, pm25: 5, pm10: 9, ozone: 40, no2: 10, so2: 1, co: 150, fetchedAt: 0 };

function setup(cards: WeatherAgentCard[] = [{ query: "Berlin", location: berlin, temporary: false }]) {
  const deps = {
    locale: () => "de" as const,
    units: () => "metric" as const,
    cards: () => cards,
    activeIndex: () => 0,
    show: vi.fn(async () => ({ index: 1, added: true })),
    resolveLocation: vi.fn(async (query: string) => {
      if (query.toLowerCase().startsWith("dresden")) return dresden;
      if (query === "Berlin") return berlin;
      throw new GeocodingError(`No geocoding result for "${query}"`, "notFound");
    }),
    searchLocations: vi.fn(async () => [dresden, { ...dresden, admin1: "Ohio", country: "USA", latitude: 39.4, longitude: -81.9 }]),
    fetchForecast: vi.fn(async (location: ResolvedLocation) => forecastFor(location)),
    fetchAirQuality: vi.fn(async () => airQuality),
  } satisfies WeatherAgentDeps;
  const tools = createWeatherAgentTools(deps);
  const call = (name: string, input: Record<string, unknown> = {}) => tools.find((tool) => tool.name === name)!.execute(input);
  return { deps, call };
}

describe("weather_forecast_get", () => {
  it("answers 'weather in Dresden tomorrow' in one call", async () => {
    const { call, deps } = setup();
    const result = (await call("forecast_get", { location: "Dresden", date: "tomorrow" })) as Record<string, any>;
    expect(deps.resolveLocation).toHaveBeenCalledWith("Dresden", "de");
    expect(result.place.label).toBe("Dresden, Sachsen, Deutschland");
    expect(result.days).toEqual([
      expect.objectContaining({ date: "2026-11-30", relative: "tomorrow", weekday: "Monday", condition: "Light rain", temperatureMin: 0, temperatureMax: 5 }),
    ]);
    // Tomorrow alone: no current conditions or air quality.
    expect(result.current).toBeUndefined();
    expect(result.airQuality).toBeUndefined();
    expect(result.units.temperature).toBe("°C");
  });

  it("uses the card on screen and includes current conditions for today", async () => {
    const { call } = setup();
    const result = (await call("forecast_get", { hourly: true })) as Record<string, any>;
    expect(result.place.name).toBe("Berlin");
    expect(result.days.map((d: { date: string }) => d.date)).toEqual(["2026-11-29", "2026-11-30", "2026-12-01"]);
    expect(result.current).toMatchObject({ condition: "Overcast", summary: "Overcast, 2°C", wind: { fromDirection: "W" } });
    expect(result.airQuality).toMatchObject({ scale: "European AQI", index: 18, level: "Good" });
    // Hours already past are left out.
    expect(result.hourly.map((h: { time: string }) => h.time)).toEqual(["2026-11-29T10:00", "2026-11-29T11:00", "2026-11-30T08:00"]);
  });

  it("refuses a date outside the forecast", async () => {
    const { call } = setup();
    await expect(call("forecast_get", { location: "Dresden", date: "2027-01-10" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("2026-11-29 to 2026-12-08"),
    });
  });

  it("says when a place does not exist", async () => {
    const { call } = setup();
    const error = await call("forecast_get", { location: "Atlantis" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MindooDBAppAgentToolError);
    expect(error).toMatchObject({ code: "NOT_FOUND" });
  });

  it("treats placeholder coordinates as not set", async () => {
    const { call, deps } = setup();
    await call("forecast_get", { location: "Dresden", latitude: 0, longitude: 0, days: 0 });
    expect(deps.resolveLocation).toHaveBeenCalled();
  });

  it("takes coordinates instead of a name", async () => {
    const { call, deps } = setup();
    await call("forecast_get", { latitude: 39.4, longitude: -81.9 });
    expect(deps.resolveLocation).not.toHaveBeenCalled();
    expect(deps.fetchForecast).toHaveBeenCalledWith(expect.objectContaining({ latitude: 39.4, longitude: -81.9 }), "metric", "de");
  });
});

describe("the other tools", () => {
  it("weather_get_context lists the cards", async () => {
    const { call } = setup([
      { query: "Berlin", location: berlin, temporary: false },
      { query: "Nowhere", location: null, temporary: false },
    ]);
    expect(await call("get_context")).toMatchObject({
      units: "metric",
      activeCardIndex: 0,
      cards: [
        { index: 0, query: "Berlin", place: { name: "Berlin" }, temporary: false },
        { index: 1, query: "Nowhere", place: null },
      ],
    });
  });

  it("weather_locations_search returns labelled places", async () => {
    const { call } = setup();
    const result = (await call("locations_search", { name: "Dresden" })) as { places: Array<{ label: string }> };
    expect(result.places.map((p) => p.label)).toEqual(["Dresden, Sachsen, Deutschland", "Dresden, Ohio, USA"]);
  });

  it("weather_location_show shows the looked-up place", async () => {
    const { call, deps } = setup();
    expect(await call("location_show", { location: "Dresden" })).toMatchObject({ shown: { index: 1, added: true } });
    expect(deps.show).toHaveBeenCalledWith(dresden);
    await expect(call("location_show", {})).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
