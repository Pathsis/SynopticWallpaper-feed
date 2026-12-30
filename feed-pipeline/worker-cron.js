// Cloudflare Worker cron dispatcher for the SynopticWallpaper feed workflows.
// Deployed as Worker `synoptic-feed-cron` (account <CLOUDFLARE_ACCOUNT_ID>).
// Cron `*/5 * * * *`: dispatch radar every 5 min, models every 15 min (UTC minute % 15 == 0).
// Secret binding required on the Worker: GITHUB_TOKEN (GitHub token with Actions write on the feed repo).
const FEED_REPO = "Pathsis/SynopticWallpaper-feed";
const DISPATCH_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;

async function dispatchWorkflow(env, workflow, inputs) {
  if (!env.GITHUB_TOKEN) {
    throw new Error("GITHUB_TOKEN secret binding is missing");
  }
  const url = `https://api.github.com/repos/${FEED_REPO}/actions/workflows/${workflow}/dispatches`;
  let lastError;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "synoptic-feed-cron-worker",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main", inputs }),
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      });
    } catch (error) {
      lastError = new Error(`${workflow} dispatch network error: ${error?.message || error}`);
      console.error(lastError.message);
      continue;
    }
    if (response.ok) return true;
    const text = await response.text().catch(() => "");
    lastError = new Error(`${workflow} dispatch failed (${response.status}): ${text.slice(0, 200)}`);
    // Only throttling and server errors are retried; other 4xx responses are permanent failures.
    if (response.status !== 429 && response.status < 500) {
      throw lastError;
    }
    console.error(lastError.message);
  }
  throw lastError || new Error(`${workflow} dispatch failed`);
}

export default {
  async scheduled(event, env, _ctx) {
    const now = new Date(event.scheduledTime || Date.now());
    const minute = now.getUTCMinutes();
    const jobs = [
      dispatchWorkflow(env, "feed-radar.yml", { force: "false" }),
    ];
    // The whole Earth for the new app: five minutes past the quarter, when the airports' reports of the hour and the half hour are in
    if (minute % 15 === 5) jobs.push(dispatchWorkflow(env, "feed-planet.yml", {}));
    // Its radars, every ten minutes: RainViewer has a new picture then
    if (minute % 10 === 5) jobs.push(dispatchWorkflow(env, "feed-planet-radar.yml", {}));
    if (minute % 15 === 0) {
      const fullHour = minute % 60 === 0;
      // At :00 include the slower GFS/ECMWF layers in one workflow; other quarter-hours only
      // dispatch the fast HRRR/typhoon layers so a single models run never doubles up in the queue.
      jobs.push(
        dispatchWorkflow(env, "feed-models.yml", {
          layers: fullHour ? "gfs,ecmwf,ecmwfmodel,hrrr,typhoons" : "hrrr,typhoons",
          regions: "east-asia,north-america,europe,oceania,southeast-asia,mediterranean,central-asia",
          force: "false",
        })
      );
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((result) => result.status === "rejected");
    if (failed.length > 0) {
      for (const failure of failed) {
        console.error(failure.reason?.message || String(failure.reason));
      }
      throw new Error(`${failed.length} workflow dispatch(es) failed`);
    }
  },

  async fetch() {
    return new Response("synoptic feed cron worker\n", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};
