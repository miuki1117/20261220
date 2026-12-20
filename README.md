# 簷下炭火食堂：訂位網站（Supabase 教學版）

第七講「餐廳訂位網站」前端原型的後端版本。名額由後端資料庫即時計算，多人同時訂位也不會超收。

> 店名、菜單、地址、電話與示範訂位皆為虛構的教學資料，請勿輸入真實個資。

| 執行環境 | 資料庫 |
|---|---|
| 本機（`npm start`） | PGlite（npm 套件內建的 PostgreSQL，資料在 `data/pgdata`，不用另外安裝） |
| Vercel | Supabase（連接後自動取得 `POSTGRES_URL`） |

## 啟動

需要 Node.js 20.6 以上（建議 22 LTS）。

```bash
npm install
npm start
```

開啟 http://localhost:3000 。不要直接雙擊 `public/index.html`，那樣連不到後端。

## 常用指令

| 指令 | 說明 |
|---|---|
| `npm start` | 啟動伺服器 |
| `npm run reset` | 清空所有資料表並重建，放入示範訂位 |
| `npm run seed` | 只重新產生示範訂位，真實訂位不受影響 |
| `npm run release` | 把超過保留時間（10 分鐘）仍未到的訂位標成未到、釋出座位 |

## 專案結構

```
restaurant-booking-supabase/
├── server.js        API：設定、名額、訂位（交易＋上鎖）、查詢、取消
├── db.js            資料庫連線、五張資料表、示範訂位、釋出座位的 SQL
├── public/
│   └── index.html   前端網頁（由前端原型改成呼叫 API）
├── vercel.json      函式區域設在東京（hnd1）
└── package.json
```

## 五張資料表（對應投影片 7）

| 資料表 | 資料模型 | 內容 |
|---|---|---|
| `table_types` | TableType | 桌型、數量（實體容量）、可否併桌、可否放兒童椅 |
| `time_slots` | TimeSlot | 時段與 `max_groups`（管理容量：一個時段最多接幾組） |
| `capacity_rules` | CapacityRule | 幾個人可以坐哪些桌型、各佔幾個單位 |
| `special_requests` | SpecialRequest | 慶生、素食、過敏等選項 |
| `reservations` | Reservation | 訂位紀錄與狀態（confirmed／seated／completed／cancelled／no_show） |

所有資料表都開啟 RLS，Supabase 的公開 API 讀不到客人資料。

## 名額怎麼算（對應投影片 8）

```
某桌型還能接幾組 = min( 實體容量剩幾組 , 管理容量剩幾組 )
  實體容量剩幾組 = ⌊（桌型總數 − 已佔用單位）÷ 每組需要的單位⌋
  管理容量剩幾組 = 時段最大組數 − 這個時段已確認的組數
```

建立訂位時，後端在交易裡用 `pg_advisory_xact_lock` 鎖住「這一天的這個時段」，再重新算一次名額才寫入，所以兩台手機同時訂最後一桌，只會有一台成功。

## API

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/health` | 伺服器狀態，`"database":"postgres"` 代表已連上 Supabase |
| GET | `/api/config` | 桌型、時段、容量規則、特殊需求、可訂日期 |
| GET | `/api/availability?date=&guests=&childSeats=` | 各時段、各桌型還能接幾組（不含個資） |
| POST | `/api/reservations` | 建立訂位 |
| GET | `/api/reservations/:id` | 查詢自己的訂位（標頭帶 `X-Cancel-Token`） |
| DELETE | `/api/reservations/:id` | 取消自己的訂位（標頭帶 `X-Cancel-Token`） |

錯誤代碼：`VALIDATION`（欄位錯誤）、`SLOT_FULL`（額滿）、`INVALID_OPTION`（人數不能選這個桌型）、`CLOSED`（公休）、`TOO_LATE`（超過取消期限）、`NOT_FOUND`。

## 自動釋出逾時未到的座位（Supabase Cron）

在 Supabase 主控台 Integrations → Cron 啟用後，於 SQL Editor 執行：

```sql
select cron.schedule(
  'release-no-show',
  '*/5 * * * *',
  $$
  UPDATE reservations
  SET status = 'no_show', status_updated_at = now()
  WHERE status = 'confirmed' AND NOT is_demo
    AND ((date || ' ' || hold_until)::timestamp AT TIME ZONE 'Asia/Taipei') < now()
  $$
);
```
