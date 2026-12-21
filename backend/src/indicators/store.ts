/**
 * STTMA preset tables (spec §4.3.8; migrations 0007 and 0008): signed Official versions, each user's saved presets
 * and the active preset per symbol and timeframe. Plain parameterised SQL on the shared Postgres pool.
 */
import type pg from "pg";

export type OfficialRow = { version: number; publishedAt: string; payload: { charts: Record<string, unknown>; constants?: Record<string, unknown> }; changelog: string | null; signature: Buffer };
export type PresetRow = { id: string; name: string; basedOn: string; charts: Record<string, unknown>; createdAt: string; updatedAt: string };

/** Saved presets per user (keeps one wallet from filling the table). */
export const MAX_PRESETS_PER_USER = 50;

type OfficialDb = { version: number; published_at: Date; payload: OfficialRow["payload"]; changelog: string | null; signature: Buffer };
type PresetDb = { id: string; name: string; based_on: string; payload: { charts: Record<string, unknown> }; created_at: Date; updated_at: Date };

const official = (r: OfficialDb): OfficialRow => ({
  version: r.version,
  publishedAt: r.published_at.toISOString(),
  payload: r.payload,
  changelog: r.changelog,
  signature: r.signature,
});
const preset = (r: PresetDb): PresetRow => ({
  id: r.id,
  name: r.name,
  basedOn: r.based_on,
  charts: r.payload.charts,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

export class IndicatorStore {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async latestOfficial(): Promise<OfficialRow | null> {
    const r = await this.pool.query<OfficialDb>("SELECT version, published_at, payload, changelog, signature FROM indicator_presets_official ORDER BY version DESC LIMIT 1");
    return r.rows[0] ? official(r.rows[0]) : null;
  }

  async official(version: number): Promise<OfficialRow | null> {
    const r = await this.pool.query<OfficialDb>("SELECT version, published_at, payload, changelog, signature FROM indicator_presets_official WHERE version = $1", [version]);
    return r.rows[0] ? official(r.rows[0]) : null;
  }

  /** All Official versions with their stored signature (for the re-sign script and the startup check). */
  async allOfficial(): Promise<OfficialRow[]> {
    const r = await this.pool.query<OfficialDb>("SELECT version, published_at, payload, changelog, signature FROM indicator_presets_official ORDER BY version");
    return r.rows.map(official);
  }

  async setSignature(version: number, signature: Buffer): Promise<void> {
    await this.pool.query("UPDATE indicator_presets_official SET signature = $2 WHERE version = $1", [version, signature]);
  }

  /** The user row for a signed-in wallet (created on first use; users holds the address only, SPEC_NOTES N-035). */
  async userId(address: string): Promise<string> {
    const wallet = address.toLowerCase();
    await this.pool.query("INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING", [wallet]);
    const r = await this.pool.query<{ id: string }>("SELECT id FROM users WHERE wallet_address = $1", [wallet]);
    const id = r.rows[0]?.id;
    if (!id) throw new Error("user row missing");
    return id;
  }

  async listPresets(userId: string): Promise<PresetRow[]> {
    const r = await this.pool.query<PresetDb>("SELECT id, name, based_on, payload, created_at, updated_at FROM indicator_presets_user WHERE user_id = $1 ORDER BY created_at, id", [userId]);
    return r.rows.map(preset);
  }

  async getPreset(userId: string, id: string): Promise<PresetRow | null> {
    const r = await this.pool.query<PresetDb>("SELECT id, name, based_on, payload, created_at, updated_at FROM indicator_presets_user WHERE user_id = $1 AND id = $2", [userId, id]);
    return r.rows[0] ? preset(r.rows[0]) : null;
  }

  /** Creates a preset; "name-taken" or "too-many" instead of a row when refused. */
  async createPreset(userId: string, name: string, basedOn: string, charts: Record<string, unknown>): Promise<PresetRow | "name-taken" | "too-many"> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // one writer per user at a time, so the count check holds
      await client.query("SELECT pg_advisory_xact_lock(hashtext('indicator_presets:' || $1))", [userId]);
      const n = await client.query<{ n: string }>("SELECT count(*) AS n FROM indicator_presets_user WHERE user_id = $1", [userId]);
      if (Number(n.rows[0]?.n ?? 0) >= MAX_PRESETS_PER_USER) {
        await client.query("ROLLBACK");
        return "too-many";
      }
      const r = await client.query<PresetDb>(
        "INSERT INTO indicator_presets_user (id, user_id, name, based_on, payload) VALUES (gen_random_uuid(), $1, $2, $3, $4) ON CONFLICT (user_id, name) DO NOTHING RETURNING id, name, based_on, payload, created_at, updated_at",
        [userId, name, basedOn, JSON.stringify({ charts })],
      );
      await client.query("COMMIT");
      return r.rows[0] ? preset(r.rows[0]) : "name-taken";
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /** Updates name and/or charts; null when there is no such preset, "name-taken" on a clash. */
  async updatePreset(userId: string, id: string, change: { name?: string; charts?: Record<string, unknown> }): Promise<PresetRow | null | "name-taken"> {
    try {
      const r = await this.pool.query<PresetDb>(
        `UPDATE indicator_presets_user SET name = COALESCE($3, name), payload = COALESCE($4::jsonb, payload), updated_at = now()
         WHERE user_id = $1 AND id = $2 RETURNING id, name, based_on, payload, created_at, updated_at`,
        [userId, id, change.name ?? null, change.charts ? JSON.stringify({ charts: change.charts }) : null],
      );
      return r.rows[0] ? preset(r.rows[0]) : null;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return "name-taken";
      throw e;
    }
  }

  /** Deletes a preset and points any chart that used it back to Official. False when there was none. */
  async deletePreset(userId: string, id: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE indicator_active SET preset_id = 'official' WHERE user_id = $1 AND preset_id = $2", [userId, id]);
      const r = await client.query("DELETE FROM indicator_presets_user WHERE user_id = $1 AND id = $2", [userId, id]);
      await client.query("COMMIT");
      return (r.rowCount ?? 0) > 0;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async setActive(userId: string, symbol: string, timeframe: string, presetId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO indicator_active (user_id, symbol, timeframe, preset_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, symbol, timeframe) DO UPDATE SET preset_id = excluded.preset_id`,
      [userId, symbol, timeframe, presetId],
    );
  }

  async getActive(userId: string): Promise<Record<string, string>> {
    const r = await this.pool.query<{ symbol: string; timeframe: string; preset_id: string }>("SELECT symbol, timeframe, preset_id FROM indicator_active WHERE user_id = $1", [userId]);
    return Object.fromEntries(r.rows.map((x) => [`${x.symbol}_${x.timeframe}`, x.preset_id]));
  }
}
