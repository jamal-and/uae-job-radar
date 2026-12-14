// Turns a job-alert email into jobs. Each site sends its own layout, so instead of relying on it, the
// parser looks for links to job pages (which every alert has), and reads the title, company, and
// location from the text around each link.
import { createHash } from 'node:crypto';
import { parse, type HTMLElement } from 'node-html-parser';
import type { Job, Site } from '../types.ts';

interface SiteRule {
  /** Matches the sender's domain. */
  from: RegExp;
  /** Finds a job page link and returns the job's id on that site. */
  jobId: (url: URL) => string | null;
  /** A clean link to the job, without tracking. */
  canonical: (id: string, url: URL) => string;
}

const lastPathNumber = (url: URL, min = 5) => url.pathname.match(new RegExp(`(\\d{${min},})/?$`))?.[1] ?? null;

export const SITES: Record<Site, SiteRule> = {
  linkedin: {
    from: /(^|\.)linkedin\.com$/i,
    jobId: (url) => (/linkedin\.com$/i.test(url.hostname) ? (url.pathname.match(/\/jobs\/view\/(?:[^/]*?-)?(\d{6,})/)?.[1] ?? null) : null),
    canonical: (id) => `https://www.linkedin.com/jobs/view/${id}`,
  },
  indeed: {
    from: /(^|\.)(indeed\.com|indeedemail\.com)$/i,
    // Sponsored jobs come as an ad click link with no job id; the ad code stands in for one, and the
    // link itself is kept, since it is the only way to the job. The radar also matches jobs by
    // company, title, and city, so the same job from another email isn't sent twice.
    jobId: (url) => {
      if (!/indeed\.com$/i.test(url.hostname)) return null;
      const jk = url.searchParams.get('jk') ?? url.searchParams.get('vjk');
      if (jk) return jk;
      const ad = /\/(pagead|rc)\/clk/.test(url.pathname) ? url.searchParams.get('ad') : null;
      return ad ? `ad-${createHash('sha1').update(ad).digest('hex').slice(0, 16)}` : null;
    },
    canonical: (id, url) => (id.startsWith('ad-') ? url.href : `https://ae.indeed.com/viewjob?jk=${id}`),
  },
  bayt: {
    from: /(^|\.)bayt\.com$/i,
    jobId: (url) => (/bayt\.com$/i.test(url.hostname) && /\/jobs\//.test(url.pathname) ? lastPathNumber(url) : null),
    canonical: (_id, url) => `https://www.bayt.com${url.pathname}`,
  },
  naukrigulf: {
    from: /(^|\.)naukrigulf\.com$/i,
    jobId: (url) =>
      /naukrigulf\.com$/i.test(url.hostname) ? (url.pathname.match(/jid-(\d{6,})/)?.[1] ?? url.searchParams.get('jid') ?? null) : null,
    canonical: (_id, url) => `https://www.naukrigulf.com${url.pathname}`,
  },
  gulftalent: {
    from: /(^|\.)gulftalent\.com$/i,
    jobId: (url) => (/gulftalent\.com$/i.test(url.hostname) && /\/jobs?\//.test(url.pathname) ? lastPathNumber(url, 4) : null),
    canonical: (_id, url) => `https://www.gulftalent.com${url.pathname}`,
  },
};

/** Which site sent this email, from its From address. */
export function siteFor(fromAddress: string): Site | null {
  const domain = fromAddress.split('@').pop()?.toLowerCase().replace(/>$/, '') ?? '';
  for (const [site, rule] of Object.entries(SITES) as [Site, SiteRule][]) if (rule.from.test(domain)) return site;
  return null;
}

/**
 * Alert links often go through a click tracker first, with the real address in a parameter. Returns
 * the link itself and any address found inside it.
 */
function candidates(href: string): URL[] {
  const urls: URL[] = [];
  try {
    const url = new URL(href);
    urls.push(url);
    for (const value of url.searchParams.values()) if (/^https?%3A|^https?:/i.test(value)) urls.push(...candidates(decodeURIComponent(value)));
  } catch {
    // Not an absolute link, such as mailto: or a fragment.
  }
  return urls;
}

/** Text that is a button or boilerplate, never a job title. */
const NOISE = /^(apply|apply now|easy apply|view( job)?|view details|see (all|more)( jobs)?|more jobs|save|unsubscribe|new|promoted|actively recruiting|be an early applicant|[•·|]|\d+ (applicants?|connections?).*|\d+\+?\s*(min|minutes?|h|hours?|d|days?|weeks?|months?) ago|just now|today|yesterday|\d+\s*-\s*\d+ years|\d{1,2} (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(\$|aed|usd)?[\d.,]+k?\s*-\s*(\$|aed|usd)?[\d.,]+k?( \/ (month|year|hr))?)$/i;
const clean = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The text lines of an element, without buttons and boilerplate. */
const linesOf = (node: HTMLElement) =>
  node.structuredText
    .split('\n')
    .map(clean)
    .filter((line) => line && !NOISE.test(line));

/** The text lines of the smallest block around the link that holds more than the title. */
function contextLines(anchor: HTMLElement, title: string): string[] {
  let node: HTMLElement | null = anchor.parentNode;
  for (let depth = 0; node && depth < 6; depth++, node = node.parentNode) {
    const lines = linesOf(node);
    const at = lines.findIndex((line) => line.includes(title));
    if (at !== -1 && lines.length > at + 1) return lines.slice(at + 1, at + 4);
  }
  return [];
}

/** Company and location from the lines after the title, which sites write in a few different ways. */
function companyAndLocation(lines: string[]): { company: string; location: string } {
  const [first = '', second = ''] = lines;
  // "Company · Dubai, United Arab Emirates" or "Company - Dubai"
  const split = first.split(/\s+[·•|–-]\s+/);
  if (split.length >= 2) return { company: split[0]!, location: split.slice(1).join(', ') };
  return { company: first, location: second };
}

/** Extracts the jobs from one alert email. Returns an empty list if it finds no job links. */
export function parseAlert(site: Site, html: string, receivedAt?: Date): Job[] {
  const rule = SITES[site];
  const root = parse(html);
  const byId = new Map<string, { url: URL; anchors: HTMLElement[] }>();

  for (const anchor of root.querySelectorAll('a[href]')) {
    for (const url of candidates(anchor.getAttribute('href') ?? '')) {
      const id = rule.jobId(url);
      if (!id) continue;
      const entry = byId.get(id) ?? { url, anchors: [] };
      entry.anchors.push(anchor);
      byId.set(id, entry);
      break;
    }
  }

  const jobs: Job[] = [];
  for (const [id, { url, anchors }] of byId) {
    // One job usually has several links: its logo, its title, an Apply button. The title is the
    // longest text that isn't a button.
    const titled = anchors
      .map((anchor) => ({ anchor, text: clean(anchor.text) }))
      .filter(({ text }) => text.length > 2 && !NOISE.test(text))
      .sort((a, b) => b.text.length - a.text.length);
    const best = titled[0];
    if (!best) continue;

    // LinkedIn, Bayt, and Naukrigulf wrap the whole card in one link, one line each for the title,
    // the company, and the place. Otherwise the title is the link and the rest is around it.
    const own = linesOf(best.anchor);
    const [title, context] = own.length >= 2 ? [own[0]!, own.slice(1)] : [best.text, contextLines(best.anchor, best.text)];
    const { company, location } = companyAndLocation(context);
    jobs.push({
      id: `${site}:${id}`,
      source: site,
      company,
      title,
      location,
      url: rule.canonical(id, url),
      postedAt: receivedAt?.toISOString(),
    });
  }
  return jobs;
}
