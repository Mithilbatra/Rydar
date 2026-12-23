import { ACTIVITIES } from '@/lib/activities';
import type { ActivityType, GpsFix, LatLng, RideStats, Waypoint } from '@/types';
import { avgSpeedKmh, mpsToKmh } from '@/utils/format';
import { bearingDeg, haversineMeters, leanAngleDeg, stepElevation, turnDeg } from '@/utils/geo';

/** Fixes less accurate than this are ignored. */
export const MAX_ACCURACY_M = 30;
/** Moves shorter than this are GPS drift while standing still. */
export const MIN_MOVE_M = 3;
const ROUTE_CHUNK = 500;
/** Below ~15 km/h the GPS heading is too jittery to estimate lean. */
export const MIN_LEAN_SPEED_MS = 4;
/** Headings over less ground than this are noise, so the lean estimate waits until the rider has covered it. */
const MIN_LEAN_MOVE_M = 5;
/** Caps GPS noise; no road or track lean gets past this. */
export const MAX_LEAN_DEG = 65;
/** A fix this much older than the ride start is a cached reading from somewhere else. */
const MAX_FIX_AGE_MS = 30_000;
/** Weight of the newest lean estimate; the rest is the previous value (smoothing). */
const LEAN_SMOOTHING = 0.5;

export type TrackerStatus = 'recording' | 'paused' | 'stopped';

/** Pure ride state. Every change goes through the functions below, so it is easy to test and to replay. */
export interface TrackerState {
  status: TrackerStatus;
  activity: ActivityType;
  startedAt: number;
  endedAt: number | null;
  pausedMs: number;
  pausedAt: number | null;
  segment: number;
  seq: number;
  last: Waypoint | null;
  distanceM: number;
  maxSpeedMs: number;
  elevationGainM: number;
  elevationRef: number | null;
  currentSpeedMs: number;
  /** Where the next heading is measured from: a kept point of this segment, at least MIN_LEAN_MOVE_M back once moving. */
  anchor: Waypoint | null;
  /** Last trusted heading and the time at the middle of the ground it covers, for the turn rate. */
  heading: { deg: number; at: number } | null;
  /** Estimated lean, degrees; positive is leaning right. */
  leanDeg: number;
  maxLeanDeg: number;
  lastFixAt: number | null;
  lastAccuracy: number | null;
  /**
   * The route in chunks. Only the last chunk changes, so the live map redraws one short line
   * per fix instead of the whole ride. Each resume starts a new chunk, which leaves a gap for the pause.
   */
  route: LatLng[][];
}

export function startTracker(activity: ActivityType, at: number): TrackerState {
  return {
    status: 'recording',
    activity,
    startedAt: at,
    endedAt: null,
    pausedMs: 0,
    pausedAt: null,
    segment: 0,
    seq: 0,
    last: null,
    distanceM: 0,
    maxSpeedMs: 0,
    elevationGainM: 0,
    elevationRef: null,
    currentSpeedMs: 0,
    anchor: null,
    heading: null,
    leanDeg: 0,
    maxLeanDeg: 0,
    lastFixAt: null,
    lastAccuracy: null,
    route: [[]],
  };
}

export function applyFix(s: TrackerState, fix: GpsFix): { state: TrackerState; kept: Waypoint | null } {
  if (s.status !== 'recording') return { state: s, kept: null };
  // iOS can hand over its last cached fix first; taking it would add a jump from wherever the phone was.
  // shortcut: compares the fix clock with the phone clock; on Android, where fix time can come from GPS,
  // a phone clock running 30 s+ fast would drop real fixes too. Use the fix's elapsed-realtime if that bites.
  if (fix.timestamp < s.startedAt - MAX_FIX_AGE_MS) return { state: s, kept: null };
  const seen: TrackerState = { ...s, lastFixAt: fix.timestamp, lastAccuracy: fix.accuracy };
  if (fix.accuracy != null && fix.accuracy > MAX_ACCURACY_M) return { state: seen, kept: null };

  const maxMs = ACTIVITIES[s.activity].maxPlausibleKmh / 3.6;
  const plausible = (v: number | null) => (v != null && v >= 0 && v <= maxMs ? v : null);
  const prev = s.last?.segment === s.segment ? s.last : null;

  let moved = 0;
  let dt = 0;
  let impliedMs: number | null = null;
  if (prev) {
    dt = (fix.timestamp - prev.timestamp) / 1000;
    if (dt <= 0) return { state: s, kept: null };
    moved = haversineMeters(prev, fix);
    impliedMs = moved / dt;
    if (impliedMs > maxMs) return { state: seen, kept: null };
    if (moved < MIN_MOVE_M) {
      return { state: { ...seen, currentSpeedMs: plausible(fix.speed) ?? 0 }, kept: null };
    }
  }

  const speed = plausible(fix.speed) ?? impliedMs ?? 0;
  const kept: Waypoint = {
    seq: s.seq,
    segment: s.segment,
    latitude: fix.latitude,
    longitude: fix.longitude,
    altitude: fix.altitude,
    speed,
    timestamp: fix.timestamp,
  };
  const elevation = stepElevation(s.elevationRef, s.elevationGainM, fix.altitude);
  const steer = nextLean(s, kept);
  const point = { latitude: fix.latitude, longitude: fix.longitude };
  const route = s.route.slice();
  const tail = route[route.length - 1];
  if (tail.length >= ROUTE_CHUNK) route.push([tail[tail.length - 1], point]);
  else route[route.length - 1] = [...tail, point];

  return {
    state: {
      ...seen,
      seq: s.seq + 1,
      last: kept,
      distanceM: s.distanceM + moved,
      maxSpeedMs: Math.max(s.maxSpeedMs, speed),
      elevationGainM: elevation.gain,
      elevationRef: elevation.ref,
      currentSpeedMs: speed,
      ...steer,
      maxLeanDeg: Math.max(s.maxLeanDeg, Math.abs(steer.leanDeg)),
      route,
    },
    kept,
  };
}

