import { normalize } from "@/lib/text";

/**
 * Small geography gazetteer: canonical places, aliases and containment.
 *
 * Matching is whole-token on normalised text, so "US" never matches
 * "Australia" and "UK" never matches "Ukraine". A few aliases that collide
 * with English words ("US", "IT"-style problems) are matched case-sensitively
 * in free text.
 */

export type PlaceType = "region" | "country" | "city";

export interface Place {
  name: string;
  type: PlaceType;
  aliases: string[];
  /** Aliases that only count when written in this exact case (e.g. "US"). */
  caseSensitiveAliases?: string[];
  /** Direct parents: city → country, country → regions. */
  parents: string[];
}

const REGIONS: Place[] = [
  { name: "Europe", type: "region", aliases: ["europe", "european"], parents: ["EMEA"] },
  { name: "European Union", type: "region", aliases: ["eu", "european union"], parents: [] },
  { name: "EMEA", type: "region", aliases: ["emea"], parents: [] },
  { name: "DACH", type: "region", aliases: ["dach"], parents: [] },
  { name: "Nordics", type: "region", aliases: ["nordics", "nordic", "scandinavia"], parents: [] },
  { name: "North America", type: "region", aliases: ["north america", "namer"], parents: [] },
  { name: "Latin America", type: "region", aliases: ["latin america", "latam"], parents: [] },
  { name: "APAC", type: "region", aliases: ["apac", "asia pacific"], parents: [] },
  { name: "ANZ", type: "region", aliases: ["anz"], parents: [] },
  { name: "Middle East", type: "region", aliases: ["middle east", "mena"], parents: ["EMEA"] },
];

const C = (name: string, aliases: string[], parents: string[], caseSensitiveAliases?: string[]): Place => ({
  name,
  type: "country",
  aliases: [normalize(name), ...aliases],
  caseSensitiveAliases,
  parents,
});

const EU = ["Europe", "European Union"];
const COUNTRIES: Place[] = [
  C("United States", ["usa", "united states of america", "us of a"], ["North America"], ["US", "U.S.", "U.S.A."]),
  C("Canada", [], ["North America"]),
  C("Mexico", [], ["North America", "Latin America"]),
  C("Brazil", ["brasil"], ["Latin America"]),
  C("Argentina", [], ["Latin America"]),
  C("United Kingdom", ["uk", "great britain", "britain", "england", "scotland", "wales"], ["Europe"]),
  C("Ireland", [], EU),
  C("Germany", ["deutschland"], [...EU, "DACH"]),
  C("Austria", [], [...EU, "DACH"]),
  C("Switzerland", [], ["Europe", "DACH"]),
  C("France", [], EU),
  C("Spain", [], EU),
  C("Italy", [], EU),
  C("Portugal", [], EU),
  C("Netherlands", ["holland", "the netherlands"], EU),
  C("Belgium", [], EU),
  C("Sweden", [], [...EU, "Nordics"]),
  C("Denmark", [], [...EU, "Nordics"]),
  C("Finland", [], [...EU, "Nordics"]),
  C("Norway", [], ["Europe", "Nordics"]),
  C("Poland", [], EU),
  C("Ukraine", [], ["Europe"]),
  C("India", [], ["APAC"]),
  C("Singapore", [], ["APAC"]),
  C("Japan", [], ["APAC"]),
  C("China", [], ["APAC"]),
  C("South Korea", ["korea"], ["APAC"]),
  C("Australia", [], ["APAC", "ANZ"]),
  C("New Zealand", [], ["APAC", "ANZ"]),
  C("United Arab Emirates", ["uae"], ["Middle East"]),
  C("Israel", [], ["Middle East"]),
  C("South Africa", [], ["EMEA"]),
];

const CITY = (name: string, country: string, aliases: string[] = []): Place => ({
  name,
  type: "city",
  aliases: [normalize(name), ...aliases],
  parents: [country],
});

