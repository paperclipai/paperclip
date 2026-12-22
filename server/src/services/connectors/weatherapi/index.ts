import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { WEATHERAPI_API_URL, weatherapiOperations } from "./catalog.js";
export {
  WEATHERAPI_API_URL,
  WEATHERAPI_METHOD,
  WEATHERAPI_TOOLS,
  weatherapiRisk,
  isCurrentWeatherApiCatalogEntry,
  isWeatherApiConnection,
} from "./catalog.js";

export type WeatherApiRequest = GovernedRestRequest;
const MAX_BYTES = 4 * 1024 * 1024;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const optionalString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const optionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function expectObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "weatherapi_invalid_response", "WeatherAPI returned an invalid response.");
  }
  return value;
}

function summarizeLocation(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  const name = optionalString(item.name);
  if (!name) {
    throw failure(502, "weatherapi_invalid_response", "WeatherAPI location record is missing name.");
  }
  return {
    id: optionalNumber(item.id),
    name,
    region: optionalString(item.region),
    country: optionalString(item.country),
    lat: optionalNumber(item.lat),
    lon: optionalNumber(item.lon),
    tzId: optionalString(item.tz_id),
    localtime: optionalString(item.localtime),
    localtimeEpoch: optionalNumber(item.localtime_epoch),
    url: optionalString(item.url),
  };
}

function summarizeCurrent(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  const cond = record(item.condition);
  return {
    lastUpdated: optionalString(item.last_updated),
    tempC: optionalNumber(item.temp_c),
    tempF: optionalNumber(item.temp_f),
    feelslikeC: optionalNumber(item.feelslike_c),
    feelslikeF: optionalNumber(item.feelslike_f),
    condition: optionalString(cond.text),
    conditionCode: optionalNumber(cond.code),
    isDay: optionalNumber(item.is_day) === 1,
    windKph: optionalNumber(item.wind_kph),
    windMph: optionalNumber(item.wind_mph),
    windDir: optionalString(item.wind_dir),
    humidity: optionalNumber(item.humidity),
    cloud: optionalNumber(item.cloud),
    precipMm: optionalNumber(item.precip_mm),
    visKm: optionalNumber(item.vis_km),
    uv: optionalNumber(item.uv),
    airQuality: isPlainObject(item.air_quality) ? item.air_quality : null,
  };
}

function summarizeForecastDay(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  const day = expectObject(item.day);
  const astro = record(item.astro);
  const cond = record(day.condition);
  return {
    date: optionalString(item.date),
    maxTempC: optionalNumber(day.maxtemp_c),
    minTempC: optionalNumber(day.mintemp_c),
    avgTempC: optionalNumber(day.avgtemp_c),
    maxTempF: optionalNumber(day.maxtemp_f),
    minTempF: optionalNumber(day.mintemp_f),
    totalPrecipMm: optionalNumber(day.totalprecip_mm),
    chanceOfRain: optionalNumber(day.daily_chance_of_rain),
    chanceOfSnow: optionalNumber(day.daily_chance_of_snow),
    condition: optionalString(cond.text),
    uv: optionalNumber(day.uv),
    sunrise: optionalString(astro.sunrise),
    sunset: optionalString(astro.sunset),
  };
}

function summarizeAlert(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  return {
    headline: optionalString(item.headline),
    severity: optionalString(item.severity),
    urgency: optionalString(item.urgency),
    areas: optionalString(item.areas),
    event: optionalString(item.event),
    effective: optionalString(item.effective),
    expires: optionalString(item.expires),
  };
}

function summarizeAstronomy(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  const astro = expectObject(item.astro);
  return {
    sunrise: optionalString(astro.sunrise),
    sunset: optionalString(astro.sunset),
    moonrise: optionalString(astro.moonrise),
    moonset: optionalString(astro.moonset),
    moonPhase: optionalString(astro.moon_phase),
    moonIllumination: optionalNumber(astro.moon_illumination),
    isMoonUp: optionalNumber(astro.is_moon_up) === 1,
    isSunUp: optionalNumber(astro.is_sun_up) === 1,
  };
}

