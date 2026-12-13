import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  OPEN_METEO_AIR_QUALITY_API_URL,
  OPEN_METEO_ARCHIVE_API_URL,
  OPEN_METEO_FORECAST_API_URL,
  OPEN_METEO_GEOCODING_API_URL,
} from "./catalog.js";
export {
  OPEN_METEO_AIR_QUALITY_API_URL,
  OPEN_METEO_ARCHIVE_API_URL,
  OPEN_METEO_FORECAST_API_URL,
  OPEN_METEO_GEOCODING_API_URL,
  OPEN_METEO_METHOD,
  OPEN_METEO_TOOLS,
  isCurrentOpenMeteoCatalogEntry,
  isOpenMeteoConnection,
  openMeteoRisk,
} from "./catalog.js";

export type OpenMeteoRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const ISO2_RE = /^[A-Za-z]{2}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMEZONE_RE = /^[A-Za-z0-9_/+:-]{1,64}$/;
const TEMP_UNITS = new Set(["celsius", "fahrenheit"]);
const WIND_UNITS = new Set(["kmh", "mph", "ms", "kn"]);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function assertAllowedKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(params)) {
    if (!allowedSet.has(key)) {
      throw failure(400, "open_meteo_invalid_input", `Unexpected parameter "${key}".`);
    }
  }
}