const CITIES: Place[] = [
  CITY("New York", "United States", ["nyc", "new york city"]),
  CITY("San Francisco", "United States", ["sf", "bay area", "sf bay area"]),
  CITY("Austin", "United States"),
  CITY("Boston", "United States"),
  CITY("Seattle", "United States"),
  CITY("Chicago", "United States"),
  CITY("Los Angeles", "United States"),
  CITY("Toronto", "Canada"),
  CITY("Vancouver", "Canada"),
  CITY("London", "United Kingdom"),
  CITY("Manchester", "United Kingdom"),
  CITY("Dublin", "Ireland"),
  CITY("Berlin", "Germany"),
  CITY("Munich", "Germany", ["munchen"]),
  CITY("Hamburg", "Germany"),
  CITY("Vienna", "Austria", ["wien"]),
  CITY("Zurich", "Switzerland"),
  CITY("Paris", "France"),
  CITY("Madrid", "Spain"),
  CITY("Barcelona", "Spain"),
  CITY("Lisbon", "Portugal"),
  CITY("Amsterdam", "Netherlands"),
  CITY("Stockholm", "Sweden"),
  CITY("Copenhagen", "Denmark"),
  CITY("Warsaw", "Poland"),
  CITY("Kyiv", "Ukraine", ["kiev"]),
  CITY("Bangalore", "India", ["bengaluru"]),
  CITY("Mumbai", "India", ["bombay"]),
  CITY("Delhi", "India", ["new delhi"]),
  CITY("Hyderabad", "India"),
  CITY("Pune", "India"),
  CITY("Tokyo", "Japan"),
  CITY("Sydney", "Australia"),
  CITY("Melbourne", "Australia"),
  CITY("Auckland", "New Zealand"),
  CITY("Dubai", "United Arab Emirates"),
  CITY("Tel Aviv", "Israel"),
  CITY("Sao Paulo", "Brazil"),
  CITY("Mexico City", "Mexico"),
];

export const PLACES: Place[] = [...REGIONS, ...COUNTRIES, ...CITIES];
const BY_NAME = new Map(PLACES.map((p) => [p.name, p]));

// Longest aliases first, so "new york city" wins over "new york" and "united states of america" over "united states".
const ALIAS_INDEX: { alias: string; place: Place }[] = PLACES.flatMap((p) =>
  p.aliases.map((alias) => ({ alias: normalize(alias), place: p })),
).sort((a, b) => b.alias.length - a.alias.length);

export function getPlace(name: string): Place | undefined {
  return BY_NAME.get(name);
}

