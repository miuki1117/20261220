// =========================================================
// db.js：資料庫連線、五張資料表、示範資料（PostgreSQL 版）
//
// 同一份程式碼，兩種 PostgreSQL：
//   本機開發  → 沒有設定 POSTGRES_URL，使用 PGlite（npm 套件內建的 PostgreSQL，資料在 data/pgdata）
//   Vercel    → 由 Vercel Marketplace 的 Supabase 自動提供 POSTGRES_URL
//
// 五張資料表（對應教案投影片 7 的五個資料模型）
//   table_types       TableType       桌型與數量（實體容量）
//   time_slots        TimeSlot        可訂時段＋最大組數限制（管理容量）
//   capacity_rules    CapacityRule    幾個人可以坐哪些桌型、各佔幾個單位
//   special_requests  SpecialRequest  特殊需求選項
//   reservations      Reservation     訂位紀錄（含狀態機）
//
// 指令：
//   npm run seed     重新產生未來 14 天的「示範訂位」（真實訂位不受影響）
//   npm run reset    清空所有資料表並重建
//   npm run release  把「超過 10 分鐘未到」的訂位標成未到、釋出座位（排程任務的手動版）
// =========================================================
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const BOOKING_WINDOW_DAYS = 14;   // 可訂未來 14 天（含今天）
export const HOLD_MINUTES = 10;          // 座位保留 10 分鐘
export const MAX_ONLINE_GUESTS = 10;     // 線上最多 10 人
export const CLOSED_WEEKDAY = 1;         // 週一公休

export const DB_URL = process.env.POSTGRES_URL || process.env.DATABASE_URL || "";
export const IS_REMOTE = DB_URL !== "";
const LOCAL_DIR = "data/pgdata";

/* ---------- 設定資料：以程式碼為準，每次啟動同步到資料庫 ---------- */

/** TableType：units = 實體數量；bar 的單位是「座位」，其他是「桌／間」 */
const TABLE_TYPES = [
  { id: "two",  name: "二人桌", icon: "🍶", seatsPerUnit: 2,  units: 6, unitName: "張", mergeable: true,  mergeNote: "兩張可併成 4 人",   childSeat: true,  note: "靠窗區，適合約會與小聚" },
  { id: "four", name: "四人桌", icon: "🍲", seatsPerUnit: 4,  units: 5, unitName: "張", mergeable: true,  mergeNote: "兩張可併成 6–8 人", childSeat: true,  note: "主用餐區，可放兒童椅" },
  { id: "room", name: "包廂",   icon: "🚪", seatsPerUnit: 10, units: 1, unitName: "間", mergeable: false, mergeNote: "不併桌，6–10 人",   childSeat: true,  note: "獨立空間，整間低消 NT$8,000" },
  { id: "bar",  name: "吧台",   icon: "🔥", seatsPerUnit: 1,  units: 8, unitName: "席", mergeable: false, mergeNote: "不併桌，限 1–2 人", childSeat: false, note: "面對炭爐，不提供兒童椅" }
];

/** TimeSlot：maxGroups = 這個時段最多接幾組（廚房出餐量），就是投影片 8 的「最大組數限制」 */
const TIME_SLOTS = [
  { id: "L1", meal: "午餐", start: "11:30", end: "13:00", maxGroups: 6 },
  { id: "L2", meal: "午餐", start: "12:00", end: "13:30", maxGroups: 6 },
  { id: "L3", meal: "午餐", start: "13:00", end: "14:30", maxGroups: 5 },
  { id: "D1", meal: "晚餐", start: "17:30", end: "19:00", maxGroups: 8 },
  { id: "D2", meal: "晚餐", start: "18:00", end: "19:30", maxGroups: 8 },
  { id: "D3", meal: "晚餐", start: "18:30", end: "20:00", maxGroups: 8 },
  { id: "D4", meal: "晚餐", start: "19:30", end: "21:00", maxGroups: 6 },
  { id: "D5", meal: "晚餐", start: "20:00", end: "21:30", maxGroups: 5 }
];

