import Storage from 'expo-sqlite/kv-store';

import { db } from '@/lib/db';
import { supabase } from '@/lib/supabase';
import { getWaypoints, notify, PREVIEW_POINTS, type RideRow } from '@/services/rides';
import type { ActivityType } from '@/types';
import { decodePolyline, encodePolyline, samplePoints } from '@/utils/polyline';

const UPLOAD_CHUNK = 500;
/** Ids travel in the request URL, and servers cap its length. */
const ID_CHUNK = 100;
/** The account this phone's rides belong to. Guest rides go to the first account that signs in. */
const OWNER_KEY = 'ridesOwner';

interface RemoteRide {
  id: string;
  activity_type: ActivityType;
  started_at: string;
  ended_at: string;
  distance_km: number;
  duration_seconds: number;
  avg_speed_kmh: number;
  max_speed_kmh: number;
  elevation_gain_m: number;
  max_lean_deg: number;
  route_polyline: string;
  is_public: boolean;
  created_at: string;
}

function chunk<T>(list: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}

/** Ties this phone's rides to an account. False when they already belong to another one: nothing syncs then. */
export function claimRides(userId: string): boolean {
  const owner = Storage.getItemSync(OWNER_KEY);
  if (!owner) Storage.setItemSync(OWNER_KEY, userId);
  return !owner || owner === userId;
}

/** Deletes every ride from this phone, so another account can use it. Cloud copies stay. */
export async function releaseRides() {
  await db.execAsync('DELETE FROM waypoints; DELETE FROM rides; DELETE FROM deleted_rides;');
  Storage.removeItemSync(OWNER_KEY);
  notify();
}

let lastSync: Promise<unknown> = Promise.resolve();

/**
 * Uploads finished rides that have not reached Supabase yet. Ids are made on the phone and
 * every write is an upsert, so a retry after a failure never creates duplicates.
 * Syncs run one after another, so a call during a sync also sends what changed since it began.
 * Resolves to the number of rides uploaded; rejects when any could not be (those stay queued).
 */
export function syncPendingRides(): Promise<number> {
  const sync = lastSync.then(uploadPending);
  lastSync = sync.catch(() => {});
  return sync;
}

async function uploadPending(): Promise<number> {
  if (!supabase) return 0;
  const { data } = await supabase.auth.getSession();
  const userId = data.session?.user.id;
  if (!userId || !claimRides(userId)) return 0;

  // Deletes go first, so a ride deleted on this phone can never come back from the cloud.
  const deleted = (await db.getAllAsync<{ id: string }>('SELECT id FROM deleted_rides')).map((d) => d.id);
  for (const ids of chunk(deleted, ID_CHUNK)) {
    const { error } = await supabase.from('rides').delete().in('id', ids); // waypoints follow by cascade
    if (error) throw error;
    await db.runAsync(`DELETE FROM deleted_rides WHERE id IN (${ids.map(() => '?').join(', ')})`, ids);
  }

  const pending = await db.getAllAsync<RideRow>(
    `SELECT * FROM rides WHERE status = 'finished' AND synced_at IS NULL ORDER BY started_at`,
  );
  let uploaded = 0;
  let failure: unknown;
  for (const row of pending) {
    try {
      await uploadRide(supabase, userId, row);
      uploaded++;
    } catch (e) {
      failure ??= e; // a ride the server refuses must not hold back the others
    }
  }
  if (uploaded > 0) notify();
  if (failure) throw failure;
  return uploaded;
}

async function uploadRide(client: NonNullable<typeof supabase>, userId: string, row: RideRow) {
  const { error } = await client.from('rides').upsert({
    id: row.id,
    user_id: userId,
    activity_type: row.activity_type,
    started_at: new Date(row.started_at).toISOString(),
    ended_at: new Date(row.ended_at ?? row.started_at).toISOString(),
    distance_km: row.distance_km,
    duration_seconds: row.duration_seconds,
    avg_speed_kmh: row.avg_speed_kmh,
    max_speed_kmh: row.max_speed_kmh,
    elevation_gain_m: row.elevation_gain_m,
    max_lean_deg: row.max_lean_deg,
    route_polyline: row.route_polyline ?? '',
    is_public: row.is_public === 1,
  });
  if (error) throw error;

  // A visibility flip brings an uploaded ride back here; its points are already in the cloud.
  if (!row.points_synced) {
    for (const points of chunk(await getWaypoints(row.id), UPLOAD_CHUNK)) {
      const { error: pointsError } = await client.from('waypoints').upsert(
        points.map((p) => ({
          ride_id: row.id,
          seq: p.seq,
          latitude: p.latitude,
          longitude: p.longitude,
          altitude: p.altitude,
          speed: p.speed,
          timestamp: new Date(p.timestamp).toISOString(),
        })),
        { onConflict: 'ride_id,seq', ignoreDuplicates: true },
      );
      if (pointsError) throw pointsError;
    }
    await db.runAsync('UPDATE rides SET points_synced = 1 WHERE id = ?', [row.id]);
  }
  // Only mark synced if visibility did not change while we were uploading.
  await db.runAsync('UPDATE rides SET synced_at = ? WHERE id = ? AND is_public = ?', [
    Date.now(),
    row.id,
    row.is_public,
  ]);
}

/** Brings the account's rides that are missing on this phone (e.g. after a reinstall). Local rows win. */
export async function pullRemoteRides() {
  if (!supabase) return;
  const { data: auth } = await supabase.auth.getSession();
  const userId = auth.session?.user.id;
  if (!userId || !claimRides(userId)) return;

  // Ids first: routes are big, and nearly all rides are on this phone already.
  // shortcut: a single request returns at most 1000 rides; page with .range() beyond that.
  const { data: remote, error } = await supabase.from('rides').select('id').eq('user_id', userId);
  if (error) throw error;
  // A ride deleted here counts as known; its cloud copy goes on the next sync.
  const known = new Set(
    (await db.getAllAsync<{ id: string }>('SELECT id FROM rides UNION SELECT id FROM deleted_rides')).map((r) => r.id),
  );
  const missing = remote.map((r) => r.id as string).filter((id) => !known.has(id));

  for (const ids of chunk(missing, ID_CHUNK)) {
    const { data, error: ridesError } = await supabase
      .from('rides')
      .select(
        'id, activity_type, started_at, ended_at, distance_km, duration_seconds, avg_speed_kmh, max_speed_kmh, elevation_gain_m, max_lean_deg, route_polyline, is_public, created_at',
      )
      .in('id', ids);
    if (ridesError) throw ridesError;
    const now = Date.now();
    await db.withTransactionAsync(async () => {
      for (const r of data as RemoteRide[]) {
        await db.runAsync(
          `INSERT OR IGNORE INTO rides (id, activity_type, status, started_at, ended_at, distance_km, duration_seconds,
             avg_speed_kmh, max_speed_kmh, elevation_gain_m, max_lean_deg, route_polyline, preview, is_public, synced_at, created_at)
           VALUES (?, ?, 'finished', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            r.id,
            r.activity_type,
            Date.parse(r.started_at),
            Date.parse(r.ended_at),
            r.distance_km,
            r.duration_seconds,
            r.avg_speed_kmh,
            r.max_speed_kmh,
            r.elevation_gain_m,
            r.max_lean_deg,
            r.route_polyline,
            encodePolyline(samplePoints(decodePolyline(r.route_polyline), PREVIEW_POINTS)),
            r.is_public ? 1 : 0,
            now,
            Date.parse(r.created_at),
          ],
        );
      }
    });
    notify();
  }
}