export function weatherapiClient(
  headers: Record<string, string>,
  request: WeatherApiRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  if (!rawAuth || !/^Bearer [^\r\n]+$/.test(rawAuth)) {
    throw failure(422, "weatherapi_credential_missing", "Reconnect WeatherAPI to restore its API key.");
  }
  const apiKey = rawAuth.slice(7).trim();
  if (!apiKey) {
    throw failure(422, "weatherapi_credential_missing", "Reconnect WeatherAPI to restore its API key.");
  }

  const wrappedRequest: WeatherApiRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("Authorization");
    const parsed = new URL(url);
    parsed.searchParams.set("key", apiKey);
    return request(parsed.toString(), {
      ...init,
      headers: reqHeaders,
    });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wrappedRequest,
    baseUrl: WEATHERAPI_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "User-Agent": "Paperclip",
    },
    errors: {
      credentialMissing: {
        code: "weatherapi_credential_missing",
        message: "Reconnect WeatherAPI to restore its API key.",
      },
      invalidEndpoint: {
        code: "weatherapi_invalid_endpoint",
        message: "Unexpected WeatherAPI endpoint.",
      },
      deadlineExceeded: {
        code: "weatherapi_deadline_exceeded",
        message: "The WeatherAPI request timed out. Retry when ready.",
      },
      inputLimit: {
        code: "weatherapi_input_limit",
        message: "The WeatherAPI request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "weatherapi_output_limit",
        message: "WeatherAPI's response exceeded 4 MiB. Request fewer forecast days.",
      },
      outcomeUnknown: {
        code: "weatherapi_outcome_unknown",
        transportMessage: () => "WeatherAPI did not return a result. Retry when ready.",
        serverErrorMessage: "WeatherAPI reported a server error. Retry when ready.",
        interruptedMessage: "WeatherAPI's response was interrupted. Retry when ready.",
        unparseableWriteMessage: "WeatherAPI returned an unreadable response.",
      },
      invalidResponse: {
        code: "weatherapi_invalid_response",
        message: "WeatherAPI returned an invalid response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "weatherapi_request_failed",
          status === 401 || status === 403
            ? "WeatherAPI denied access. Check the API key and plan limits, then reconnect."
            : status === 429
              ? "WeatherAPI rate limited this request. Wait before retrying."
              : status === 400
                ? "WeatherAPI could not resolve the requested location or query parameters."
                : "WeatherAPI could not complete this request. Retry when ready.",
        );
      },
    },
  });

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: "/timezone.json?q=London" });
      const body = expectObject(transport.sanitize(res.body));
      const loc = summarizeLocation(body.location);
      return {
        ok: true,
        location: loc.name,
        tzId: loc.tzId,
      };
    },

    async invoke(name: string, parameters: unknown) {
      const op = weatherapiOperations.find((entry) => entry.name === name);
      if (!op) throw failure(404, "weatherapi_unknown_tool", `Unknown WeatherAPI tool: ${name}`);
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw failure(400, "weatherapi_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid arguments.");
      }
      const args = parsed.data as Record<string, unknown>;

      switch (name) {
        case "weatherapi_get_current": {
          const params = new URLSearchParams({
            q: args.query as string,
            aqi: args.includeAirQuality === true ? "yes" : "no",
          });
          const res = await transport.send({ method: "GET", path: `/current.json?${params.toString()}` });
          const body = expectObject(res.body);
          return transport.sanitize({
            location: summarizeLocation(body.location),
            current: summarizeCurrent(body.current),
          });
        }

        case "weatherapi_get_forecast": {
          const days = (args.days as number | undefined) ?? 3;
          const params = new URLSearchParams({
            q: args.query as string,
            days: String(days),
            aqi: args.includeAirQuality === true ? "yes" : "no",
            alerts: args.includeAlerts === true ? "yes" : "no",
          });
          const res = await transport.send({ method: "GET", path: `/forecast.json?${params.toString()}` });
          const body = expectObject(res.body);
          const forecastObj = expectObject(body.forecast);
          if (!Array.isArray(forecastObj.forecastday)) {
            throw failure(502, "weatherapi_invalid_response", "WeatherAPI forecast response is missing forecastday array.");
          }
          let alerts: Record<string, unknown>[] = [];
          if (args.includeAlerts === true) {
            const alertsObj = expectObject(body.alerts);
            if (!Array.isArray(alertsObj.alert)) {
              throw failure(502, "weatherapi_invalid_response", "WeatherAPI forecast response is missing alerts.alert array.");
            }
            alerts = alertsObj.alert.map(summarizeAlert);
          } else if (isPlainObject(body.alerts) && Array.isArray(body.alerts.alert)) {
            alerts = body.alerts.alert.map(summarizeAlert);
          }
          return transport.sanitize({
            location: summarizeLocation(body.location),
            current: summarizeCurrent(body.current),
            forecastDays: forecastObj.forecastday.map(summarizeForecastDay),
            alerts,
          });
        }

        case "weatherapi_search_locations": {
          const params = new URLSearchParams({ q: args.query as string });
          const res = await transport.send({ method: "GET", path: `/search.json?${params.toString()}` });
          if (!Array.isArray(res.body)) {
            throw failure(502, "weatherapi_invalid_response", "WeatherAPI search response must be an array.");
          }
          return transport.sanitize({
            locations: res.body.map(summarizeLocation),
          });
        }

        case "weatherapi_get_astronomy": {
          const params = new URLSearchParams({ q: args.query as string });
          if (typeof args.date === "string") params.set("dt", args.date);
          const res = await transport.send({ method: "GET", path: `/astronomy.json?${params.toString()}` });
          const body = expectObject(res.body);
          return transport.sanitize({
            location: summarizeLocation(body.location),
            astronomy: summarizeAstronomy(body.astronomy),
          });
        }

        case "weatherapi_get_timezone": {
          const params = new URLSearchParams({ q: args.query as string });
          const res = await transport.send({ method: "GET", path: `/timezone.json?${params.toString()}` });
          const body = expectObject(res.body);
          return transport.sanitize({
            location: summarizeLocation(body.location),
          });
        }

        default:
          throw failure(404, "weatherapi_unknown_tool", `Unknown WeatherAPI tool: ${name}`);
      }
    },
  };
}
