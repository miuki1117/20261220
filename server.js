// =========================================================
// server.js：餐廳訂位 API（Express + PostgreSQL / Supabase）
//
// API 一覽
//   GET    /api/health                         伺服器與資料庫狀態
//   GET    /api/config                         桌型、時段、容量規則、特殊需求、可訂日期
//   GET    /api/availability?date=&guests=&childSeats=
//                                              某天每個時段、每種桌型還能接幾組（不含任何個資）
//   POST   /api/reservations                   建立訂位（交易＋上鎖，不會超收）
//   GET    /api/reservations/:id               查詢自己的訂位（需 X-Cancel-Token）
//   DELETE /api/reservations/:id               取消自己的訂位（需 X-Cancel-Token）
// =========================================================
import express from "express";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDb, todayISO, addDays, weekdayOf, taipeiTimeMs, addHold, ConfigError, IS_REMOTE,
  BOOKING_WINDOW_DAYS, HOLD_MINUTES, MAX_ONLINE_GUESTS, CLOSED_WEEKDAY, ACTIVE_STATUSES
} from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class ApiError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status; this.code = code; this.fields = fields;
  }
}

/* ---------- 設定資料：從資料庫讀出，同一個執行個體只讀一次 ---------- */
let configCache = null;
async function getConfig() {
  if (configCache) return configCache;
  const db = await getDb();
  const [t, s, c, r] = await Promise.all([
    db.query("SELECT * FROM table_types ORDER BY sort"),
    db.query("SELECT * FROM time_slots ORDER BY sort"),
    db.query("SELECT * FROM capacity_rules ORDER BY sort"),
    db.query("SELECT * FROM special_requests ORDER BY sort")
  ]);
  configCache = {
    tableTypes: t.rows.map(x => ({
      id: x.id, name: x.name, icon: x.icon, seatsPerUnit: x.seats_per_unit, units: x.units, unitName: x.unit_name,
      mergeable: x.mergeable, mergeNote: x.merge_note, childSeat: x.child_seat, note: x.note
    })),
    timeSlots: s.rows.map(x => ({ id: x.id, meal: x.meal, start: x.start_time, end: x.end_time, maxGroups: x.max_groups })),
    capacityRules: c.rows.map(x => ({
      minGuests: x.min_guests, maxGuests: x.max_guests, key: x.option_key, tableTypeId: x.table_type_id,
      unitsNeeded: x.units_needed, label: x.label, optionMinGuests: x.option_min_guests, note: x.note
    })),
    specialRequests: r.rows.map(x => ({ id: x.id, label: x.label, hint: x.hint, needsNote: x.needs_note }))
  };
  return configCache;
}

