// Career pages the watch reads. Each source returns the postings it lists
// now; server.ts keeps the ones whose title matches the keywords.
//
// - ashby: api.ashbyhq.com/posting-api/job-board/<slug> (Black Forest Labs, OpenAI, Cohere …)
// - greenhouse: boards-api.greenhouse.io/v1/boards/<slug>/jobs (Anthropic …)
// - lever: api.lever.co/v0/postings/<slug>
// - apple: jobs.apple.com/api/v1/search with a CSRF token; <slug> is the search query
// - google: the careers results page, whose job list is embedded as JSON; <slug> is the query
import type { Source } from "./model";

export interface Posting {
  id: string;
  title: string;
  url: string;
  location?: string;
  team?: string;
  publishedAt?: string;
}

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

async function getJson<T>(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { ...init, headers: { "user-agent": UA, accept: "application/json", ...(init.headers ?? {}) }, signal: signal ?? AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${new URL(url).host}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function ashby(slug: string, signal?: AbortSignal): Promise<Posting[]> {
  const data = await getJson<{ jobs?: Array<{ id: string; title: string; jobUrl: string; location?: string; team?: string; department?: string; publishedAt?: string; isListed?: boolean }> }>(
    `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`,
    {},
    signal,
  );
  return (data.jobs ?? [])
    .filter((job) => job.isListed !== false)
    .map((job) => ({ id: job.id, title: job.title, url: job.jobUrl, location: job.location, team: job.team ?? job.department, publishedAt: job.publishedAt }));
}

async function greenhouse(slug: string, signal?: AbortSignal): Promise<Posting[]> {
  const data = await getJson<{ jobs?: Array<{ id: number; title: string; absolute_url: string; location?: { name?: string }; updated_at?: string; first_published?: string }> }>(
    `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`,
    {},
    signal,
  );
  return (data.jobs ?? []).map((job) => ({ id: String(job.id), title: job.title, url: job.absolute_url, location: job.location?.name, publishedAt: job.first_published ?? job.updated_at }));
}

async function lever(slug: string, signal?: AbortSignal): Promise<Posting[]> {
  const data = await getJson<Array<{ id: string; text: string; hostedUrl: string; categories?: { location?: string; team?: string }; createdAt?: number }>>(
    `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
    {},
    signal,
  );
  return data.map((job) => ({
    id: job.id,
    title: job.text,
    url: job.hostedUrl,
    location: job.categories?.location,
    team: job.categories?.team,
    publishedAt: job.createdAt ? new Date(job.createdAt).toISOString() : undefined,
  }));
}

/** Apple: the search API wants a CSRF token and the cookie that comes with it. Three pages, newest first. */
async function apple(query: string, signal?: AbortSignal): Promise<Posting[]> {
  const out: Posting[] = [];
  for (let page = 1; page <= 3; page++) {
    const tokenResponse = await fetch("https://jobs.apple.com/api/v1/CSRFToken", { headers: { "user-agent": UA }, signal: signal ?? AbortSignal.timeout(20_000) });
    const token = tokenResponse.headers.get("x-apple-csrf-token");
    const cookies = tokenResponse.headers.getSetCookie?.().map((cookie) => cookie.split(";")[0]).join("; ") ?? "";
    if (!token) throw new Error("jobs.apple.com: no CSRF token");
    const data = await getJson<{
      res?: {
        searchResults?: Array<{
          id: string;
          positionId: string;
          postingTitle: string;
          transformedPostingTitle?: string;
          postDateInGMT?: string;
          team?: { teamName?: string };
          locations?: Array<{ name?: string; countryName?: string }>;
        }>;
      };
    }>(
      "https://jobs.apple.com/api/v1/search",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-apple-csrf-token": token, cookie: cookies, origin: "https://jobs.apple.com", referer: "https://jobs.apple.com/en-us/search" },
        body: JSON.stringify({ query, filters: {}, page, locale: "en-us", sort: "newest", format: { longDate: "MMMM D, YYYY", mediumDate: "MMM D, YYYY" } }),
      },
      signal,
    );
    const results = data.res?.searchResults ?? [];
    for (const job of results) {
      const location = job.locations?.map((place) => place.name || place.countryName).filter(Boolean).join(", ");
      out.push({
        id: job.positionId || job.id,
        title: job.postingTitle.trim(),
        url: `https://jobs.apple.com/en-us/details/${job.positionId || job.id}${job.transformedPostingTitle ? `/${job.transformedPostingTitle}` : ""}`,
        location: location || undefined,
        team: job.team?.teamName,
        publishedAt: job.postDateInGMT,
      });
    }
    if (results.length < 20) break;
  }
  return out;
}

/** Google: the results page embeds its job list in `AF_initDataCallback({key: 'ds:1', …})`. Two pages. */
async function google(query: string, signal?: AbortSignal): Promise<Posting[]> {
  const out: Posting[] = [];
  for (let page = 1; page <= 2; page++) {
    const url = `https://www.google.com/about/careers/applications/jobs/results/?${new URLSearchParams({ q: query, sort_by: "date", page: String(page) })}`;
    const response = await fetch(url, { headers: { "user-agent": UA, "accept-language": "en-US" }, signal: signal ?? AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`google careers: HTTP ${response.status}`);
    const jobs = parseGoogleJobs(await response.text());
    out.push(...jobs);
    if (jobs.length < 20) break;
  }
  return out;
}

export function parseGoogleJobs(html: string): Posting[] {
  const match = /AF_initDataCallback\(\{key: 'ds:1', hash: '\d+', data:([\s\S]*?), sideChannel: \{\}\}\);<\/script>/.exec(html);
  if (!match) throw new Error("google careers: the job list was not found in the page");
  const data = JSON.parse(match[1]!) as unknown[];
  const jobs = (Array.isArray(data[0]) ? data[0] : []) as unknown[][];
  return jobs.flatMap((job) => {
    const id = typeof job[0] === "string" ? job[0] : null;
    const title = typeof job[1] === "string" ? job[1] : null;
    if (!id || !title) return [];
    const places = Array.isArray(job[9]) ? (job[9] as unknown[][]).map((place) => (typeof place[0] === "string" ? place[0] : "")).filter(Boolean) : [];
    const created = Array.isArray(job[12]) && typeof job[12][0] === "number" ? new Date((job[12][0] as number) * 1000).toISOString() : undefined;
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    return [
      {
        id,
        title,
        url: `https://www.google.com/about/careers/applications/jobs/results/${id}-${slug}`,
        location: places.length > 3 ? `${places.slice(0, 3).join("; ")} +${places.length - 3}` : places.join("; ") || undefined,
        publishedAt: created,
      },
    ];
  });
}

export function readSource(source: Source, signal?: AbortSignal): Promise<Posting[]> {
  switch (source.kind) {
    case "ashby":
      return ashby(source.slug, signal);
    case "greenhouse":
      return greenhouse(source.slug, signal);
    case "lever":
      return lever(source.slug, signal);
    case "apple":
      return apple(source.slug, signal);
    case "google":
      return google(source.slug, signal);
  }
}

export const sourceKey = (source: Source) => `${source.kind}:${source.slug}`;