/** Lean from speed and how fast the heading turns (see leanAngleDeg). */
function nextLean(s: TrackerState, point: Waypoint): Pick<TrackerState, 'anchor' | 'heading' | 'leanDeg'> {
  const anchor = s.anchor;
  if (anchor?.segment !== point.segment) return { anchor: point, heading: null, leanDeg: 0 };
  const speed = point.speed ?? 0;
  // Short hops are skipped, not dropped: the next heading spans them, from the same anchor.
  if (haversineMeters(anchor, point) < MIN_LEAN_MOVE_M) {
    return { anchor, heading: s.heading, leanDeg: speed < MIN_LEAN_SPEED_MS ? 0 : s.leanDeg };
  }
  const heading = { deg: bearingDeg(anchor, point), at: (anchor.timestamp + point.timestamp) / 2 };
  if (!s.heading || speed < MIN_LEAN_SPEED_MS) return { anchor: point, heading, leanDeg: 0 };
  // The time between the two headings, so a skipped hop is not counted as a sharper turn.
  const turnRate = turnDeg(s.heading.deg, heading.deg) / ((heading.at - s.heading.at) / 1000);
  const capped = Math.max(-MAX_LEAN_DEG, Math.min(MAX_LEAN_DEG, leanAngleDeg(speed, turnRate)));
  return { anchor: point, heading, leanDeg: s.leanDeg + LEAN_SMOOTHING * (capped - s.leanDeg) };
}

export function pauseTracker(s: TrackerState, at: number): TrackerState {
  if (s.status !== 'recording') return s;
  return { ...s, status: 'paused', pausedAt: at, currentSpeedMs: 0, leanDeg: 0 };
}

export function resumeTracker(s: TrackerState, at: number): TrackerState {
  if (s.status !== 'paused' || s.pausedAt == null) return s;
  return {
    ...s,
    status: 'recording',
    pausedMs: s.pausedMs + Math.max(0, at - s.pausedAt),
    pausedAt: null,
    segment: s.segment + 1,
    route: [...s.route, []],
  };
}

export function stopTracker(s: TrackerState, at: number): TrackerState {
  if (s.status === 'stopped') return s;
  const pausedMs = s.pausedAt != null ? s.pausedMs + Math.max(0, at - s.pausedAt) : s.pausedMs;
  return { ...s, status: 'stopped', endedAt: at, pausedMs, pausedAt: null, currentSpeedMs: 0, leanDeg: 0 };
}

/** Riding time: wall clock minus pauses. */
export function activeSeconds(s: TrackerState, now: number): number {
  const end = s.endedAt ?? now;
  const paused = s.pausedMs + (s.pausedAt != null ? end - s.pausedAt : 0);
  return Math.max(0, (end - s.startedAt - paused) / 1000);
}

export function summarize(s: TrackerState, now: number): RideStats {
  const distanceKm = s.distanceM / 1000;
  const durationSeconds = Math.round(activeSeconds(s, now));
  return {
    distanceKm,
    durationSeconds,
    avgSpeedKmh: avgSpeedKmh(distanceKm, durationSeconds),
    maxSpeedKmh: mpsToKmh(s.maxSpeedMs),
    elevationGainM: s.elevationGainM,
    maxLeanDeg: s.maxLeanDeg,
  };
}

/**
 * Rebuilds a ride from its saved points after the app was killed mid-ride.
 * A pause is assumed between segments; its length is the gap between their points.
 */
export function replayTracker(activity: ActivityType, startedAt: number, points: readonly Waypoint[]): TrackerState {
  let s = startTracker(activity, startedAt);
  for (const p of points) {
    if (p.segment !== s.segment) {
      if (s.last) s = resumeTracker(pauseTracker(s, s.last.timestamp), p.timestamp);
      s = { ...s, segment: p.segment };
    }
    // Keep the saved number: after a point that failed to save, counting again would reuse one and lose a new point.
    s = applyFix({ ...s, seq: p.seq }, { ...p, accuracy: null }).state;
  }
  return s;
}