/* ---------- 日期 ---------- */
function bookableDates() {
  const today = todayISO();
  return Array.from({ length: BOOKING_WINDOW_DAYS }, (_, i) => {
    const date = addDays(today, i);
    const weekday = weekdayOf(date);
    return { date, weekday, closed: weekday === CLOSED_WEEKDAY };
  });
}
function isPast(date, slot) {
  return taipeiTimeMs(date, slot.start) - Date.now() < 30 * 60 * 1000;   // 30 分鐘內就要開始的時段不開放
}
function dateLabel(iso) {
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}（週${"日一二三四五六"[weekdayOf(iso)]}）`;
}

/* =========================================================
   容量計算（投影片 8）
   某選項還能接幾組 = min( 實體容量剩幾組 , 管理容量剩幾組 )
     實體容量剩幾組 = ⌊（桌型總數 − 已佔用單位）÷ 每組需要的單位⌋
     管理容量剩幾組 = 時段最大組數限制 − 這個時段已確認的組數
   ========================================================= */
async function usageForDate(q, date) {
  const r = await q(
    `SELECT time_slot_id, table_type_id, SUM(units_used)::int AS units, COUNT(*)::int AS groups
     FROM reservations
     WHERE date = $1 AND status = ANY($2)
     GROUP BY time_slot_id, table_type_id`,
    [date, ACTIVE_STATUSES]
  );
  return r.rows;
}

function computeSlot(cfg, usageRows, date, slot, guests, childSeats) {
  const rows = usageRows.filter(u => u.time_slot_id === slot.id);
  const activeGroups = rows.reduce((n, u) => n + u.groups, 0);
  const managementLeft = Math.max(0, slot.maxGroups - activeGroups);
  const options = cfg.capacityRules
    .filter(o => guests >= o.minGuests && guests <= o.maxGuests && (!o.optionMinGuests || guests >= o.optionMinGuests))
    .map(o => {
      const table = cfg.tableTypes.find(t => t.id === o.tableTypeId);
      const units = o.unitsNeeded ?? guests;
      const usedUnits = rows.find(u => u.table_type_id === o.tableTypeId)?.units || 0;
      const physicalGroups = Math.max(0, Math.floor((table.units - usedUnits) / units));
      const blocked = childSeats > 0 && !table.childSeat ? "不提供兒童椅" : "";
      const groups = blocked ? 0 : Math.min(physicalGroups, managementLeft);
      return { key: o.key, label: o.label, note: o.note || table.note, tableTypeId: o.tableTypeId, icon: table.icon, units, physicalGroups, groups, blocked };
    });
  const past = isPast(date, slot);
  const physicalSum = options.reduce((n, o) => n + (o.blocked ? 0 : o.physicalGroups), 0);
  return {
    id: slot.id, meal: slot.meal, start: slot.start, end: slot.end, past,
    maxGroups: slot.maxGroups, activeGroups, managementLeft,
    totalGroups: past ? 0 : Math.min(physicalSum, managementLeft),
    options: past ? options.map(o => ({ ...o, groups: 0 })) : options
  };
}

function parseIntIn(v, min, max) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function checkDate(date) {
  const d = bookableDates().find(x => x.date === date);
  if (!d) throw new ApiError(400, "INVALID_DATE", `只能預訂未來 ${BOOKING_WINDOW_DAYS} 天內的日期`);
  if (d.closed) throw new ApiError(400, "CLOSED", "週一公休，請選擇其他日期");
}

/* ---------- 驗證訂位資料（前端驗證可以被繞過，後端一定要再檢查） ---------- */
async function validateReservation(body = {}) {
  const cfg = await getConfig();
  const fields = {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const phone = typeof body.phone === "string" ? body.phone.replace(/[\s-]/g, "") : "";
  const note = typeof body.specialNote === "string" ? body.specialNote.trim() : "";
  const guests = parseIntIn(body.partySize, 1, MAX_ONLINE_GUESTS);
  const childSeats = parseIntIn(body.childSeats ?? 0, 0, 3);
  const specials = Array.isArray(body.specialRequests) ? [...new Set(body.specialRequests)] : [];

  if (!name) fields.name = "請填寫姓名";
  else if ([...name].length > 20) fields.name = "姓名最多 20 字";
  if (!/^09\d{8}$/.test(phone)) fields.phone = "請輸入 09 開頭的 10 碼手機號碼";
  if (guests === null) fields.partySize = `線上訂位限 1–${MAX_ONLINE_GUESTS} 人`;
  if (childSeats === null) fields.childSeats = "兒童椅最多 3 張";
  if (specials.some(id => !cfg.specialRequests.find(s => s.id === id))) fields.specialRequests = "特殊需求選項不正確";
  else if (specials.some(id => cfg.specialRequests.find(s => s.id === id).needsNote) && !note) fields.specialNote = "勾選「食物過敏」時，請在備註寫明過敏原";
  if ([...note].length > 150) fields.specialNote = "備註最多 150 字";
  if (body.agreeRules !== true) fields.agreeRules = "請先勾選同意訂位規則";
  if (Object.keys(fields).length) throw new ApiError(400, "VALIDATION", "資料格式不正確", fields);

  checkDate(body.date);
  const slot = cfg.timeSlots.find(s => s.id === body.timeSlotId);
  if (!slot) throw new ApiError(400, "INVALID_SLOT", "時段不正確");
  if (isPast(body.date, slot)) throw new ApiError(400, "INVALID_SLOT", "這個時段已經過了，請改選其他時段");

  return { date: body.date, slot, guests, childSeats, optionKey: String(body.optionKey || ""), name, phone, specials, note };
}

function makeReservationId(date) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) code += chars[crypto.randomInt(chars.length)];
  return `R${date.replaceAll("-", "").slice(2)}-${code}`;
}

/** 建立訂位：交易裡先鎖「這一天的這個時段」，再重新計算名額、寫入。
 *  PostgreSQL 允許多人同時寫入，不上鎖的話，兩台手機同時訂最後一桌都會成功（超收）。 */
async function createReservation(input) {
  const cfg = await getConfig();
  const db = await getDb();
  const cancelToken = crypto.randomBytes(16).toString("hex");
  const holdUntil = addHold(input.slot.start);

  const row = await db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${input.date}|${input.slot.id}`]);

    const usage = await usageForDate((t, p) => tx.query(t, p), input.date);
    const slotInfo = computeSlot(cfg, usage, input.date, input.slot, input.guests, input.childSeats);
    const option = slotInfo.options.find(o => o.key === input.optionKey);
    if (!option) throw new ApiError(400, "INVALID_OPTION", `${input.guests} 人不能選這個桌型`, { optionKey: "請重新選擇桌型" });
    if (option.blocked) throw new ApiError(400, "INVALID_OPTION", `${option.label}${option.blocked}`, { childSeats: `${option.label}${option.blocked}` });
    if (option.groups === 0) {
      const reason = slotInfo.managementLeft === 0 ? "這個時段已達最大接待組數" : `${option.label}已被訂滿`;
      throw new ApiError(409, "SLOT_FULL", `${reason}，請改選其他時段或桌型`);
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const id = makeReservationId(input.date);
      const exists = await tx.query("SELECT 1 FROM reservations WHERE id = $1", [id]);
      if (exists.rows.length) continue;   // 編號撞號（機率極低）就換一個
      const r = await tx.query(
        `INSERT INTO reservations
           (id, date, time_slot_id, party_size, option_key, table_type_id, units_used, child_seats,
            name, phone, special_requests, special_note, status, hold_until, cancel_token)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'confirmed',$13,$14)
         RETURNING *`,
        [id, input.date, input.slot.id, input.guests, option.key, option.tableTypeId, option.units, input.childSeats,
         input.name, input.phone, input.specials, input.note, holdUntil, cancelToken]
      );
      return r.rows[0];
    }
    throw new Error("無法產生訂位編號");
  });   // ← COMMIT，鎖自動釋放

  return { ...(await publicReservation(row)), cancelToken };
}

