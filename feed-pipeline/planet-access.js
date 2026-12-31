// What of the new app's weather a token may have. Everybody gets the present: the frame that has begun and those to come, the newest picture of the radars, the
// airports, the lines. The past day, fine dust, the last hours of the radar and the fine temperatures over the USA belong to a licence, and so does all under
// planet/pro/. The files are told apart by their names, which carry the hour they are of; so nothing has to be packed twice, and no app is trusted with it.

const HOUR = 3600;
/** Frames are three hours apart: that which has begun may be so old, and an app may be a little late. */
const FRAME_AGE = 4 * HOUR;
/** A picture of the radars that was the newest a short while ago. */
const RADAR_AGE = HOUR;

export const hasLicence = (auth) => auth.kind === "jwt" && auth.plan === "pro";

/** What everybody may read, whole or shortened. */
const LISTS = new Set(["planet/manifest.json", "planet/radar.json", "planet/lines.json", "planet/typhoons.json"]);

/** Whether an object needs a licence at this moment. */
export function needsLicence(key, nowSec = Date.now() / 1000) {
  if (!key.startsWith("planet/")) return key.startsWith("pro-assets/");
  if (key.startsWith("planet/pro/") || key === "planet/fine.json") return true;
  // Lists are not refused but shortened
  if (LISTS.has(key)) return false;
  const file = /^planet\/1\/([^/]+)$/.exec(key)?.[1];
  // What is not known here is not given away: another version of the format, another folder, another list
  if (!file) return true;
  const frame = /^(\d+)-[eg]\d+\.syn$/.exec(file);
  if (frame) return Number(frame[1]) < nowSec - FRAME_AGE;
  const radar = /^radar-(?:open|all)-(\d+)\.syn$/.exec(file);
  if (radar) return Number(radar[1]) < nowSec - RADAR_AGE;
  // Of a kind that is not known here: rather not
  return !/^airports-\d+\.gz$/.test(file);
}

/** The lists as somebody without a licence gets them; null for one that is the same for all. */
export function shortened(key, list, nowSec = Date.now() / 1000) {
  if (!list || typeof list !== "object") return null;
  if (key === "planet/manifest.json") {
    return { ...list, frames: (list.frames || []).filter((f) => f && Number(f.valid) >= nowSec - FRAME_AGE), dust: [] };
  }
  if (key === "planet/radar.json") {
    const out = { ...list };
    for (const kind of ["open", "all"]) {
      if (out[kind] && typeof out[kind] === "object") { const { past: _past, ...rest } = out[kind]; out[kind] = rest; }
    }
    return out;
  }
  return null;
}

export const isShortened = (key) => key === "planet/manifest.json" || key === "planet/radar.json";