function requireCoord(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw failure(400, "open_meteo_invalid_input", `${field} must be a finite number between ${min} and ${max}.`);
  }
  return value;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(400, "open_meteo_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function requireCalendarDate(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw failure(400, "open_meteo_invalid_input", `${field} must be a YYYY-MM-DD date string.`);
  }
  const trimmed = value.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) {
    throw failure(400, "open_meteo_invalid_input", `${field} must be a valid YYYY-MM-DD date.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw failure(400, "open_meteo_invalid_input", `${field} is not a valid calendar date.`);
  }
  return trimmed;
}

function optionalTimezone(value: unknown): string {
  if (value === undefined) return "auto";
  if (typeof value !== "string" || !TIMEZONE_RE.test(value.trim())) {
    throw failure(400, "open_meteo_invalid_input", "timezone must be 'auto' or a valid IANA timezone identifier.");
  }
  return value.trim();
}

function optionalTempUnit(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !TEMP_UNITS.has(value)) {
    throw failure(400, "open_meteo_invalid_input", "temperatureUnit must be 'celsius' or 'fahrenheit'.");
  }
  return value;
}

function optionalWindUnit(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !WIND_UNITS.has(value)) {
    throw failure(400, "open_meteo_invalid_input", "windSpeedUnit must be 'kmh', 'mph', 'ms', or 'kn'.");
  }
  return value;
}

export function openMeteoClient(
  headers: Record<string, string>,
  request: OpenMeteoRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const wireRequest: OpenMeteoRequest = (rawUrl, init) => {
    const outHeaders: Record<string, string> = {};
    const rawHeaders = init.headers;
    if (rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders) && !(rawHeaders instanceof Headers)) {
      for (const [key, value] of Object.entries(rawHeaders as Record<string, string>)) {
        if (key.toLowerCase() === "authorization") continue;
        outHeaders[key] = value;
      }
    }
    return request(rawUrl, { ...init, headers: outHeaders });
  };

  function makeTransport(baseUrl: string) {
    return createGovernedRestTransport({
      headers: { ...headers, Authorization: "Bearer open-meteo-public" },
      request: wireRequest,
      baseUrl,
      maxBytes: MAX_BYTES,
      signal,
      deadlineAt,
      defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
      errors: {
        credentialMissing: {
          code: "open_meteo_credential_missing",
          message: "Open-Meteo transport initialization failed.",
        },
        invalidEndpoint: { code: "open_meteo_invalid_endpoint", message: "Unexpected Open-Meteo endpoint." },
        deadlineExceeded: { code: "open_meteo_deadline_exceeded", message: "The Open-Meteo request timed out." },
        inputLimit: { code: "open_meteo_input_limit", message: "The Open-Meteo request exceeds 4 MiB." },
        outputLimit: { code: "open_meteo_output_limit", message: "Open-Meteo's response exceeded 4 MiB." },
        outcomeUnknown: {
          code: "open_meteo_outcome_unknown",
          transportMessage: () => "Open-Meteo could not be reached. Retry the read request.",
          serverErrorMessage: "Open-Meteo reported a server error.",
          interruptedMessage: "Open-Meteo's response was interrupted.",
          unparseableWriteMessage: "Open-Meteo returned an unreadable response.",
        },
        invalidResponse: { code: "open_meteo_invalid_response", message: "Open-Meteo returned an invalid response." },
        httpError: (responseStatus) => {
          const status = [400, 404, 429].includes(responseStatus) ? responseStatus : 502;
          return failure(
            status,
            "open_meteo_request_failed",
            status === 429
              ? "Open-Meteo rate limited this request. Wait before retrying."
              : "Open-Meteo could not complete this request. Check the arguments and retry.",
          );
        },
      },
    });
  }

  const forecastTransport = makeTransport(OPEN_METEO_FORECAST_API_URL);
  const geocodingTransport = makeTransport(OPEN_METEO_GEOCODING_API_URL);
  const airQualityTransport = makeTransport(OPEN_METEO_AIR_QUALITY_API_URL);
  const archiveTransport = makeTransport(OPEN_METEO_ARCHIVE_API_URL);

  async function getJson(
    transport: ReturnType<typeof makeTransport>,
    path: string,
    query: Record<string, string | number | undefined>,
  ): Promise<Record<string, unknown>> {
    const res = await transport.send({ method: "GET", path, query });
    if (!res.body || typeof res.body !== "object" || Array.isArray(res.body)) {
      throw failure(502, "open_meteo_invalid_response", "Open-Meteo returned an unexpected payload.");
    }
    const payload = res.body as Record<string, unknown>;
    if (payload.error === true) {
      const reason = asNonEmptyString(payload.reason) ?? "Open-Meteo rejected the request.";
      throw failure(400, "open_meteo_request_failed", `Open-Meteo error: ${reason.slice(0, 240)}`);
    }
    return payload;
  }

  return {
    async probe(): Promise<{ ok: boolean; latitude: number; longitude: number }> {
      const payload = await getJson(forecastTransport, "/forecast", {
        latitude: 0,
        longitude: 0,
        current: "temperature_2m",
        forecast_days: 1,
      });
      if (typeof payload.latitude !== "number" || typeof payload.longitude !== "number") {
        throw failure(502, "open_meteo_invalid_response", "Open-Meteo probe returned an unexpected payload.");
      }
      return { ok: true, latitude: payload.latitude, longitude: payload.longitude };
    },

    async invoke(name: string, parameters: unknown): Promise<unknown> {
      const params = record(parameters);

      switch (name) {
        case "open_meteo_geocode_location": {
          assertAllowedKeys(params, ["name", "count", "language", "countryCode"]);
          if (typeof params.name !== "string" || !params.name.trim() || params.name.trim().length > 200) {
            throw failure(400, "open_meteo_invalid_input", "name must be a non-empty string up to 200 characters.");
          }
          const count = optionalInt(params.count, "count", 1, 20) ?? 5;
          let language = "en";
          if (params.language !== undefined) {
            if (typeof params.language !== "string" || !ISO2_RE.test(params.language.trim())) {
              throw failure(400, "open_meteo_invalid_input", "language must be a 2-letter ISO code.");
            }
            language = params.language.trim().toLowerCase();
          }
          let countryCode: string | undefined;
          if (params.countryCode !== undefined) {
            if (typeof params.countryCode !== "string" || !ISO2_RE.test(params.countryCode.trim())) {
              throw failure(400, "open_meteo_invalid_input", "countryCode must be a 2-letter ISO code.");
            }
            countryCode = params.countryCode.trim().toUpperCase();
          }

          const payload = await getJson(geocodingTransport, "/search", {
            name: params.name.trim(),
            count,
            language,
            countryCode,
            format: "json",
          });
          const rawResults = Array.isArray(payload.results) ? payload.results : [];
          return geocodingTransport.sanitize({
            count: rawResults.length,
            results: rawResults.map((item) => {
              const row = record(item);
              return {
                id: typeof row.id === "number" ? row.id : null,
                name: asNonEmptyString(row.name) ?? null,
                latitude: typeof row.latitude === "number" ? row.latitude : null,
                longitude: typeof row.longitude === "number" ? row.longitude : null,
                elevation: typeof row.elevation === "number" ? row.elevation : null,
                countryCode: asNonEmptyString(row.country_code) ?? null,
                country: asNonEmptyString(row.country) ?? null,
                admin1: asNonEmptyString(row.admin1) ?? null,
                timezone: asNonEmptyString(row.timezone) ?? null,
                population: typeof row.population === "number" ? row.population : null,
              };
            }),
          });
        }

        case "open_meteo_get_forecast": {
          assertAllowedKeys(params, [
            "latitude",
            "longitude",
            "forecastDays",
            "temperatureUnit",
            "windSpeedUnit",
            "timezone",
          ]);
          const latitude = requireCoord(params.latitude, "latitude", -90, 90);
          const longitude = requireCoord(params.longitude, "longitude", -180, 180);
          const forecastDays = optionalInt(params.forecastDays, "forecastDays", 1, 16) ?? 7;
          const temperatureUnit = optionalTempUnit(params.temperatureUnit);
          const windSpeedUnit = optionalWindUnit(params.windSpeedUnit);
          const timezone = optionalTimezone(params.timezone);

          const payload = await getJson(forecastTransport, "/forecast", {
            latitude,
            longitude,
            current: "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m",
            daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max",
            forecast_days: forecastDays,
            temperature_unit: temperatureUnit,
            wind_speed_unit: windSpeedUnit,
            timezone,
          });
          return forecastTransport.sanitize({
            latitude: typeof payload.latitude === "number" ? payload.latitude : latitude,
            longitude: typeof payload.longitude === "number" ? payload.longitude : longitude,
            elevation: typeof payload.elevation === "number" ? payload.elevation : null,
            timezone: asNonEmptyString(payload.timezone) ?? null,
            currentUnits: payload.current_units ?? null,
            current: payload.current ?? null,
            dailyUnits: payload.daily_units ?? null,
            daily: payload.daily ?? null,
          });
        }

        case "open_meteo_get_air_quality": {
          assertAllowedKeys(params, ["latitude", "longitude", "forecastDays", "timezone"]);
          const latitude = requireCoord(params.latitude, "latitude", -90, 90);
          const longitude = requireCoord(params.longitude, "longitude", -180, 180);
          const forecastDays = optionalInt(params.forecastDays, "forecastDays", 1, 5) ?? 1;
          const timezone = optionalTimezone(params.timezone);

          const payload = await getJson(airQualityTransport, "/air-quality", {
            latitude,
            longitude,
            current: "us_aqi,european_aqi,pm10,pm2_5,ozone,nitrogen_dioxide",
            forecast_days: forecastDays,
            timezone,
          });
          return airQualityTransport.sanitize({
            latitude: typeof payload.latitude === "number" ? payload.latitude : latitude,
            longitude: typeof payload.longitude === "number" ? payload.longitude : longitude,
            elevation: typeof payload.elevation === "number" ? payload.elevation : null,
            timezone: asNonEmptyString(payload.timezone) ?? null,
            currentUnits: payload.current_units ?? null,
            current: payload.current ?? null,
          });
        }

        case "open_meteo_get_historical_weather": {
          assertAllowedKeys(params, [
            "latitude",
            "longitude",
            "startDate",
            "endDate",
            "temperatureUnit",
            "windSpeedUnit",
            "timezone",
          ]);
          const latitude = requireCoord(params.latitude, "latitude", -90, 90);
          const longitude = requireCoord(params.longitude, "longitude", -180, 180);
          const startDate = requireCalendarDate(params.startDate, "startDate");
          const endDate = requireCalendarDate(params.endDate, "endDate");
          if (startDate > endDate) {
            throw failure(400, "open_meteo_invalid_input", "startDate cannot be after endDate.");
          }
          const temperatureUnit = optionalTempUnit(params.temperatureUnit);
          const windSpeedUnit = optionalWindUnit(params.windSpeedUnit);
          const timezone = optionalTimezone(params.timezone);

          const payload = await getJson(archiveTransport, "/archive", {
            latitude,
            longitude,
            start_date: startDate,
            end_date: endDate,
            daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max",
            temperature_unit: temperatureUnit,
            wind_speed_unit: windSpeedUnit,
            timezone,
          });
          return archiveTransport.sanitize({
            latitude: typeof payload.latitude === "number" ? payload.latitude : latitude,
            longitude: typeof payload.longitude === "number" ? payload.longitude : longitude,
            elevation: typeof payload.elevation === "number" ? payload.elevation : null,
            timezone: asNonEmptyString(payload.timezone) ?? null,
            dailyUnits: payload.daily_units ?? null,
            daily: payload.daily ?? null,
          });
        }

        default:
          throw failure(404, "open_meteo_unknown_tool", `Unknown Open-Meteo tool "${name}".`);
      }
    },
  };
}