async function publicReservation(row) {
  const cfg = await getConfig();
  const slot = cfg.timeSlots.find(s => s.id === row.time_slot_id);
  const opt = cfg.capacityRules.find(o => o.key === row.option_key);
  const p = String(row.phone);
  return {
    id: row.id, status: row.status, date: row.date, timeSlotId: row.time_slot_id, time: slot?.start,
    partySize: row.party_size, optionKey: row.option_key, tableOption: opt?.label || row.table_type_id,
    tableTypeId: row.table_type_id, childSeats: row.child_seats, name: row.name,
    phone: `${p.slice(0, 4)}-***-${p.slice(-3)}`,
    specialRequests: row.special_requests || [], specialNote: row.special_note,
    holdUntil: row.hold_until, cancelDeadline: cancelDeadlineText(row)
  };
}

/** 取消期限：一般座位＝用餐前一天 18:00；包廂＝用餐 3 天前（當天 00:00 起不可線上取消） */
function cancelDeadlineMs(row) {
  return row.table_type_id === "room"
    ? taipeiTimeMs(addDays(row.date, -2), "00:00")
    : taipeiTimeMs(addDays(row.date, -1), "18:00");
}
function cancelDeadlineText(row) {
  return row.table_type_id === "room" ? `${dateLabel(addDays(row.date, -3))}前` : `${dateLabel(addDays(row.date, -1))} 18:00 前`;
}

async function findOwnReservation(req) {
  const db = await getDb();
  const id = String(req.params.id || "");
  const token = String(req.get("X-Cancel-Token") || "");
  const r = /^R\d{6}-[A-Z0-9]{4}$/.test(id) ? await db.query("SELECT * FROM reservations WHERE id = $1", [id]) : { rows: [] };
  const row = r.rows[0];
  if (!row || row.is_demo) throw new ApiError(404, "NOT_FOUND", "找不到這筆訂位");
  const a = Buffer.from(String(row.cancel_token)), b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new ApiError(404, "NOT_FOUND", "找不到這筆訂位");
  return row;
}