/** All places containing `place`, including itself. */
export function ancestors(place: Place): Set<string> {
  const out = new Set<string>([place.name]);
  const stack = [...place.parents];
  while (stack.length) {
    const n = stack.pop()!;
    if (out.has(n)) continue;
    out.add(n);
    const p = BY_NAME.get(n);
    if (p) stack.push(...p.parents);
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface PlaceMention {
  name: string;
  /** Offsets in ` ${normalize(text)} `. */
  start: number;
  end: number;
}

/** Every place mentioned in free text, with positions, in order of appearance. */
export function findPlaceMentions(text: string): { mentions: PlaceMention[]; norm: string } {
  const found: PlaceMention[] = [];
  const padded = ` ${normalize(text)} `;
  let norm = padded;
  for (const { alias, place } of ALIAS_INDEX) {
    const needle = ` ${alias} `;
    let idx = norm.indexOf(needle);
    while (idx !== -1) {
      found.push({ name: place.name, start: idx, end: idx + needle.length - 1 });
      // Blank out the match so shorter aliases inside it don't match again.
      norm = norm.slice(0, idx) + " ".repeat(needle.length) + norm.slice(idx + needle.length);
      idx = norm.indexOf(needle);
    }
  }
  for (const place of PLACES) {
    for (const alias of place.caseSensitiveAliases ?? []) {
      const re = new RegExp(`(^|[^A-Za-z.])${escapeRe(alias)}(?![A-Za-z])`, "g");
      for (const m of text.matchAll(re)) {
        const start = normalize(text.slice(0, (m.index ?? 0) + m[1].length)).length + 1;
        found.push({ name: place.name, start, end: start + normalize(alias).length + 1 });
      }
    }
  }
  return { mentions: found.sort((a, b) => a.start - b.start), norm: padded };
}

/**
 * Find every place mentioned in free text, most specific mentions kept.
 * Returns canonical names in order of appearance.
 */
export function findPlaces(text: string): string[] {
  const seen = new Set<string>();
  return findPlaceMentions(text)
    .mentions.map((m) => m.name)
    .filter((n) => (seen.has(n) ? false : (seen.add(n), true)));
}

const ALTERNATIVE_WORDS = new Set(["and", "or", "nor", "plus", "also", "but", "not", "vs", "versus"]);

/**
 * Places the text asks for, treating a place written right next to one that
 * contains it as a qualifier, not an alternative: "Munich, Germany" and
 * "Toronto, ON, Canada" mean the city, while "Germany or Austria" and
 * "Berlin and Germany" keep both.
 */
export function findTargetPlaces(text: string): string[] {
  const { mentions, norm } = findPlaceMentions(text);
  const drop = new Set<number>();
  for (let i = 0; i + 1 < mentions.length; i++) {
    const a = mentions[i];
    const b = mentions[i + 1];
    const gap = norm.slice(a.end, b.start).trim().split(" ").filter(Boolean);
    const adjacent = gap.length === 0 || (gap.length === 1 && gap[0].length <= 3 && !ALTERNATIVE_WORDS.has(gap[0]));
    if (!adjacent) continue;
    const pa = BY_NAME.get(a.name);
    const pb = BY_NAME.get(b.name);
    if (!pa || !pb) continue;
    if (ancestors(pa).has(pb.name)) drop.add(i + 1);
    else if (ancestors(pb).has(pa.name)) drop.add(i);
  }
  const seen = new Set<string>();
  return mentions
    .filter((_, i) => !drop.has(i))
    .map((m) => m.name)
    .filter((n) => (seen.has(n) ? false : (seen.add(n), true)));
}

/** Resolve a single location string (e.g. "Berlin, Germany", "USA") to its most specific known place. */
export function resolvePlace(value: string | null | undefined): Place | null {
  if (!value) return null;
  const names = findPlaces(value);
  if (!names.length) return null;
  const rank: Record<PlaceType, number> = { city: 0, country: 1, region: 2 };
  return names.map((n) => BY_NAME.get(n)!).sort((a, b) => rank[a.type] - rank[b.type])[0];
}

/** Canonical name for a user-supplied location, or the cleaned input if unknown. */
export function canonicalLocation(value: string): string {
  return resolvePlace(value)?.name ?? value.trim();
}

export type GeoEvidence = "match" | "unconfirmed" | "mismatch" | "unknown";

/**
 * Does a prospect's location satisfy a wanted location?
 *  - match: same place, or the prospect is inside it (Berlin ∈ Germany ∈ Europe)
 *  - unconfirmed: the prospect's location is less specific (wanted Berlin, prospect "Germany")
 *  - mismatch: clearly elsewhere
 *  - unknown: no usable location on the record
 */
export function matchLocation(wanted: string, prospectLocation: string | null): GeoEvidence {
  if (!prospectLocation || !prospectLocation.trim()) return "unknown";
  const w = resolvePlace(wanted);
  const p = resolvePlace(prospectLocation);
  if (!w || !p) {
    // Fall back to whole-string comparison for places outside the gazetteer.
    if (normalize(wanted) && normalize(wanted) === normalize(prospectLocation)) return "match";
    if (!p) return "unknown";
    return "mismatch";
  }
  if (ancestors(p).has(w.name)) return "match";
  if (ancestors(w).has(p.name)) return "unconfirmed";
  return "mismatch";
}