/** CapacityRule：unitsNeeded = null 代表「依人數佔用座位」（吧台） */
const CAPACITY_RULES = [
  { minGuests: 1, maxGuests: 2,  key: "two",        tableTypeId: "two",  unitsNeeded: 1,    label: "二人桌" },
  { minGuests: 1, maxGuests: 2,  key: "bar",        tableTypeId: "bar",  unitsNeeded: null, label: "吧台", note: "依人數佔用座位" },
  { minGuests: 3, maxGuests: 4,  key: "four",       tableTypeId: "four", unitsNeeded: 1,    label: "四人桌" },
  { minGuests: 3, maxGuests: 4,  key: "two-merge",  tableTypeId: "two",  unitsNeeded: 2,    label: "二人桌併桌", note: "兩張二人桌併成一桌" },
  { minGuests: 5, maxGuests: 8,  key: "four-merge", tableTypeId: "four", unitsNeeded: 2,    label: "四人桌併桌", note: "兩張四人桌併成一桌" },
  { minGuests: 5, maxGuests: 8,  key: "room",       tableTypeId: "room", unitsNeeded: 1,    label: "包廂", optionMinGuests: 6, note: "整間低消 NT$8,000" },
  { minGuests: 9, maxGuests: 10, key: "room",       tableTypeId: "room", unitsNeeded: 1,    label: "包廂", note: "整間低消 NT$8,000" }
];

/** SpecialRequest */
const SPECIAL_REQUESTS = [
  { id: "birthday",   label: "慶生",     hint: "可代放蛋糕" },
  { id: "vegetarian", label: "素食",     hint: "蛋奶素／全素請寫在備註" },
  { id: "allergy",    label: "食物過敏", hint: "請在備註寫明過敏原", needsNote: true },
  { id: "wheelchair", label: "輪椅通行", hint: "安排一樓走道寬的座位" },
  { id: "stroller",   label: "嬰兒推車", hint: "安排可停放推車的座位" },
  { id: "window",     label: "靠窗座位", hint: "盡量安排，無法保證" }
];