/* ---------- Express ---------- */
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));   // Vercel 會改由 CDN 提供 public/
app.use("/api", (req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

app.get("/api/health", async (req, res) => {
  await getDb();
  res.json({ ok: true, database: IS_REMOTE ? "postgres" : "local-pglite", runtime: process.env.VERCEL ? "vercel" : "local", today: todayISO() });
});

app.get("/api/config", async (req, res) => {
  res.json({
    ...(await getConfig()),
    rules: { holdMinutes: HOLD_MINUTES, maxGuests: MAX_ONLINE_GUESTS, bookingWindowDays: BOOKING_WINDOW_DAYS },
    today: todayISO(),
    dates: bookableDates()
  });
});

app.get("/api/availability", async (req, res) => {
  const date = String(req.query.date || "");
  checkDate(date);
  const guests = parseIntIn(req.query.guests, 1, MAX_ONLINE_GUESTS);
  const childSeats = parseIntIn(req.query.childSeats ?? 0, 0, 3);
  if (guests === null || childSeats === null) throw new ApiError(400, "VALIDATION", "人數或兒童椅數量不正確");
  const cfg = await getConfig();
  const db = await getDb();
  const usage = await usageForDate((t, p) => db.query(t, p), date);
  res.json({ date, guests, childSeats, slots: cfg.timeSlots.map(s => computeSlot(cfg, usage, date, s, guests, childSeats)) });
});

app.post("/api/reservations", async (req, res) => {
  const input = await validateReservation(req.body);
  const result = await createReservation(input);
  console.log(`[訂位] ${result.id} ${result.date} ${result.time} ${result.partySize} 人 ${result.tableOption}`);
  res.status(201).json(result);
});

app.get("/api/reservations/:id", async (req, res) => {
  res.json(await publicReservation(await findOwnReservation(req)));
});

app.delete("/api/reservations/:id", async (req, res) => {
  const row = await findOwnReservation(req);
  if (row.status !== "confirmed") throw new ApiError(409, "NOT_CANCELLABLE", "這筆訂位目前的狀態不能取消");
  if (Date.now() > cancelDeadlineMs(row)) {
    throw new ApiError(403, "TOO_LATE", `已超過線上取消期限（${cancelDeadlineText(row)}），請來電 02-2700-1234`);
  }
  const db = await getDb();
  const r = await db.query(
    "UPDATE reservations SET status = 'cancelled', status_updated_at = now() WHERE id = $1 AND status = 'confirmed' RETURNING *",
    [row.id]
  );
  console.log(`[取消] ${row.id}`);
  res.json(await publicReservation(r.rows[0] || row));
});

app.use("/api", (req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "沒有這個 API" } }));

app.use((err, req, res, next) => {
  if (err instanceof ApiError) return res.status(err.status).json({ error: { code: err.code, message: err.message, fields: err.fields } });
  if (err instanceof ConfigError) return res.status(503).json({ error: { code: "DB_NOT_CONFIGURED", message: err.message } });
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: { code: "BAD_JSON", message: "JSON 格式錯誤" } });
  if (["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"].includes(err.code) ||
      /Tenant or user not found|connection terminated|timeout exceeded|getaddrinfo/i.test(err.message || "")) {
    console.error("資料庫連線失敗：", err.message);
    return res.status(503).json({ error: { code: "DB_UNAVAILABLE", message: "暫時連不到資料庫。若使用 Supabase 免費方案，專案可能因一週沒有使用而暫停，請到 Supabase 主控台按 Resume project。" } });
  }
  console.error(err);
  res.status(500).json({ error: { code: "SERVER_ERROR", message: "伺服器發生錯誤，請稍後再試" } });
});

/* ---------- 本機啟動（Vercel 上不會執行） ---------- */
if (!process.env.VERCEL) {
  const PORT = Number(process.env.PORT) || 3000;
  getDb().then(db => {
    const server = app.listen(PORT, "0.0.0.0", () => {
      console.log("\n🔥 簷下炭火食堂 訂位伺服器已啟動（Supabase 版）");
      console.log(`   本機：      http://localhost:${PORT}`);
      for (const nets of Object.values(os.networkInterfaces())) {
        for (const n of nets || []) if (n.family === "IPv4" && !n.internal) console.log(`   同網路裝置：http://${n.address}:${PORT}`);
      }
      console.log(`   資料庫：    ${db.label}`);
      console.log("   按 Ctrl + C 停止\n");
    });
    const shutdown = () => server.close(async () => { await db.close(); process.exit(0); });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }).catch(err => { console.error("✘ 資料庫連線失敗：", err.message); process.exit(1); });
}

export default app;
