import { analyticsPath, type AnalyticsEvent, type AnalyticsProperties } from "./analytics";

declare const __POSTHOG_KEY__: string;

const ALLOWED_KEYS = new Set(["source", "paid", "step"]);
const ID_KEY = "hi_ph_id";
const ENDPOINT = "/__h/e/";

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function getDistinctId(): string {
  try {
    const existing = localStorage.getItem(ID_KEY);
    if (existing) return existing;
    const created = randomId();
    localStorage.setItem(ID_KEY, created);
    return created;
  } catch {
    return randomId();
  }
}

function sendEvent(
  token: string,
  distinctId: string,
  event: string,
  custom?: AnalyticsProperties,
): void {
  const path = analyticsPath(location.pathname);
  const properties: Record<string, unknown> = {
    token,
    distinct_id: distinctId,
    $device_id: distinctId,
    $lib: "web",
    $insert_id: randomId(),
    $process_person_profile: false,
    $current_url: location.origin + path,
    $pathname: path,
    $host: location.host,
    $screen_height: screen.height,
    $screen_width: screen.width,
    $viewport_height: innerHeight,
    $viewport_width: innerWidth,
  };
  if (custom) {
    for (const [key, value] of Object.entries(custom)) {
      if (ALLOWED_KEYS.has(key) && value !== undefined) properties[key] = value;
    }
  }
  if (document.referrer) {
    try {
      const referrer = new URL(document.referrer);
      properties.$referrer = referrer.origin;
      properties.$referring_domain = referrer.hostname;
    } catch {}
  }

  const payload = JSON.stringify({
    api_key: token,
    event,
    properties,
    timestamp: new Date().toISOString(),
  });

  try {
    if (navigator.sendBeacon?.(ENDPOINT, new Blob([payload], { type: "application/json" }))) return;
  } catch {}
  fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
    keepalive: true,
  }).catch(() => {});
}

function startAnalytics() {
  if (
    !__POSTHOG_KEY__ ||
    location.origin !== "https://hi.new" ||
    window.hiAnalyticsLoaded ||
    navigator.webdriver
  ) {
    return;
  }
  window.hiAnalyticsLoaded = true;
  const distinctId = getDistinctId();
  window.hiTrack = (event: AnalyticsEvent, properties?: AnalyticsProperties) => {
    try {
      sendEvent(__POSTHOG_KEY__, distinctId, event, properties);
    } catch {}
  };
  sendEvent(__POSTHOG_KEY__, distinctId, "$pageview");
  const queued = window.hiAnalyticsQueue ?? [];
  window.hiAnalyticsQueue = [];
  for (const [event, properties] of queued) window.hiTrack(event, properties);
}

try { startAnalytics(); } catch { /* Analytics failures must not interrupt the app. */ }