/** 訂位狀態機（投影片 9）：佔用座位的狀態只有 confirmed、seated */
export const STATUSES = ["confirmed", "seated", "completed", "cancelled", "no_show"];
export const ACTIVE_STATUSES = ["confirmed", "seated"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS table_types (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '',
    seats_per_unit INTEGER NOT NULL, units INTEGER NOT NULL CHECK (units >= 0),
    unit_name TEXT NOT NULL, mergeable BOOLEAN NOT NULL, merge_note TEXT NOT NULL DEFAULT '',
    child_seat BOOLEAN NOT NULL, note TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS time_slots (
    id TEXT PRIMARY KEY, meal TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL,
    max_groups INTEGER NOT NULL CHECK (max_groups >= 0), sort INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS capacity_rules (
    min_guests INTEGER NOT NULL, max_guests INTEGER NOT NULL, option_key TEXT NOT NULL,
    table_type_id TEXT NOT NULL REFERENCES table_types(id),
    units_needed INTEGER,               -- NULL＝依人數佔用（吧台）
    label TEXT NOT NULL, option_min_guests INTEGER, note TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (min_guests, option_key)
  )`,
  `CREATE TABLE IF NOT EXISTS special_requests (
    id TEXT PRIMARY KEY, label TEXT NOT NULL, hint TEXT NOT NULL DEFAULT '',
    needs_note BOOLEAN NOT NULL DEFAULT false, sort INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS reservations (
    id TEXT PRIMARY KEY,                         -- 訂位編號，例如 R261226-NBMD
    date TEXT NOT NULL,                          -- '2026-12-26'（台灣日期）
    time_slot_id TEXT NOT NULL REFERENCES time_slots(id),
    party_size INTEGER NOT NULL CHECK (party_size BETWEEN 1 AND 10),
    option_key TEXT NOT NULL,
    table_type_id TEXT NOT NULL REFERENCES table_types(id),
    units_used INTEGER NOT NULL CHECK (units_used > 0),
    child_seats INTEGER NOT NULL DEFAULT 0 CHECK (child_seats BETWEEN 0 AND 3),
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    special_requests TEXT[] NOT NULL DEFAULT '{}',
    special_note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'confirmed'
      CHECK (status IN ('confirmed', 'seated', 'completed', 'cancelled', 'no_show')),
    hold_until TEXT NOT NULL,                    -- '18:40'：超過就可以釋出座位
    cancel_token TEXT NOT NULL,                  -- 取消用的祕密憑證
    is_demo BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    status_updated_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reservations_slot ON reservations (date, time_slot_id, status)`,
  // Supabase 會把 public 資料表開放給網頁 API；開 RLS 且不設規則＝只有伺服器能讀寫（客人電話不外流）
  `ALTER TABLE table_types ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE time_slots ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE capacity_rules ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE special_requests ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE reservations ENABLE ROW LEVEL SECURITY`
];

/* ---------- 日期工具：一律以台灣時間計算 ---------- */
export function todayISO() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
export function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function weekdayOf(iso) {
  return new Date(iso + "T00:00:00Z").getUTCDay();
}
export function taipeiTimeMs(dateISO, hhmm) {
  return Date.parse(`${dateISO}T${hhmm}:00+08:00`);
}

/* ---------- 連線（和診所 Supabase 版相同） ---------- */
export class ConfigError extends Error {}

function cleanConnectionString(url) {
  const u = new URL(url);
  for (const key of ["sslmode", "sslrootcert", "supa", "workaround", "pgbouncer"]) u.searchParams.delete(key);
  return u.toString();
}

async function createDbClient() {
  if (!IS_REMOTE) {
    if (process.env.VERCEL) {
      throw new ConfigError("尚未連接資料庫：請在 Vercel 專案的 Storage 分頁連接 Supabase，然後重新部署（Redeploy）");
    }
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const { PGlite } = await import("@electric-sql/pglite");
    const pglite = await PGlite.create(LOCAL_DIR);
    const wrap = q => (text, params) => q(text, params).then(r => ({ rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }));
    return {
      label: `本機 PGlite（${LOCAL_DIR}）`,
      query: wrap((t, p) => pglite.query(t, p)),
      transaction: fn => pglite.transaction(tx => fn({ query: wrap((t, p) => tx.query(t, p)) })),
      close: () => pglite.close()
    };
  }
  const { default: pg } = await import("pg");
  const host = new URL(DB_URL).hostname;
  const isLocalHost = host === "localhost" || host === "127.0.0.1";
  const pool = new pg.Pool({
    connectionString: cleanConnectionString(DB_URL),
    ssl: isLocalHost ? false : { rejectUnauthorized: false },   // 教學簡化：不驗證 Supabase 憑證
    max: 3,
    idleTimeoutMillis: 10000
  });
  return {
    label: `PostgreSQL（${host}）`,
    query: (t, p) => pool.query(t, p),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end()
  };
}

/** 建表＋同步設定＋視需要放入示範資料（上鎖，避免多個執行個體同時建表） */
async function initDatabase(db) {
  await db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(7240002)");
    for (const stmt of SCHEMA) await tx.query(stmt);

    for (const [i, t] of TABLE_TYPES.entries()) {
      await tx.query(
        `INSERT INTO table_types (id, name, icon, seats_per_unit, units, unit_name, mergeable, merge_note, child_seat, note, sort)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, icon=EXCLUDED.icon, seats_per_unit=EXCLUDED.seats_per_unit,
           units=EXCLUDED.units, unit_name=EXCLUDED.unit_name, mergeable=EXCLUDED.mergeable, merge_note=EXCLUDED.merge_note,
           child_seat=EXCLUDED.child_seat, note=EXCLUDED.note, sort=EXCLUDED.sort`,
        [t.id, t.name, t.icon, t.seatsPerUnit, t.units, t.unitName, t.mergeable, t.mergeNote, t.childSeat, t.note, i]
      );
    }
    for (const [i, s] of TIME_SLOTS.entries()) {
      await tx.query(
        `INSERT INTO time_slots (id, meal, start_time, end_time, max_groups, sort) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET meal=EXCLUDED.meal, start_time=EXCLUDED.start_time, end_time=EXCLUDED.end_time,
           max_groups=EXCLUDED.max_groups, sort=EXCLUDED.sort`,
        [s.id, s.meal, s.start, s.end, s.maxGroups, i]
      );
    }
    await tx.query("DELETE FROM capacity_rules");
    for (const [i, r] of CAPACITY_RULES.entries()) {
      await tx.query(
        `INSERT INTO capacity_rules (min_guests, max_guests, option_key, table_type_id, units_needed, label, option_min_guests, note, sort)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [r.minGuests, r.maxGuests, r.key, r.tableTypeId, r.unitsNeeded, r.label, r.optionMinGuests ?? null, r.note || "", i]
      );
    }
    for (const [i, s] of SPECIAL_REQUESTS.entries()) {
      await tx.query(
        `INSERT INTO special_requests (id, label, hint, needs_note, sort) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET label=EXCLUDED.label, hint=EXCLUDED.hint, needs_note=EXCLUDED.needs_note, sort=EXCLUDED.sort`,
        [s.id, s.label, s.hint, !!s.needsNote, i]
      );
    }
    // 未來幾天沒有任何示範訂位（第一次啟動，或已經過了兩週）→ 自動補上
    const r = await tx.query("SELECT COUNT(*)::int AS n FROM reservations WHERE is_demo AND date >= $1", [todayISO()]);
    if (r.rows[0].n === 0) await seedDemo(tx);
  });
}

let dbPromise = null;
export function getDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await createDbClient();
      await initDatabase(db);
      return db;
    })().catch(err => { dbPromise = null; throw err; });
  }
  return dbPromise;
}

/* ---------- 示範訂位：模擬「其他客人」已訂走的桌位 ---------- */
function seed(str) {
  let h = 2166136261;
  for (const ch of str) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h / 4294967295;
}

