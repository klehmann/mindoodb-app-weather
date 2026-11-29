# Working with Mindoo Weather

Mindoo Weather shows weather cards for a list of places, with data from the free Open-Meteo service. It has no database: the tools look places up and read forecasts live. The app's tools appear only while it runs; parameter details are in each tool's description.

## Typical steps

- "What's the weather in Dresden tomorrow?": `weather_forecast_get` with `location` "Dresden" and `date` "tomorrow". One call is enough.
- "This weekend", "next Friday": first `weather_forecast_get` without `date` to learn `localTime` at the place, work out the dates, then ask for that range with `date` (YYYY-MM-DD) and `days`.
- "Here" or "this city": `weather_get_context` names the cards and which one is on screen; `weather_forecast_get` without `location` uses that card.
- "Show me Paris": `weather_location_show`. It scrolls to an existing card or adds one until the app restarts.

## Places

A name is looked up with the geocoder, which takes the best match. For names that exist more than once ("Springfield", "Frankfurt"), call `weather_locations_search`, pick the right `place` (or ask the user) and pass its `latitude` and `longitude`. Read the place's `label` back so the user knows which one you used.

## Reading the result

- `today` and `tomorrow` are dates at the place, in its time zone, not the user's.
- `current` and `airQuality` are only there when the range starts today.
- Temperatures, wind and precipitation are in the units under `units` (the app's units unless you pass `units`).
- `condition` is in English; answer in the user's language.
- The forecast reaches 10 days ahead. There is no weather from the past.

## Pitfalls

- Do not change the app's configured places: they are Haven launch parameters the user sets. Cards from `weather_location_show` are temporary.
- If the weather service fails, the tool returns FAILED; try once more, then tell the user.