export async function seedDemo(tx) {
  await tx.query("DELETE FROM reservations WHERE is_demo");
  const today = todayISO();
  // 每組示範客人坐哪種桌型、佔幾個單位、幾個人（依序輪流）
  const pattern = [
    { t: "two", u: 1, p: 2 }, { t: "four", u: 1, p: 4 }, { t: "bar", u: 2, p: 2 }, { t: "two", u: 1, p: 2 },
    { t: "four", u: 1, p: 3 }, { t: "room", u: 1, p: 8 }, { t: "two", u: 1, p: 1 }, { t: "four", u: 1, p: 4 }
  ];
  const units = Object.fromEntries(TABLE_TYPES.map(t => [t.id, t.units]));
  const rows = [];
  for (let i = 0; i < BOOKING_WINDOW_DAYS; i++) {
    const date = addDays(today, i);
    const wd = weekdayOf(date);
    if (wd === CLOSED_WEEKDAY) continue;
    const weekend = wd === 0 || wd === 6;
    for (const s of TIME_SLOTS) {
      // 週末 18:30 接滿（管理容量用完）；其他時段依日期與時段產生不同熱門度
      const ratio = weekend && s.id === "D3" ? 1
        : Math.min(0.95, seed(date + s.id) * 0.7 + (["L2", "D2", "D3"].includes(s.id) ? 0.25 : 0) + (weekend ? 0.15 : 0));
      const target = Math.round(s.maxGroups * ratio);
      const used = { two: 0, four: 0, room: 0, bar: 0 };
      let k = Math.floor(seed(date + s.id + "p") * pattern.length);
      for (let g = 0, tries = 0; g < target && tries < 40; tries++, k++) {
        const p = pattern[k % pattern.length];
        if (used[p.t] + p.u > units[p.t]) continue;
        used[p.t] += p.u;
        rows.push([`D${date.replaceAll("-", "").slice(2)}-${s.id}${g}`, date, s.id, p.p, p.t, p.t, p.u, addHold(s.start)]);
        g++;
      }
    }
  }
  // 一次寫入（一條 INSERT，多組 VALUES）
  const params = [], values = [];
  for (const r of rows) {
    const b = params.length;
    params.push(...r);
    values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},'示範客人','0900000000',$${b + 8},gen_random_uuid()::text,true)`);
  }
  if (values.length) {
    await tx.query(
      `INSERT INTO reservations (id, date, time_slot_id, party_size, option_key, table_type_id, units_used, name, phone, hold_until, cancel_token, is_demo)
       VALUES ${values.join(",")}`,
      params
    );
  }
  return rows.length;
}

export function addHold(hhmm, minutes = HOLD_MINUTES) {
  const [h, m] = hhmm.split(":").map(Number);
  const t = h * 60 + m + minutes;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

/** 排程任務：超過保留時間仍是 confirmed 的訂位 → 標成 no_show，座位就會釋出
 *  正式版用 Supabase 的 pg_cron 每 5 分鐘執行一次同樣的 SQL（見 README） */
export const RELEASE_SQL = `
  UPDATE reservations
  SET status = 'no_show', status_updated_at = now()
  WHERE status = 'confirmed' AND NOT is_demo
    AND ((date || ' ' || hold_until)::timestamp AT TIME ZONE 'Asia/Taipei') < now()
  RETURNING id`;

export async function resetDatabase() {
  const db = await createDbClient();
  for (const t of ["reservations", "capacity_rules", "special_requests", "time_slots", "table_types"]) {
    await db.query(`DROP TABLE IF EXISTS ${t}`);
  }
  await initDatabase(db);
  return db;
}

/* ---------- 直接執行 node db.js --seed / --reset / --release ---------- */
function isRunDirectly() {
  try { return !!process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]); }
  catch { return false; }
}
if (isRunDirectly()) {
  try {
    if (process.argv.includes("--reset")) {
      const db = await resetDatabase();
      console.log(`✔ 已清空並重建 ${db.label}，並放入示範訂位`);
      await db.close();
    } else if (process.argv.includes("--seed")) {
      const db = await getDb();
      const n = await db.transaction(tx => seedDemo(tx));
      console.log(`✔ 已在 ${db.label} 重新產生 ${n} 筆示範訂位（真實訂位不受影響）`);
      await db.close();
    } else if (process.argv.includes("--release")) {
      const db = await getDb();
      const r = await db.query(RELEASE_SQL);
      console.log(`✔ 已把 ${r.rows.length} 筆逾時未到的訂位標成 no_show，座位已釋出`);
      await db.close();
    } else {
      console.log("用法：npm run seed ／ npm run reset ／ npm run release");
    }
  } catch (err) {
    console.error("✘ 失敗：", err.message);
    process.exitCode = 1;
  }
}
