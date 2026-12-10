import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line, PieChart, Pie, Cell,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from "recharts";
import {
  Plus, Trash2, Pencil, X, TrendingUp, TrendingDown, Wallet, Users,
  CalendarCheck, BarChart3, Check, ChevronLeft, ChevronRight, Receipt, Package,
  Search, UserPlus, User,
} from "lucide-react";
import { loadKey, saveKey } from "./storage";
import { COUPON_KEY, availableCoupons, planDiscount, applyCoupon, rewardLabel } from "./coupons";
import { loadGrants, markUsed, releaseForGroup } from "./coupon-store";
import PayrollLock from "./payroll-lock";
import { blankCustomer } from "./salon-customers";
import { STORES, storeName, BRAND } from "./stores";
import {
  SERVICE_KEY, normalizeServices, incomeCategories, priceChipsByCategory, staffFixedPlans, applyPlan,
} from "./services";

const FONT_IMPORT = `@import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,600;9..144,700&family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500;600&display=swap');`;

const INK = "#26211C";
const PAPER = "#F6F1E6";
const PAPER_LINE = "#E3D8BE";
const PAPER_RAISED = "#FCFAF3";
const BRASS = "#A9812F";
const BRASS_DARK = "#7C5E20";
const BRASS_LIGHT = "#F4E7C8";
const WINE = "#7B3B34";
const WINE_LIGHT = "#F2E1DE";
const SAGE = "#4F6B4F";
const SAGE_LIGHT = "#E3EADD";
const MUTED = "#8A8072";

// 收入分類直接來自服務價目表（服務與設定裡改，這邊自動跟著變）。
// 舊資料如果用到已刪除的分類（例如「染燙」），下面的 withLegacy 會補回來，
// 避免那些記錄在選單裡找不到對應項目。
const FALLBACK_INCOME = ["剪髮", "染燙", "護髮", "頭皮護理", "產品銷售", "其他收入"];

function withLegacy(list, transactions) {
  const set = new Set(list);
  (transactions || []).forEach((t) => {
    if (t.type === "income" && t.category && !set.has(t.category)) {
      set.add(t.category);
      list = [...list, t.category];
    }
  });
  return list;
}
const EXPENSE_CATEGORIES = ["物料耗材", "房租", "水電瓦斯", "行銷廣告", "設備維修", "員工薪資", "其他支出"];
const PAYMENT_METHODS = ["現金", "信用卡", "行動支付", "銀行轉帳"];

const TX_KEY = "finance:transactions";
const STAFF_KEY = "finance:staff";
const CLOSING_KEY = "finance:closings";
const ASSISTANT_ITEMS_KEY = "finance:assistantItems";
const DESIGNER_DEDUCTIONS_KEY = "finance:designerDeductions";
const ITEM_TEMPLATES_KEY = "finance:staffItemTemplates";
const MATERIALS_KEY = "finance:materials";
// 顧客資料與班表預約：記帳時用來選客人（預約只讀不寫）
const CUSTOMER_KEY = "customers:list";
const APPT_KEY = "appointments:list";
const LIVE_APPT_STATUSES = ["pending", "confirmed", "arrived", "done"];

const ALL_STORES = "__all__";
const NO_STORE = "__none__";

/** 依分店篩選交易。未指定分店的舊資料歸在「未指定」。 */
function filterByStore(txs, storeId) {
  if (!storeId || storeId === ALL_STORES) return txs;
  if (storeId === NO_STORE) return txs.filter((t) => !t.storeId);
  return txs.filter((t) => t.storeId === storeId);
}
const DEFAULT_ASSISTANT_TEMPLATES = ["全勤獎金", "業績獎金", "交通津貼", "伙食津貼", "遲到扣款", "請假扣款"];
const DEFAULT_MATERIAL_RATE = 10;
const DEFAULT_SALE_DISCOUNT = 0.6; // 產品銷售預設折數（六折）
const PRODUCT_COST_RATE = 0.5; // 產品成本 = 定價 5 折

/**
 * 產品銷售算給設計師的業績 = 實收 − 定價 × 5 折 × 數量（也就是賣 6 折時中間那一成）。
 * 舊紀錄沒記商品或物料沒填售價時，以「實收 ÷ 6」估算（6 折賣出時剛好是定價一成）。
 */
function productMarginOf(t, materials) {
  const m = t.materialId ? (materials || []).find((x) => x.id === t.materialId) : null;
  const price = m ? Number(m.price) || 0 : 0;
  const qty = Number(t.qty) || 0;
  if (price > 0 && qty > 0) return Math.max(0, t.amount - price * PRODUCT_COST_RATE * qty);
  return Math.max(0, t.amount / 6);
}

/**
 * 設計師在一批收入裡的業績與預估抽成（每日業績與薪資共用同一套算法）：
 *   服務：扣基本物料 % 後乘抽成 %
 *   產品：只算差價，差價整筆歸設計師
 */
function designerPerformance(txs, s, materials) {
  let service = 0;
  let product = 0;
  txs.forEach((t) => {
    if (t.category === "產品銷售") product += productMarginOf(t, materials);
    else service += t.amount;
  });
  const materialRate = s.defaultMaterialRate ?? DEFAULT_MATERIAL_RATE;
  const baseMaterial = service * (materialRate / 100);
  const net = service - baseMaterial;
  const serviceCommission = net * ((s.commissionRate || 0) / 100);
  return {
    service, product, revenue: service + product,
    materialRate, baseMaterial, net, serviceCommission,
    commission: serviceCommission + product,
  };
}

function uid() {
  return (crypto.randomUUID ? crypto.randomUUID() : "id-" + Date.now() + "-" + Math.random().toString(16).slice(2));
}
function groupTx(list) {
  const map = new Map();
  const order = [];
  list.forEach((t) => {
    const gid = t.groupId || t.id;
    if (!map.has(gid)) {
      map.set(gid, {
        groupId: gid, date: t.date, type: t.type, note: t.note,
        paymentMethod: t.paymentMethod, staffId: t.staffId, storeId: t.storeId || "",
        customerId: t.customerId || "",
        items: [], amount: 0,
      });
      order.push(gid);
    }
    const g = map.get(gid);
    // stockTracked：這筆有沒有記下扣了哪個商品（舊資料沒有，刪除或修改時無法自動回補庫存）
    g.items.push({
      id: t.id, category: t.category, amount: t.amount,
      materialId: t.materialId || "", qty: Number(t.qty) || 0,
      stockTracked: Object.prototype.hasOwnProperty.call(t, "materialId"),
      couponId: t.couponId || "", couponGrantId: t.couponGrantId || "",
      discount: Number(t.discount) || 0, originalAmount: t.originalAmount,
    });
    g.amount += t.amount;
  });
  return order.map((gid) => map.get(gid));
}
function fmtMoney(n) {
  const v = Math.round(Number(n) || 0);
  return "NT$" + v.toLocaleString("zh-TW");
}
function fmtSigned(n) {
  const v = Math.round(Number(n) || 0);
  return (v >= 0 ? "+" : "") + v.toLocaleString("zh-TW");
}
function todayStr() {
  // 用本機（台灣）時間；toISOString 是國際標準時間，凌晨 0～8 點會變成前一天
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function monthKey(dateStr) {
  return (dateStr || "").slice(0, 7);
}
function monthLabel(mk) {
  if (!mk) return "";
  const [y, m] = mk.split("-");
  return y + "年" + Number(m) + "月";
}
/** 以本機時間算的這個月 YYYY-MM */
function currentMonthKey() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
/** 往前或往後推 n 個月 */
function shiftMonth(mk, n) {
  const [y, m] = mk.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
/** 某個月的最後一天 YYYY-MM-DD（薪資支出記在這天，月報表才會算在那個月） */
function monthEnd(mk) {
  const [y, m] = mk.split("-").map(Number);
  return mk + "-" + String(new Date(y, m, 0).getDate()).padStart(2, "0");
}
function addMonths(mk, delta) {
  const [y, m] = mk.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
function last6Months(mk) {
  const arr = [];
  for (let i = 5; i >= 0; i--) arr.push(addMonths(mk, -i));
  return arr;
}

/**
 * 建立記帳表單的一列預設資料：選了某個分類之後，
 * 自動代入該分類價目裡的「第一個」分級（老闆 2026-12-10 指定：照價目表順序，不是最便宜）。
 * 選了有固定方案的設計師則代入他的方案價。
 * 分級是不是「起價」不影響這裡的自動選擇，起價只是顯示上多一個「起」字。
 */
function defaultRowFor(category, priceChips, plan) {
  const entry = (priceChips || {})[category];
  const fixed = plan && plan[category];
  const lowest = fixed ? { id: fixed.chipId, price: fixed.price } : entry && entry.chips.length
    ? entry.chips[0]
    : null;
  return {
    id: uid(), category, materialId: "", qty: 1,
    amount: lowest ? String(lowest.price) : "",
    chipId: lowest ? lowest.id : "", addonIds: [],
  };
}

/**
 * 表單的一列 → 一筆交易。
 * 產品銷售會記下扣了哪個商品、幾個，之後刪除或修改時才能把庫存加回去。
 * r.legacy = 舊資料（當初沒記扣了哪個商品），維持原樣、不動庫存。
 */
function buildTx(r, meta, groupId, id) {
  const tx = {
    id, groupId, type: meta.type, date: meta.date, category: r.category, amount: r.amount,
    note: meta.note, paymentMethod: meta.paymentMethod, staffId: meta.staffId,
    storeId: meta.storeId || "",
  };
  if (meta.type === "income" && meta.customerId) tx.customerId = meta.customerId;
  // 用了優惠券的那一項：amount 是折後金額（業績照折後算），另外記下原價與折抵
  if (meta.type === "income" && r.couponId) {
    tx.couponId = r.couponId;
    if (r.couponGrantId) tx.couponGrantId = r.couponGrantId;
    tx.discount = Number(r.discount) || 0;
    tx.originalAmount = Number(r.originalAmount) || 0;
  }
  if (meta.type === "income" && r.category === "產品銷售" && !r.legacy) {
    tx.materialId = r.materialId || "";
    tx.qty = r.materialId ? (parseFloat(r.qty) || 0) : 0;
  }
  return tx;
}

/** 從舊交易換成新交易時，各物料庫存要變動多少：舊的加回、新的扣掉 */
function stockDelta(oldTxs, newTxs) {
  const d = {};
  oldTxs.forEach((t) => {
    if (t.materialId && Number(t.qty) > 0) d[t.materialId] = (d[t.materialId] || 0) + Number(t.qty);
  });
  newTxs.forEach((t) => {
    if (t.materialId && Number(t.qty) > 0) d[t.materialId] = (d[t.materialId] || 0) - Number(t.qty);
  });
  return d;
}

function StatCard({ label, value, tone, icon }) {
  const toneColor = tone === "income" ? SAGE : tone === "expense" ? WINE : INK;
  return (
    <div style={{
      background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10,
      padding: "16px 18px", display: "flex", flexDirection: "column", gap: 6, minWidth: 0,
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, color: MUTED, fontSize: 13, fontFamily: "'IBM Plex Sans', sans-serif" }}>
        {icon}
        <span>{label}</span>
      </div>
      <div style={{
        fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 22,
        color: toneColor, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums",
      }}>{value}</div>
    </div>
  );
}

function ConfirmDelete({ onConfirm }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  if (armed) {
    return (
      <button onClick={() => { setArmed(false); onConfirm(); }} className="ledger-btn ledger-btn-danger" style={{ fontSize: 12 }}>
        確定刪除？
      </button>
    );
  }
  return (
    <button onClick={() => setArmed(true)} className="ledger-icon-btn" aria-label="刪除" title="刪除">
      <Trash2 size={15} />
    </button>
  );
}

/**
 * 分類按鈕：點一下＝加入／取消；有多個價格時長按約半秒，下方跳出價格選單，
 * 手指不放滑到想要的價格再放開就選好（電腦用滑鼠按住拖曳也可以）。
 */
const LONG_PRESS_MS = 450;
function CategoryChip({ label, on, tiers, currentChipId, onTap, onPick }) {
  const [open, setOpen] = useState(false);
  const [hl, setHl] = useState(-1);
  const [alignRight, setAlignRight] = useState(false);
  const timer = useRef(null);
  const longed = useRef(false);
  const openRef = useRef(false);
  const popRef = useRef(null);
  const btnRef = useRef(null);
  const canLong = !!(tiers && tiers.length > 1);

  // 選單打開時，手指滑動不能讓頁面捲動（否則瀏覽器會把這次按壓取消掉）
  useEffect(() => {
    const el = btnRef.current;
    if (!el) return undefined;
    const block = (e) => { if (openRef.current) e.preventDefault(); };
    el.addEventListener("touchmove", block, { passive: false });
    return () => el.removeEventListener("touchmove", block);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  function close() { openRef.current = false; setOpen(false); setHl(-1); }

  function down(e) {
    longed.current = false;
    if (!canLong) return;
    const target = e.currentTarget;
    const pid = e.pointerId;
    timer.current = setTimeout(() => {
      longed.current = true;
      openRef.current = true;
      try { target.setPointerCapture(pid); } catch (err) { /* 舊瀏覽器沒有也沒關係 */ }
      const r = target.getBoundingClientRect();
      setAlignRight(r.left > window.innerWidth / 2);
      const i = tiers.findIndex((t) => t.id === currentChipId);
      setHl(i >= 0 ? i : 0);
      setOpen(true);
      try { if (navigator.vibrate) navigator.vibrate(15); } catch (err) { /* 不支援震動 */ }
    }, LONG_PRESS_MS);
  }
  function move(e) {
    if (!openRef.current || !popRef.current) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const opt = el && el.closest ? el.closest("[data-tier]") : null;
    setHl(opt && popRef.current.contains(opt) ? Number(opt.dataset.tier) : -1);
  }
  function up() {
    clearTimeout(timer.current);
    if (openRef.current) {
      if (hl >= 0) onPick(tiers[hl]);
      close();
    }
  }
  function cancel() { clearTimeout(timer.current); if (openRef.current) close(); }
  function click() {
    if (longed.current) { longed.current = false; return; }   // 剛長按完，不要再算一次點擊
    onTap();
  }

  return (
    <span style={{ position: "relative", display: "inline-block" }}>
      <button ref={btnRef} type="button"
        className={"pricechip catchip" + (on ? " pricechip-on" : "")}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel}
        onContextMenu={(e) => { if (canLong) e.preventDefault(); }}
        onClick={click}>
        {on ? "✓ " : ""}{label}
        {canLong && <span style={{ display: "block", fontSize: 11, fontWeight: 400, color: MUTED, marginTop: 2 }}>長按選</span>}
      </button>
      {open && (
        <div ref={popRef} className="tier-pop" style={alignRight ? { right: 0 } : { left: 0 }}>
          {tiers.map((t, i) => (
            <div key={t.id} data-tier={i} className={"tier-opt" + (i === hl ? " tier-opt-on" : "")}>
              <span>{t.label}</span>
              <span>{fmtMoney(t.price)}{t.from ? " 起" : ""}</span>
            </div>
          ))}
        </div>
      )}
    </span>
  );
}

function CategoryLineEditor({ rows, categories, type, materials, priceChips, plan, planOwner, onChange }) {
  function updateRow(id, patch) {
    onChange(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }

  /** 點分類：沒選過就加一項、已選過就移除（可複選） */
  function toggleCategory(category) {
    if (rows.some((r) => r.category === category)) {
      onChange(rows.filter((r) => r.category !== category));
    } else {
      onChange([...rows, defaultRowFor(category, type === "income" ? priceChips : null, type === "income" ? plan : null)]);
    }
  }

  /** 點價格選項 */
  function pickChip(row, chip) {
    const addons = (priceChips[row.category] || {}).addons || [];
    const extra = (row.addonIds || []).reduce((t, aid) => {
      const a = addons.find((x) => x.id === aid);
      return t + (a ? a.price : 0);
    }, 0);
    updateRow(row.id, { chipId: chip.id, amount: String(chip.price + extra) });
  }

  /** 點加價項目（在現有金額上加減，不影響已選的價格分級） */
  function toggleAddon(row, addon) {
    const on = (row.addonIds || []).includes(addon.id);
    const nextIds = on
      ? row.addonIds.filter((x) => x !== addon.id)
      : [...(row.addonIds || []), addon.id];
    const cur = parseFloat(row.amount) || 0;
    updateRow(row.id, {
      addonIds: nextIds,
      amount: String(Math.max(0, cur + (on ? -addon.price : addon.price))),
    });
  }
  /** 長按選了某個價格：還沒選這個分類就用這個價格加入；已選過就換成這個價格 */
  function pickFromPress(category, chip) {
    const row = rows.find((r) => r.category === category);
    if (row) { pickChip(row, chip); return; }
    const base = defaultRowFor(category, priceChips, plan);
    onChange([...rows, { ...base, chipId: chip.id, amount: String(chip.price), addonIds: [] }]);
  }
  const activeCats = new Set(rows.map((r) => r.category));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* 分類：可複選，點一下加入 / 再點移除；有多個價格的可長按滑選 */}
      <div style={{ display: "flex", gap: 11, flexWrap: "wrap" }}>
        {categories.map((c) => {
          const entry = type === "income" ? (priceChips || {})[c] : null;
          const row = rows.find((r) => r.category === c);
          return (
            <CategoryChip key={c} label={c} on={activeCats.has(c)}
              tiers={entry ? entry.chips : null} currentChipId={row ? row.chipId : ""}
              onTap={() => toggleCategory(c)} onPick={(chip) => pickFromPress(c, chip)} />
          );
        })}
      </div>

      {rows.length === 0 && (
        <div style={{ fontSize: 12, color: MUTED }}>點上面的分類開始，可以選多個，金額會自動加總。</div>
      )}

      {/* 每個選起來的分類一個明細區塊 */}
      {rows.map((r) => {
        const entry = (priceChips || {})[r.category];
        const tiers = entry && entry.chips.length > 1 ? entry.chips : null;
        const addons = type === "income" && entry ? (entry.addons || []) : [];
        return (
          <div key={r.id} style={{ display: "flex", flexDirection: "column", gap: 6, padding: 8, background: PAPER, borderRadius: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: INK }}>
                {r.category}
                {type === "income" && plan && plan[r.category] && r.chipId === plan[r.category].chipId && (
                  <span style={{ fontSize: 11, fontWeight: 400, color: BRASS, marginLeft: 6 }}>{planOwner} 的固定方案</span>
                )}
              </span>
              <span style={{ fontSize: 13, fontFamily: "'IBM Plex Mono', monospace", color: MUTED }}>{fmtMoney(parseFloat(r.amount) || 0)}</span>
              <button type="button" className="ledger-icon-btn" onClick={() => toggleCategory(r.category)} aria-label="移除這個分類"><X size={14} /></button>
            </div>

            {tiers && (
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                {tiers.map((c) => (
                  <button key={c.id} type="button"
                    className={"pricechip" + (r.chipId === c.id ? " pricechip-on" : "")}
                    onClick={() => pickChip(r, c)}>
                    {c.label}　{fmtMoney(c.price)}{c.from ? " 起" : ""}
                  </button>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span style={{ fontSize: 11, color: MUTED }}>金額</span>
              <input className="ledger-input" style={{ flex: "0 0 110px" }} type="number" min="0" placeholder="金額"
                value={r.amount} onChange={(e) => updateRow(r.id, { amount: e.target.value, chipId: "" })} />
            </div>

            {addons.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {addons.map((a) => {
                  const on = (r.addonIds || []).includes(a.id);
                  return (
                    <button key={a.id} type="button"
                      className={"pricechip pricechip-add" + (on ? " pricechip-on" : "")}
                      onClick={() => toggleAddon(r, a)}>
                      {on ? "✓ " : "+ "}{a.label} {fmtMoney(a.price)}
                    </button>
                  );
                })}
              </div>
            )}

            {type === "income" && r.category === "產品銷售" && materials.length > 0 && (() => {
              const selectedMaterial = r.materialId ? materials.find((m) => m.id === r.materialId) : null;
              const qtyNum = parseFloat(r.qty) || 0;
              const unitPrice = selectedMaterial && selectedMaterial.price ? Number(selectedMaterial.price) : 0;
              const originalTotal = unitPrice * qtyNum;
              const discountedTotal = Math.round(originalTotal * DEFAULT_SALE_DISCOUNT);
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <select className="ledger-input" style={{ flex: 1 }} value={r.materialId} onChange={(e) => updateRow(r.id, { materialId: e.target.value })}>
                      <option value="">— 不扣庫存 —</option>
                      {materials.map((m) => <option key={m.id} value={m.id}>{m.name}（庫存 {m.stock}{m.unit}）</option>)}
                    </select>
                    {r.materialId && (
                      <input className="ledger-input" style={{ width: 70 }} type="number" min="0" step="1" value={r.qty} onChange={(e) => updateRow(r.id, { qty: e.target.value })} placeholder="數量" />
                    )}
                  </div>
                  {r.materialId && unitPrice > 0 && (
                    <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                      <span style={{ fontSize: 11, color: MUTED }}>原價 {fmtMoney(originalTotal)}</span>
                      <button type="button" className="pricechip" onClick={() => updateRow(r.id, { amount: String(discountedTotal) })}>
                        打{DEFAULT_SALE_DISCOUNT * 10}折 → {fmtMoney(discountedTotal)}
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        );
      })}
    </div>
  );
}

function digitsOf(s) {
  return String(s || "").replace(/\D/g, "");
}
function minToTime(m) {
  const v = Number(m) || 0;
  return String(Math.floor(v / 60)).padStart(2, "0") + ":" + String(v % 60).padStart(2, "0");
}

/** 某天班表上有綁顧客的預約（取消、沒來的不算），依時間排序 */
function apptsOn(appointments, date) {
  return (appointments || [])
    .filter((a) => a.date === date && a.customerId && LIVE_APPT_STATUSES.includes(a.status))
    .sort((a, b) => (Number(a.startMin) || 0) - (Number(b.startMin) || 0));
}

/**
 * 記帳時選客人：輸入姓名、暱稱或電話（末幾碼也可以）就能找到；
 * 當天班表上有預約的客人直接列出來點；找不到可以當場新增。
 * 不選也可以照常記帳。
 */
function CustomerPicker({ customers, dayAppts, staff, value, onChange, onPickAppt, onCreate }) {
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [err, setErr] = useState("");

  const byId = useMemo(() => new Map((customers || []).map((c) => [c.id, c])), [customers]);
  const picked = value ? byId.get(value) : null;

  const results = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t) return [];
    const d = digitsOf(t);
    const out = [];
    for (const c of customers || []) {
      const hit = (c.name || "").toLowerCase().includes(t)
        || (c.nickname || "").toLowerCase().includes(t)
        || (d.length >= 3 && digitsOf(c.phone).includes(d));
      if (hit) {
        out.push(c);
        if (out.length >= 8) break;
      }
    }
    return out;
  }, [q, customers]);

  const apptChips = (dayAppts || []).filter((a) => byId.has(a.customerId));

  function choose(id) {
    onChange(id);
    setQ("");
    setCreating(false);
    setErr("");
  }

  function create() {
    const name = newName.trim();
    const phone = newPhone.trim();
    if (!name) { setErr("請填客人姓名"); return; }
    // 電話已經有人用了就直接選那位，避免同一個人建兩筆
    const pd = digitsOf(phone);
    const same = pd.length >= 8 ? (customers || []).find((c) => digitsOf(c.phone) === pd) : null;
    choose(same ? same.id : onCreate({ name, phone }));
    setNewName("");
    setNewPhone("");
  }

  if (value) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8, background: SAGE_LIGHT, borderRadius: 8, padding: "8px 10px" }}>
        <User size={15} color={SAGE} />
        <div style={{ flex: 1, minWidth: 0, fontSize: 13, color: INK }}>
          {picked ? (
            <>
              <span style={{ fontWeight: 600 }}>{picked.name || "未命名"}</span>
              {picked.nickname && <span style={{ color: MUTED }}>（{picked.nickname}）</span>}
              {picked.phone && <span style={{ color: MUTED, marginLeft: 6, fontFamily: "'IBM Plex Mono', monospace", fontSize: 12 }}>{picked.phone}</span>}
            </>
          ) : (
            <span style={{ color: MUTED }}>（這位顧客的資料已被刪除）</span>
          )}
        </div>
        <button type="button" className="chip" onClick={() => onChange("")}>換人</button>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {apptChips.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          <span style={{ fontSize: 11.5, color: MUTED }}>這天有預約：</span>
          {apptChips.map((a) => {
            const c = byId.get(a.customerId);
            const s = (staff || []).find((x) => x.id === a.staffId);
            return (
              <button key={a.id} type="button" className="chip" onClick={() => { onPickAppt(a); setQ(""); setCreating(false); }}>
                {c.name || "未命名"} {minToTime(a.startMin)}{s ? " · " + s.name : ""}
              </button>
            );
          })}
        </div>
      )}
      <div style={{ position: "relative" }}>
        <Search size={14} style={{ position: "absolute", left: 10, top: 11, color: MUTED }} />
        <input className="ledger-input" style={{ paddingLeft: 30 }} value={q}
          onChange={(e) => setQ(e.target.value)} placeholder="輸入姓名、暱稱或電話（末 3 碼以上）" />
      </div>
      {q.trim() && (
        <div style={{ border: "1px solid " + PAPER_LINE, borderRadius: 6, background: "#FFFDF8", overflow: "hidden" }}>
          {results.length === 0 ? (
            <div style={{ padding: "8px 10px", fontSize: 12.5, color: MUTED }}>找不到符合的客人</div>
          ) : results.map((c) => (
            <button key={c.id} type="button" onClick={() => choose(c.id)} style={{
              display: "flex", width: "100%", gap: 8, alignItems: "baseline", textAlign: "left", padding: "7px 10px",
              border: "none", borderBottom: "1px solid " + PAPER_LINE, background: "transparent", cursor: "pointer",
              fontFamily: "'IBM Plex Sans', sans-serif", fontSize: 13, color: INK,
            }}>
              <span style={{ fontWeight: 500 }}>{c.name || "未命名"}</span>
              {c.nickname && <span style={{ color: MUTED, fontSize: 12 }}>（{c.nickname}）</span>}
              <span style={{ marginLeft: "auto", color: MUTED, fontSize: 12, fontFamily: "'IBM Plex Mono', monospace" }}>{c.phone}</span>
            </button>
          ))}
        </div>
      )}
      {creating ? (
        <div style={{ background: PAPER, borderRadius: 8, padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", gap: 6 }}>
            <input className="ledger-input" style={{ flex: 1, minWidth: 0 }} placeholder="姓名" value={newName} onChange={(e) => { setNewName(e.target.value); setErr(""); }} />
            <input className="ledger-input" style={{ flex: 1, minWidth: 0 }} placeholder="手機（選填）" value={newPhone} onChange={(e) => setNewPhone(e.target.value)} />
          </div>
          {err && <div style={{ color: WINE, fontSize: 12 }}>{err}</div>}
          <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
            <button type="button" className="ledger-btn" onClick={() => { setCreating(false); setErr(""); }}>取消</button>
            <button type="button" className="ledger-btn ledger-btn-primary" onClick={create}><Check size={14} /> 建立並選取</button>
          </div>
        </div>
      ) : onCreate && (
        <button type="button" className="ledger-btn" style={{ fontSize: 12, alignSelf: "flex-start" }}
          onClick={() => { setCreating(true); setNewName(digitsOf(q) ? "" : q.trim()); setNewPhone(digitsOf(q).length >= 8 ? q.trim() : ""); }}>
          <UserPlus size={13} /> 找不到？新增客人
        </button>
      )}
    </div>
  );
}

/** 單選的點選按鈕（分店、服務員工、付款方式），樣式跟分類按鈕一樣 */
function ChoiceChips({ options, value, onChange }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      {options.map((o) => (
        <button key={o.value || "__none__"} type="button" aria-pressed={value === o.value}
          className={"pricechip catchip" + (value === o.value ? " pricechip-on" : "")}
          onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function TxForm({ onAdd, staff, materials, defaultStoreId, incomeCats, priceChips, staffPlans, coupons, allTx, customers, appointments, onCreateCustomer }) {
  const [type, setType] = useState("income");
  const [date, setDate] = useState(todayStr());
  const [storeId, setStoreId] = useState(defaultStoreId || STORES[0].id);
  const [rows, setRows] = useState([]);
  const [note, setNote] = useState("");
  const [payment, setPayment] = useState("現金");
  const [staffId, setStaffId] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [error, setError] = useState("");

  const categories = type === "income" ? (incomeCats && incomeCats.length ? incomeCats : FALLBACK_INCOME) : EXPENSE_CATEGORIES;
  const dayAppts = useMemo(() => apptsOn(appointments, date), [appointments, date]);

  useEffect(() => {
    setRows([]);
    setCustomerId("");
  }, [type]);

  // 選了設計師：他有固定方案的分類，金額自動換成他的價格（自己手打的金額不動）
  const plan = (staffPlans || {})[staffId] || null;
  useEffect(() => {
    if (type !== "income") return;
    setRows((prev) => prev.map((r) => applyPlan(r, plan, priceChips)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staffId, staffPlans]);

  // 點了班表上的預約：帶入客人，順便帶入設計師與分店（設計師已經選了就不覆蓋）
  function pickAppt(a) {
    setCustomerId(a.customerId);
    if (!staffId && a.staffId && staff.some((s) => s.id === a.staffId)) setStaffId(a.staffId);
    if (a.storeId && STORES.some((st) => st.id === a.storeId)) setStoreId(a.storeId);
  }

  // ---- 優惠券：選了客人就列出他能用的券；一筆帳最多一張 ----
  const [grants, setGrants] = useState([]);
  const [couponPick, setCouponPick] = useState(null);   // { coupon, grant }
  const [couponMsg, setCouponMsg] = useState("");
  useEffect(() => {
    setCouponPick(null); setGrants([]);
    if (!customerId || type !== "income") return;
    let alive = true;
    loadGrants(customerId).then((g) => { if (alive) setGrants(g); })
      .catch((e) => { if (alive) setCouponMsg("券的紀錄讀取失敗：" + e.message); });
    return () => { alive = false; };
  }, [customerId, type]);
  const customerObj = customerId ? (customers || []).find((c) => c.id === customerId) : null;
  const usable = type === "income" && customerObj
    ? availableCoupons({ coupons, grants, customer: customerObj, transactions: allTx, date })
    : [];
  const keyedRows = rows.map((r) => ({ ...r, key: r.id }));
  const couponPlan = couponPick ? planDiscount(couponPick.coupon, keyedRows) : null;
  const discountNow = couponPlan && couponPlan.ok ? couponPlan.discount : 0;

  const total = rows.reduce((s, r) => s + (parseFloat(r.amount) || 0), 0) - discountNow;

  useEffect(() => {
    if (defaultStoreId) setStoreId(defaultStoreId);
  }, [defaultStoreId]);

  function submit(e) {
    e.preventDefault();
    if (couponPick && !(couponPlan && couponPlan.ok)) {
      setError("優惠券「" + couponPick.coupon.name + "」不能用在這筆：" + (couponPlan ? couponPlan.reason : "") + "。請取消用券或調整品項。");
      return;
    }
    const finalRows = couponPick ? applyCoupon(keyedRows, couponPick.coupon, couponPick.grant && couponPick.grant.id).rows : rows;
    const validRows = finalRows
      .map((r) => ({ ...r, amount: parseFloat(r.amount) || 0, qty: parseFloat(r.qty) || 0 }))
      .filter((r) => r.amount > 0);
    if (validRows.length === 0) {
      setError("至少要選一個分類、填金額");
      return;
    }
    const groupId = onAdd(validRows, {
      type, date, note: note.trim(), paymentMethod: payment, storeId,
      staffId: type === "income" ? (staffId || null) : null,
      customerId: type === "income" ? customerId : "",
    });
    if (couponPick && groupId) {
      const name = couponPick.coupon.name;
      markUsed({ couponId: couponPick.coupon.id, grantId: couponPick.grant && couponPick.grant.id, customerId, txGroupId: groupId })
        .then(() => setCouponMsg("已用掉「" + name + "」"))
        .catch((err) => setCouponMsg("帳已記好，但「" + name + "」的使用紀錄沒寫進去：" + err.message + "。請截圖給管理者。"));
    }
    setCouponPick(null);
    setRows([]);
    setNote("");
    setCustomerId("");
    setError("");
  }

  return (
    <form onSubmit={submit} style={{
      background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10,
      padding: 18, display: "flex", flexDirection: "column", gap: 12,
    }}>
      <label className="field-label">
        日期
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="ledger-input" required />
      </label>

      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" onClick={() => setType("income")} className={"toggle-pill" + (type === "income" ? " toggle-pill-on-income" : "")}>
          <TrendingUp size={14} /> 收入
        </button>
        <button type="button" onClick={() => setType("expense")} className={"toggle-pill" + (type === "expense" ? " toggle-pill-on-expense" : "")}>
          <TrendingDown size={14} /> 支出
        </button>
      </div>

      {type === "income" && (
        <div className="field-label">
          客人（選填，選了之後顧客資料看得到這筆消費）
          <CustomerPicker customers={customers} dayAppts={dayAppts} staff={staff} value={customerId}
            onChange={setCustomerId} onPickAppt={pickAppt} onCreate={onCreateCustomer} />
        </div>
      )}

      <div className="field-label">
        分店
        <ChoiceChips value={storeId} onChange={setStoreId}
          options={STORES.map((st) => ({ value: st.id, label: st.name }))} />
      </div>

      {type === "income" && staff.length > 0 && (
        <div className="field-label">
          服務員工（選填，用於計算抽成）
          <ChoiceChips value={staffId} onChange={setStaffId}
            options={[{ value: "", label: "不指定" }, ...staff.map((s) => ({ value: s.id, label: s.name }))]} />
        </div>
      )}

      <div className="field-label">
        付款方式
        <ChoiceChips value={payment} onChange={setPayment}
          options={PAYMENT_METHODS.map((p) => ({ value: p, label: p }))} />
      </div>

      <div className="field-label">
        分類與金額（可複選，例如剪髮＋染髮＋買產品，金額自動加總）
        <CategoryLineEditor rows={rows} categories={categories} type={type} materials={materials} priceChips={priceChips}
          plan={plan} planOwner={(staff.find((s) => s.id === staffId) || {}).name || ""} onChange={setRows} />
      </div>

      {type === "income" && customerObj && (usable.length > 0 || couponPick || couponMsg) && (
        <div className="field-label">
          可以用的優惠券（一筆最多一張，只折一項服務，產品不能用）
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {usable.map(({ coupon, grant }) => {
              const on = couponPick && couponPick.coupon.id === coupon.id;
              const p = planDiscount(coupon, keyedRows);
              return (
                <button key={coupon.id} type="button"
                  className={"pricechip catchip" + (on ? " pricechip-on" : "")}
                  style={{ fontSize: 15, padding: "10px 14px", textAlign: "left" }}
                  onClick={() => { setCouponPick(on ? null : { coupon, grant }); setError(""); }}>
                  {on ? "✓ " : ""}{coupon.name}
                  <span style={{ display: "block", fontSize: 12, fontWeight: 400, opacity: 0.85 }}>
                    {rewardLabel(coupon)}{p.ok ? "・這筆折 " + fmtMoney(p.discount) : "・" + p.reason}
                  </span>
                </button>
              );
            })}
          </div>
          {couponPick && couponPlan && !couponPlan.ok && <div style={{ color: WINE, fontSize: 13 }}>{couponPlan.reason}</div>}
          {couponMsg && <div style={{ color: BRASS, fontSize: 13 }}>{couponMsg}</div>}
        </div>
      )}

      <label className="field-label">
        備註
        <input type="text" value={note} onChange={(e) => setNote(e.target.value)} className="ledger-input" placeholder="例如：客人姓名、品項細節" />
      </label>

      {error && <div style={{ color: WINE, fontSize: 13 }}>{error}</div>}

      <div style={{
        display: "flex", justifyContent: "space-between", alignItems: "baseline",
        borderTop: "1px solid " + PAPER_LINE, paddingTop: 10,
      }}>
        <span style={{ fontSize: 13, color: MUTED }}>合計</span>
        <span style={{
          fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 22,
          color: type === "income" ? SAGE : WINE, fontVariantNumeric: "tabular-nums",
        }}>{fmtMoney(total)}</span>
      </div>

      <button type="submit" className="ledger-btn ledger-btn-primary" style={{ justifyContent: "center" }}>
        <Plus size={15} /> 新增這筆
      </button>
    </form>
  );
}

/** 記帳列表裡，修改一整筆（共用欄位 + 每個品項） */
function GroupEditForm({ g, staff, materials, incomeCats, allTransactions, customers, appointments, onCreateCustomer, onSave, onCancel }) {
  const isIncome = g.type === "income";
  const baseCats = isIncome ? (incomeCats && incomeCats.length ? incomeCats : FALLBACK_INCOME) : EXPENSE_CATEGORIES;
  const [date, setDate] = useState(g.date);
  const [storeId, setStoreId] = useState(g.storeId || STORES[0].id);
  const [payment, setPayment] = useState(g.paymentMethod || PAYMENT_METHODS[0]);
  const [staffId, setStaffId] = useState(g.staffId || "");
  const [customerId, setCustomerId] = useState(g.customerId || "");
  const dayAppts = useMemo(() => apptsOn(appointments, date), [appointments, date]);
  const [note, setNote] = useState(g.note || "");
  const [rows, setRows] = useState(() => g.items.map((i) => ({
    key: i.id, txId: i.id, category: i.category, amount: String(i.amount),
    materialId: i.materialId || "", qty: String(i.qty || 1),
    legacy: i.category === "產品銷售" && !i.stockTracked,
    couponId: i.couponId || "", couponGrantId: i.couponGrantId || "",
    discount: i.discount, originalAmount: i.originalAmount,
  })));
  const [error, setError] = useState("");

  const catsFor = (cur) => (baseCats.includes(cur) ? baseCats : [...baseCats, cur]);
  function upd(key, patch) { setRows((p) => p.map((r) => (r.key === key ? { ...r, ...patch } : r))); }
  function removeRow(key) { setRows((p) => p.filter((r) => r.key !== key)); }
  function addRow() {
    setRows((p) => [...p, { key: uid(), txId: "", category: baseCats[0], amount: "", materialId: "", qty: "1", legacy: false }]);
  }

  const total = rows.reduce((sum, r) => sum + (parseFloat(r.amount) || 0), 0);

  // 原本或改過後的設計師，那個月已經結算過薪資的話提醒一下
  const settledWarn = (() => {
    if (!isIncome) return "";
    const names = [];
    [[g.staffId, g.date], [staffId, date]].forEach(([sid, d]) => {
      const s = staff.find((x) => x.id === sid);
      if (!s || !d) return;
      const key = "薪資結算：" + s.name + " " + monthKey(d);
      if ((allTransactions || []).some((t) => t.type === "expense" && t.note === key) && !names.includes(s.name)) names.push(s.name);
    });
    return names.length ? names.join("、") + " 這個月的薪資已經結算過，修改後抽成不會自動補發或扣回。" : "";
  })();

  function save() {
    const valid = rows
      .map((r) => ({ ...r, amount: parseFloat(r.amount) || 0, qty: parseFloat(r.qty) || 0 }))
      .filter((r) => r.amount > 0);
    if (valid.length === 0) {
      setError("至少要留一個金額大於 0 的品項；整筆不要了請用垃圾桶刪除。");
      return;
    }
    onSave(valid, {
      date, storeId, paymentMethod: payment,
      staffId: isIncome ? (staffId || null) : null, note: note.trim(),
      customerId: isIncome ? customerId : "",
    });
  }

  return (
    <div className="ledger-row" style={{ display: "block", background: "#FFFDF8", borderLeft: "3px solid " + BRASS, borderRadius: 0 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "0 10px" }}>
        <label className="field-label">日期
          <input type="date" className="ledger-input" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="field-label">分店
          <select className="ledger-input" value={storeId} onChange={(e) => setStoreId(e.target.value)}>
            {STORES.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
          </select>
        </label>
        <label className="field-label">付款方式
          <select className="ledger-input" value={payment} onChange={(e) => setPayment(e.target.value)}>
            {(PAYMENT_METHODS.includes(payment) ? PAYMENT_METHODS : [...PAYMENT_METHODS, payment]).map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        {isIncome && (
          <label className="field-label">服務員工
            <select className="ledger-input" value={staffId} onChange={(e) => setStaffId(e.target.value)}>
              <option value="">— 不指定 —</option>
              {staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
        )}
      </div>
      {isIncome && (
        <div className="field-label" style={{ marginBottom: 8 }}>客人
          <CustomerPicker customers={customers} dayAppts={dayAppts} staff={staff} value={customerId}
            onChange={setCustomerId} onPickAppt={(a) => setCustomerId(a.customerId)} onCreate={onCreateCustomer} />
        </div>
      )}
      <label className="field-label">備註
        <input className="ledger-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：客人姓名、品項細節" />
      </label>

      <div style={{ fontSize: 12, color: MUTED, margin: "2px 0 6px" }}>品項（每一項都可以單獨改）</div>
      {rows.map((r) => (
        <div key={r.key} style={{ background: PAPER, borderRadius: 8, padding: 8, marginBottom: 6, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <select className="ledger-input" style={{ flex: 1, minWidth: 0 }} value={r.category}
              onChange={(e) => upd(r.key, { category: e.target.value, legacy: false, materialId: "" })}>
              {catsFor(r.category).map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <input className="ledger-input" style={{ width: 110 }} type="number" min="0" placeholder="金額"
              value={r.amount} onChange={(e) => upd(r.key, { amount: e.target.value })} />
            <button type="button" className="ledger-icon-btn" onClick={() => removeRow(r.key)} aria-label="刪除這個品項" title="刪除這個品項">
              <X size={14} />
            </button>
          </div>
          {isIncome && r.category === "產品銷售" && (r.legacy ? (
            <div style={{ fontSize: 11.5, color: MUTED, lineHeight: 1.6 }}>
              這是舊紀錄，當初沒記下賣了哪個商品，刪除或修改這一項不會自動調整庫存。
            </div>
          ) : materials.length > 0 && (
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <select className="ledger-input" style={{ flex: 1, minWidth: 0 }} value={r.materialId}
                onChange={(e) => upd(r.key, { materialId: e.target.value })}>
                <option value="">— 不扣庫存 —</option>
                {materials.map((m) => <option key={m.id} value={m.id}>{m.name}（庫存 {m.stock}{m.unit}）</option>)}
              </select>
              {r.materialId && (
                <input className="ledger-input" style={{ width: 70 }} type="number" min="0" step="1" placeholder="數量"
                  value={r.qty} onChange={(e) => upd(r.key, { qty: e.target.value })} />
              )}
            </div>
          ))}
        </div>
      ))}
      <button type="button" className="ledger-btn" style={{ fontSize: 12 }} onClick={addRow}>
        <Plus size={13} /> 加一個品項
      </button>

      {settledWarn && (
        <div style={{ fontSize: 12.5, background: BRASS_LIGHT, color: BRASS, padding: "7px 10px", borderRadius: 7, marginTop: 10, lineHeight: 1.6 }}>
          {settledWarn}
        </div>
      )}
      {error && <div style={{ color: WINE, fontSize: 13, marginTop: 8 }}>{error}</div>}

      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, paddingTop: 10, borderTop: "1px solid " + PAPER_LINE, flexWrap: "wrap" }}>
        <span style={{ fontSize: 13, color: MUTED }}>合計</span>
        <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 17, color: isIncome ? SAGE : WINE }}>{fmtMoney(total)}</span>
        <div style={{ flex: 1 }} />
        <button type="button" className="ledger-btn" onClick={onCancel}>取消</button>
        <button type="button" className="ledger-btn ledger-btn-primary" onClick={save}><Check size={14} /> 儲存修改</button>
      </div>
    </div>
  );
}

function GroupRow({ g, staff, customerMap, onDelete, onEdit, editCtx }) {
  const [editing, setEditing] = useState(false);
  if (editing && onEdit) {
    return (
      <GroupEditForm g={g} staff={staff} {...editCtx}
        onCancel={() => setEditing(false)}
        onSave={(rows, meta) => { onEdit(g.groupId, rows, meta); setEditing(false); }} />
    );
  }
  const s = staff.find((x) => x.id === g.staffId);
  const cust = g.customerId && customerMap ? customerMap.get(g.customerId) : null;
  const isIncome = g.type === "income";
  const label = g.items.map((i) => i.category).join("、");
  return (
    <div className="ledger-row">
      <div style={{ width: 78, color: MUTED, fontFamily: "'IBM Plex Mono', monospace", fontSize: 12 }}>{g.date.slice(5)}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 500, color: INK, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span>{label}{s ? " · " + s.name : ""}</span>
          {g.storeId ? (
            <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 999, background: BRASS_LIGHT, color: BRASS, fontWeight: 600 }}>
              {storeName(g.storeId)}
            </span>
          ) : (
            <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 999, background: "#EFEDE7", color: MUTED }}>
              未指定分店
            </span>
          )}
          {cust && (
            <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 999, background: SAGE_LIGHT, color: SAGE, fontWeight: 600 }}>
              {cust.name || "未命名"}
            </span>
          )}
        </div>
        {g.items.length > 1 && (
          <div style={{ fontSize: 11, color: MUTED, marginTop: 2 }}>
            {g.items.map((i) => i.category + " " + fmtMoney(i.amount)).join("　")}
          </div>
        )}
        {g.items.some((i) => i.discount > 0) && (
          <div style={{ fontSize: 11, color: BRASS, marginTop: 2 }}>
            {g.items.filter((i) => i.discount > 0).map((i) => "用券：" + i.category + " 原價 " + fmtMoney(i.originalAmount) + "，折 " + fmtMoney(i.discount)).join("　")}
          </div>
        )}
        {g.note && <div style={{ fontSize: 12, color: MUTED, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.note}</div>}
      </div>
      <div style={{ width: 62, fontSize: 11, color: MUTED, textAlign: "center" }}>{g.paymentMethod}</div>
      <div style={{
        width: 100, textAlign: "right", fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600,
        fontSize: 14, color: isIncome ? SAGE : WINE, fontVariantNumeric: "tabular-nums",
      }}>
        {isIncome ? "+" : "-"}{fmtMoney(g.amount).replace("NT$", "")}
      </div>
      {onEdit && (
        <button className="ledger-icon-btn" onClick={() => setEditing(true)} aria-label="編輯" title="編輯這筆">
          <Pencil size={15} />
        </button>
      )}
      <ConfirmDelete onConfirm={() => onDelete(g.groupId)} />
    </div>
  );
}

/** 記帳頁上方：每位設計師某一天的業績、本月累計與預估抽成 */
function DailyPerformance({ transactions, staff, materials, day, onDay: setDay, focusStaffId, onFocusStaff }) {
  const designers = staff.filter((s) => staffCategory(s) === "designer");
  const mk = monthKey(day);

  function shiftDay(n) {
    const d = new Date(day + "T00:00:00");
    d.setDate(d.getDate() + n);
    setDay(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"));
  }

  const rows = designers.map((s) => {
    const mine = transactions.filter((t) => t.type === "income" && t.staffId === s.id);
    const dayTx = mine.filter((t) => t.date === day);
    const monthTx = mine.filter((t) => monthKey(t.date) === mk && t.date <= day);
    return {
      s,
      count: new Set(dayTx.map((t) => t.groupId || t.id)).size,
      today: designerPerformance(dayTx, s, materials),
      month: designerPerformance(monthTx, s, materials),
    };
  });
  const sum = (key, part) => rows.reduce((t, r) => t + r[part][key], 0);
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][new Date(day + "T00:00:00").getDay()];
  const cell = { fontFamily: "'IBM Plex Mono', monospace", textAlign: "right", fontVariantNumeric: "tabular-nums" };

  return (
    <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <div style={{ fontFamily: "'Fraunces', serif", fontSize: 15, fontWeight: 600, color: INK }}>每日業績</div>
        <div style={{ flex: 1 }} />
        <button className="ledger-icon-btn" onClick={() => shiftDay(-1)} aria-label="前一天"><ChevronLeft size={15} /></button>
        <input type="date" className="ledger-input" style={{ width: 150 }} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
        <span style={{ fontSize: 12, color: MUTED }}>（{weekday}）</span>
        <button className="ledger-icon-btn" onClick={() => shiftDay(1)} aria-label="後一天"><ChevronRight size={15} /></button>
        <button className={"chip" + (day === todayStr() ? " chip-on" : "")} onClick={() => setDay(todayStr())}>今天</button>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, color: INK, minWidth: 460 }}>
          <thead>
            <tr style={{ color: MUTED, fontSize: 11.5 }}>
              <th style={{ textAlign: "left", fontWeight: 500, padding: "4px 0" }}>設計師</th>
              <th style={{ ...cell, fontWeight: 500 }}>筆數</th>
              <th style={{ ...cell, fontWeight: 500 }}>當日業績</th>
              <th style={{ ...cell, fontWeight: 500 }}>當日預估抽成</th>
              <th style={{ ...cell, fontWeight: 500 }}>本月累計業績</th>
              <th style={{ ...cell, fontWeight: 500 }}>本月預估抽成</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const on = focusStaffId === r.s.id;
              return (
                <tr key={r.s.id} style={{ borderTop: "1px solid " + PAPER_LINE, background: on ? BRASS_LIGHT : "transparent" }}>
                  <td style={{ padding: "6px 0" }}>
                    <button className="chip" style={on ? { background: INK, color: PAPER_RAISED, borderColor: INK } : undefined}
                      title="只看他這天的記帳" onClick={() => onFocusStaff(on ? "" : r.s.id)}>
                      {r.s.name}
                    </button>
                  </td>
                  <td style={cell}>{r.count}</td>
                  <td style={{ ...cell, color: r.today.revenue ? INK : MUTED }}>{fmtMoney(r.today.revenue)}</td>
                  <td style={{ ...cell, color: r.today.commission ? SAGE : MUTED }}>{fmtMoney(r.today.commission)}</td>
                  <td style={cell}>{fmtMoney(r.month.revenue)}</td>
                  <td style={{ ...cell, color: SAGE }}>{fmtMoney(r.month.commission)}</td>
                </tr>
              );
            })}
            <tr style={{ borderTop: "1px solid " + INK, fontWeight: 600 }}>
              <td style={{ padding: "6px 0" }}>全部設計師</td>
              <td style={cell}>{rows.reduce((t, r) => t + r.count, 0)}</td>
              <td style={cell}>{fmtMoney(sum("revenue", "today"))}</td>
              <td style={cell}>{fmtMoney(sum("commission", "today"))}</td>
              <td style={cell}>{fmtMoney(sum("revenue", "month"))}</td>
              <td style={cell}>{fmtMoney(sum("commission", "month"))}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div style={{ fontSize: 11.5, color: MUTED, marginTop: 8, lineHeight: 1.6 }}>
        業績＝服務金額＋產品差價（定價一成）。預估抽成算法與薪資頁相同，不含底薪與獎金扣款。只有記帳時選了服務員工的才會算進來。點名字可以只看他這天的記帳。
      </div>
    </div>
  );
}

function LedgerView({ transactions, allTransactions, staff, materials, defaultStoreId, incomeCats, priceChips, staffPlans, coupons, customers, appointments, onCreateCustomer, onAdd, onDelete, onUpdate }) {
  const customerMap = useMemo(() => new Map((customers || []).map((c) => [c.id, c])), [customers]);
  const [filterType, setFilterType] = useState("all");
  // 每日業績的日期與清單的日期連動：day 是兩邊共用的那一天；
  // filterDay = day 表示清單只看那天，"" 表示清單看整個月（filterMonth）
  const [day, setDayRaw] = useState(todayStr());
  const [filterDay, setFilterDay] = useState(todayStr());
  const [filterMonth, setFilterMonth] = useState(monthKey(todayStr()));
  const [filterStaff, setFilterStaff] = useState("");
  const designers = staff.filter((s) => staffCategory(s) === "designer");

  function setDay(d) {
    setDayRaw(d);
    setFilterDay(d);
    setFilterMonth(monthKey(d));
  }
  // 在每日業績點設計師名字＝清單切到他、看這一天
  function focusStaff(id) {
    setFilterStaff(id);
    if (id) { setFilterDay(day); setFilterMonth(monthKey(day)); }
  }

  // 收起右側：記在這台裝置（櫃台那台收起來，下次打開還是收起）
  const [collapsed, setCollapsedRaw] = useState(() => {
    try { return localStorage.getItem("luz:ledgerRightCollapsed") === "1"; } catch (e) { return false; }
  });
  function setCollapsed(v) {
    setCollapsedRaw(v);
    try { localStorage.setItem("luz:ledgerRightCollapsed", v ? "1" : "0"); } catch (e) { /* 無痕模式存不了，不影響使用 */ }
  }

  const filtered = useMemo(() => {
    return transactions
      .filter((t) => (filterType === "all" ? true : t.type === filterType))
      .filter((t) => (filterDay ? t.date === filterDay : monthKey(t.date) === filterMonth))
      .filter((t) => !filterStaff || t.staffId === filterStaff)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  }, [transactions, filterType, filterDay, filterMonth, filterStaff]);

  const grouped = useMemo(() => groupTx(filtered), [filtered]);
  const incomeSum = filtered.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const expenseSum = filtered.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);

  const availableMonths = useMemo(() => {
    const set = new Set(transactions.map((t) => monthKey(t.date)));
    set.add(monthKey(todayStr()));
    return Array.from(set).sort().reverse();
  }, [transactions]);

  // 這個月有記帳的日子（加上正在看的那天），新的在上面
  const dayOptions = useMemo(() => {
    const count = new Map();
    transactions.forEach((t) => {
      if (monthKey(t.date) !== filterMonth) return;
      if (!count.has(t.date)) count.set(t.date, new Set());
      count.get(t.date).add(t.groupId || t.id);
    });
    if (monthKey(day) === filterMonth && !count.has(day)) count.set(day, new Set());
    return Array.from(count.keys()).sort().reverse().map((d) => {
      const wd = ["日", "一", "二", "三", "四", "五", "六"][new Date(d + "T00:00:00").getDay()];
      return { value: d, label: d.slice(5).replace("-", "/") + "（" + wd + "）" + count.get(d).size + " 筆" };
    });
  }, [transactions, filterMonth, day]);

  const emptyMsg = filterStaff ? "這位設計師在這段期間沒有記帳。" : filterDay ? "這天還沒有記帳。" : "這個月還沒有記錄，開始記第一筆吧。";

  return (
    <div style={{ display: "grid", gridTemplateColumns: collapsed ? "minmax(0, 1fr)" : "340px 1fr", gap: 20 }} className="responsive-grid">
      <TxForm onAdd={onAdd} staff={staff} materials={materials} defaultStoreId={defaultStoreId} incomeCats={incomeCats} priceChips={priceChips} staffPlans={staffPlans}
        coupons={coupons} allTx={allTransactions}
        customers={customers} appointments={appointments} onCreateCustomer={onCreateCustomer} />

      {/* 固定在畫面右邊中間的標籤：手機上右側排在表單下面，放這裡才不用滑到底找 */}
      <button type="button" className={"ledger-tab" + (collapsed ? " ledger-tab-big" : "")}
        onClick={() => setCollapsed(!collapsed)}
        aria-label={collapsed ? "展開每日業績與記帳清單" : "收起每日業績與記帳清單"}>
        {collapsed ? "‹ 業績與清單" : "收起 ›"}
      </button>

      {collapsed ? null : (
      <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
        <DailyPerformance transactions={transactions} staff={staff} materials={materials} day={day} onDay={setDay}
          focusStaffId={filterStaff} onFocusStaff={focusStaff} />

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select value={filterMonth} aria-label="月份"
            onChange={(e) => { setFilterMonth(e.target.value); setFilterDay(""); }} className="ledger-input" style={{ width: 130 }}>
            {availableMonths.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
          <select value={filterDay} aria-label="日期"
            onChange={(e) => { if (e.target.value) setDay(e.target.value); else setFilterDay(""); }} className="ledger-input" style={{ width: 150 }}>
            <option value="">整個月</option>
            {dayOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select value={filterStaff} aria-label="設計師"
            onChange={(e) => setFilterStaff(e.target.value)} className="ledger-input" style={{ width: 130 }}>
            <option value="">全部設計師</option>
            {designers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <div style={{ display: "flex", gap: 6 }}>
            {[["all", "全部"], ["income", "收入"], ["expense", "支出"]].map(([v, l]) => (
              <button key={v} onClick={() => setFilterType(v)} className={"chip" + (filterType === v ? " chip-on" : "")}>{l}</button>
            ))}
          </div>
        </div>

        <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 13, color: MUTED, fontFamily: "'IBM Plex Mono', monospace" }}>
          <span>共 {grouped.length} 筆</span>
          {incomeSum > 0 && <span style={{ color: SAGE }}>收入 {fmtMoney(incomeSum)}</span>}
          {expenseSum > 0 && <span style={{ color: WINE }}>支出 {fmtMoney(expenseSum)}</span>}
        </div>

        <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, overflow: "hidden" }}>
          {grouped.length === 0 ? (
            <div style={{ padding: 32, textAlign: "center", color: MUTED, fontSize: 13 }}>{emptyMsg}</div>
          ) : (
            grouped.map((g) => (
              <GroupRow key={g.groupId} g={g} staff={staff} customerMap={customerMap} onDelete={onDelete} onEdit={onUpdate}
                editCtx={{ materials, incomeCats, allTransactions, customers, appointments, onCreateCustomer }} />
            ))
          )}
        </div>
      </div>
      )}
    </div>
  );
}

function Dashboard({ transactions, allTransactions, staff, storeFilter }) {
  const mk = monthKey(todayStr());
  const monthTx = transactions.filter((t) => monthKey(t.date) === mk);
  const income = monthTx.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const expense = monthTx.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);
  const net = income - expense;
  const allTimeNet = transactions.reduce((s, t) => s + (t.type === "income" ? t.amount : -t.amount), 0);

  const trend = useMemo(() => {
    return last6Months(mk).map((m) => {
      const tx = transactions.filter((t) => monthKey(t.date) === m);
      return {
        month: m.slice(5) + "月",
        收入: tx.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0),
        支出: tx.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0),
      };
    });
  }, [transactions, mk]);

  // 選「全部分店」時，把本月各店的數字拆開來看
  const perStore = useMemo(() => {
    if (storeFilter !== ALL_STORES) return null;
    const src = allTransactions || transactions;
    const rows = STORES.map((st) => {
      const tx = src.filter((t) => t.storeId === st.id && monthKey(t.date) === mk);
      const inc = tx.filter((t) => t.type === "income").reduce((s2, t) => s2 + t.amount, 0);
      const exp = tx.filter((t) => t.type === "expense").reduce((s2, t) => s2 + t.amount, 0);
      return { id: st.id, name: st.name, income: inc, expense: exp, net: inc - exp };
    });
    const un = src.filter((t) => !t.storeId && monthKey(t.date) === mk);
    if (un.length > 0) {
      const inc = un.filter((t) => t.type === "income").reduce((s2, t) => s2 + t.amount, 0);
      const exp = un.filter((t) => t.type === "expense").reduce((s2, t) => s2 + t.amount, 0);
      rows.push({ id: NO_STORE, name: "未指定分店", income: inc, expense: exp, net: inc - exp, muted: true });
    }
    return rows;
  }, [allTransactions, transactions, storeFilter, mk]);

  const recent = groupTx([...transactions].sort((a, b) => (a.date < b.date ? 1 : -1))).slice(0, 6);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div style={{
        background: INK, borderRadius: 10, padding: "20px 24px", color: PAPER,
        display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12,
        clipPath: "polygon(0 0, 100% 0, 100% 94%, 98% 100%, 95% 94%, 92% 100%, 89% 94%, 86% 100%, 83% 94%, 80% 100%, 77% 94%, 74% 100%, 71% 94%, 68% 100%, 65% 94%, 62% 100%, 59% 94%, 56% 100%, 53% 94%, 50% 100%, 47% 94%, 44% 100%, 41% 94%, 38% 100%, 35% 94%, 32% 100%, 29% 94%, 26% 100%, 23% 94%, 20% 100%, 17% 94%, 14% 100%, 11% 94%, 8% 100%, 5% 94%, 2% 100%, 0 94%)",
        paddingBottom: 30,
      }}>
        <div>
          <div style={{ fontSize: 12, letterSpacing: "0.08em", color: "#C9BFA6", fontFamily: "'IBM Plex Sans', sans-serif" }}>累積結餘 · TOTAL BALANCE</div>
          <div style={{
            fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 32, letterSpacing: "0.02em",
            color: allTimeNet >= 0 ? "#B9D6B0" : "#E3B3AC", marginTop: 4,
          }}>{fmtMoney(allTimeNet)}</div>
        </div>
        <div style={{ textAlign: "right" }}>
          <div style={{ fontSize: 12, color: "#C9BFA6", fontFamily: "'IBM Plex Sans', sans-serif" }}>{monthLabel(mk)} 淨利</div>
          <div style={{
            fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 22,
            color: net >= 0 ? "#B9D6B0" : "#E3B3AC",
          }}>{fmtSigned(net)}</div>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12 }}>
        <StatCard label={monthLabel(mk) + " 收入"} value={fmtMoney(income)} tone="income" icon={<TrendingUp size={15} />} />
        <StatCard label={monthLabel(mk) + " 支出"} value={fmtMoney(expense)} tone="expense" icon={<TrendingDown size={15} />} />
        <StatCard label="本月交易筆數" value={monthTx.length} icon={<Receipt size={15} />} />
        <StatCard label="在職員工" value={staff.length} icon={<Users size={15} />} />
      </div>

      {perStore && (
        <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 18 }}>
          <div style={{ fontFamily: "'Fraunces', serif", fontSize: 16, fontWeight: 600, marginBottom: 4, color: INK }}>
            {monthLabel(mk)} 各分店
          </div>
          <div style={{ fontSize: 12, color: MUTED, marginBottom: 14 }}>
            上方選單切到單一分店，所有頁面就只會顯示那家店的數字。
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 12 }}>
            {perStore.map((r) => (
              <div key={r.id} style={{
                border: "1px solid " + PAPER_LINE, borderRadius: 9, padding: "13px 15px",
                background: "#FFFDF8", opacity: r.muted ? 0.7 : 1,
              }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: r.muted ? MUTED : INK, marginBottom: 8 }}>{r.name}</div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: MUTED, padding: "2px 0" }}>
                  <span>收入</span>
                  <span style={{ fontFamily: "'IBM Plex Mono', monospace", color: SAGE }}>{fmtMoney(r.income)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: MUTED, padding: "2px 0" }}>
                  <span>支出</span>
                  <span style={{ fontFamily: "'IBM Plex Mono', monospace", color: WINE }}>{fmtMoney(r.expense)}</span>
                </div>
                <div style={{
                  display: "flex", justifyContent: "space-between", fontSize: 13, fontWeight: 600,
                  paddingTop: 7, marginTop: 5, borderTop: "1px dashed " + PAPER_LINE, color: INK,
                }}>
                  <span>淨額</span>
                  <span style={{ fontFamily: "'IBM Plex Mono', monospace", color: r.net >= 0 ? SAGE : WINE }}>
                    {fmtMoney(r.net)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 18 }}>
        <div style={{ fontFamily: "'Fraunces', serif", fontSize: 16, fontWeight: 600, marginBottom: 12, color: INK }}>近六個月收支趨勢</div>
        <div style={{ height: 220 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={trend} barGap={4}>
              <CartesianGrid strokeDasharray="3 3" stroke={PAPER_LINE} vertical={false} />
              <XAxis dataKey="month" tick={{ fontSize: 12, fill: MUTED, fontFamily: "IBM Plex Sans" }} axisLine={{ stroke: PAPER_LINE }} tickLine={false} />
              <YAxis tick={{ fontSize: 11, fill: MUTED, fontFamily: "IBM Plex Mono" }} axisLine={false} tickLine={false} width={50} />
              <Tooltip contentStyle={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 8, fontSize: 12, fontFamily: "IBM Plex Sans" }} formatter={(v) => fmtMoney(v)} />
              <Legend wrapperStyle={{ fontSize: 12, fontFamily: "IBM Plex Sans" }} />
              <Bar dataKey="收入" fill={SAGE} radius={[3, 3, 0, 0]} />
              <Bar dataKey="支出" fill={WINE} radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, overflow: "hidden" }}>
        <div style={{ fontFamily: "'Fraunces', serif", fontSize: 16, fontWeight: 600, padding: "16px 18px 8px", color: INK }}>最近記錄</div>
        {recent.length === 0 ? (
          <div style={{ padding: "8px 18px 24px", color: MUTED, fontSize: 13 }}>還沒有任何記錄。</div>
        ) : recent.map((g) => <GroupRow key={g.groupId} g={g} staff={staff} onDelete={() => {}} />)}
      </div>
    </div>
  );
}

function staffCategory(s) {
  return s.category || (s.commissionRate > 0 ? "designer" : "assistant");
}

function StaffEditForm({ category, editingStaff, onSave, onCancel }) {
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [rate, setRate] = useState("");
  const [base, setBase] = useState("");
  const [materialRate, setMaterialRate] = useState(String(DEFAULT_MATERIAL_RATE));

  useEffect(() => {
    if (editingStaff) {
      setName(editingStaff.name); setRole(editingStaff.role || "");
      setRate(String(editingStaff.commissionRate || "")); setBase(String(editingStaff.baseSalary || ""));
      setMaterialRate(String(editingStaff.defaultMaterialRate ?? DEFAULT_MATERIAL_RATE));
    } else {
      setName(""); setRole(""); setRate(""); setBase(""); setMaterialRate(String(DEFAULT_MATERIAL_RATE));
    }
  }, [editingStaff, category]);

  function submit(e) {
    e.preventDefault();
    if (!name.trim()) return;
    const payload = {
      name: name.trim(), role: role.trim(), category, baseSalary: parseFloat(base) || 0,
      commissionRate: category === "designer" ? (parseFloat(rate) || 0) : 0,
      defaultMaterialRate: category === "designer" ? (parseFloat(materialRate) || 0) : 0,
    };
    onSave(payload);
    if (!editingStaff) { setName(""); setRole(""); setRate(""); setBase(""); setMaterialRate(String(DEFAULT_MATERIAL_RATE)); }
  }

  return (
    <form onSubmit={submit} style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 18, display: "flex", flexDirection: "column", gap: 10, height: "fit-content" }}>
      <div style={{ fontFamily: "'Fraunces', serif", fontSize: 15, fontWeight: 600, color: INK }}>
        {editingStaff ? "編輯" : "新增"}{category === "designer" ? "設計師" : "助理"}
      </div>
      <label className="field-label">姓名<input className="ledger-input" value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label className="field-label">職稱（選填）<input className="ledger-input" value={role} onChange={(e) => setRole(e.target.value)} placeholder={category === "designer" ? "設計師 / 資深設計師" : "助理 / 實習助理"} /></label>
      <label className="field-label">底薪 (NT$)<input className="ledger-input" type="number" min="0" value={base} onChange={(e) => setBase(e.target.value)} placeholder="0" /></label>
      {category === "designer" && (
        <>
          <label className="field-label">抽成比例 (%)<input className="ledger-input" type="number" min="0" max="100" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="0" /></label>
          <label className="field-label">
            基本物料費比例 (%)
            <input className="ledger-input" type="number" min="0" max="100" value={materialRate} onChange={(e) => setMaterialRate(e.target.value)} placeholder="10" />
          </label>
          <div style={{ fontSize: 11, color: MUTED, marginTop: -4 }}>結算時會先從業績扣掉這個比例當作基本物料，剩下的淨業績才乘上抽成比例，例如業績 × (1－{materialRate || 10}%) × 抽成%。之後有代購等其他扣款可以在結算時另外加。</div>
        </>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" className="ledger-btn ledger-btn-primary" style={{ flex: 1, justifyContent: "center" }}>{editingStaff ? "儲存" : "新增"}</button>
        {editingStaff && <button type="button" className="ledger-btn" onClick={onCancel}>取消</button>}
      </div>
    </form>
  );
}

function AssistantItemsEditor({ items, templates, onChange, onAddTemplate, onRemoveTemplate }) {
  const [showTemplates, setShowTemplates] = useState(false);
  const [newTemplate, setNewTemplate] = useState("");

  // 從範本選的項目要加成加項還是扣項
  const [templateKind, setTemplateKind] = useState("add");

  function addItem(name, kind) {
    onChange([...items, { id: uid(), name: name || "", amount: 0, kind: kind || "add" }]);
  }
  function updateItem(id, patch) {
    onChange(items.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }
  function removeItem(id) {
    onChange(items.filter((i) => i.id !== id));
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {items.map((it) => (
        <div key={it.id} style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <button type="button" className={"chip" + (it.kind === "add" ? " chip-on" : "")}
            style={{ flexShrink: 0, minWidth: 60, ...(it.kind === "add" ? {} : { background: WINE_LIGHT, color: WINE, borderColor: WINE }) }}
            title="點一下切換加項／扣款"
            onClick={() => updateItem(it.id, { kind: it.kind === "add" ? "deduct" : "add" })}>
            {it.kind === "add" ? "＋加項" : "－扣款"}
          </button>
          <input className="ledger-input" style={{ flex: 1 }} placeholder={it.kind === "add" ? "加項名稱（例如全勤、獎金）" : "扣款名稱（例如代購、遲到、借支）"} value={it.name} onChange={(e) => updateItem(it.id, { name: e.target.value })} />
          <input className="ledger-input" style={{ width: 90 }} type="number" min="0" value={it.amount} onChange={(e) => updateItem(it.id, { amount: parseFloat(e.target.value) || 0 })} />
          <button type="button" className="ledger-icon-btn" onClick={() => removeItem(it.id)} aria-label="移除"><X size={14} /></button>
        </div>
      ))}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <button type="button" className="ledger-btn" style={{ fontSize: 12 }} onClick={() => addItem("", "add")}><Plus size={13} /> 新增加項</button>
        <button type="button" className="ledger-btn" style={{ fontSize: 12, color: WINE }} onClick={() => addItem("", "deduct")}><Plus size={13} /> 新增扣款項目</button>
        <button type="button" className="chip" onClick={() => setShowTemplates((v) => !v)}>{showTemplates ? "收合範本" : "從範本選"}</button>
      </div>
      {showTemplates && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, background: PAPER, borderRadius: 8, padding: 10, alignItems: "center" }}>
          <span style={{ fontSize: 12, color: MUTED }}>點範本加成：</span>
          <button type="button" className={"chip" + (templateKind === "add" ? " chip-on" : "")} onClick={() => setTemplateKind("add")}>加項</button>
          <button type="button" className="chip" onClick={() => setTemplateKind("deduct")}
            style={templateKind === "deduct" ? { background: WINE_LIGHT, color: WINE, borderColor: WINE } : undefined}>扣款</button>
          <span style={{ flexBasis: "100%", height: 0 }} />
          {templates.map((t) => (
            <span key={t} className="tpl-chip">
              <span onClick={() => addItem(t, templateKind)}>{t}</span>
              <X size={11} style={{ cursor: "pointer" }} onClick={() => onRemoveTemplate(t)} />
            </span>
          ))}
          <input
            className="ledger-input" style={{ width: 120 }} placeholder="新增範本項目"
            value={newTemplate} onChange={(e) => setNewTemplate(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && newTemplate.trim()) { e.preventDefault(); onAddTemplate(newTemplate.trim()); setNewTemplate(""); } }}
          />
        </div>
      )}
    </div>
  );
}

function AssistantCard({ s, mk, items, templates, onChangeItems, onAddTemplate, onRemoveTemplate, onEdit, onDelete, onSettle, alreadySettled }) {
  const addTotal = items.filter((i) => i.kind === "add").reduce((sum, i) => sum + i.amount, 0);
  const deductTotal = items.filter((i) => i.kind === "deduct").reduce((sum, i) => sum + i.amount, 0);
  const payable = s.baseSalary + addTotal - deductTotal;
  return (
    <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <div>
          <div style={{ fontFamily: "'Fraunces', serif", fontWeight: 600, fontSize: 16, color: INK }}>{s.name}</div>
          <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>{s.role || "助理"} · 底薪 {fmtMoney(s.baseSalary)}</div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button className="ledger-icon-btn" onClick={() => onEdit(s)} aria-label="編輯"><Pencil size={14} /></button>
          <ConfirmDelete onConfirm={() => onDelete(s.id)} />
        </div>
      </div>
      <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px dashed " + PAPER_LINE }}>
        <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>{monthLabel(mk)}加項 / 扣款項目</div>
        <AssistantItemsEditor items={items} templates={templates} onChange={onChangeItems} onAddTemplate={onAddTemplate} onRemoveTemplate={onRemoveTemplate} />
      </div>
      <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px dashed " + PAPER_LINE, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <div style={{ fontSize: 13, color: MUTED }}>底薪 {fmtMoney(s.baseSalary)} ＋ 加項 {fmtMoney(addTotal)} － 扣項 {fmtMoney(deductTotal)}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 16, color: INK }}>{Number(mk.slice(5))}月應付 {fmtMoney(payable)}</div>
          <button className="ledger-btn" disabled={alreadySettled || payable <= 0} onClick={() => onSettle(s, payable)} style={{ fontSize: 12, opacity: alreadySettled || payable <= 0 ? 0.5 : 1 }}>
            {alreadySettled ? <><Check size={13} /> 已結算</> : "建立薪資支出"}
          </button>
        </div>
      </div>
    </div>
  );
}

function DesignerDeductionsEditor({ items, onChange }) {
  function addItem(kind) {
    onChange([...items, { id: uid(), name: "", type: "fixed", value: 0, kind }]);
  }
  function updateItem(id, patch) {
    onChange(items.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }
  function removeItem(id) {
    onChange(items.filter((i) => i.id !== id));
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {items.map((it) => {
        const kind = it.kind === "add" ? "add" : "deduct";
        return (
          <div key={it.id} style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <button type="button" className={"chip" + (kind === "add" ? " chip-on" : "")} style={{ flexShrink: 0, minWidth: 60 }} onClick={() => updateItem(it.id, { kind: kind === "add" ? "deduct" : "add" })}>
              {kind === "add" ? "＋獎金" : "－扣款"}
            </button>
            <input className="ledger-input" style={{ flex: 1 }} placeholder={kind === "add" ? "獎金項目名稱" : "扣款項目名稱"} value={it.name} onChange={(e) => updateItem(it.id, { name: e.target.value })} />
            <button type="button" className="chip chip-on" style={{ flexShrink: 0, minWidth: 60 }} onClick={() => updateItem(it.id, { type: it.type === "percent" ? "fixed" : "percent" })}>
              {it.type === "percent" ? "比例%" : "金額$"}
            </button>
            <input className="ledger-input" style={{ width: 90 }} type="number" min="0" value={it.value} onChange={(e) => updateItem(it.id, { value: parseFloat(e.target.value) || 0 })} />
            <button type="button" className="ledger-icon-btn" onClick={() => removeItem(it.id)} aria-label="移除"><X size={14} /></button>
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="ledger-btn" style={{ fontSize: 12, alignSelf: "flex-start" }} onClick={() => addItem("deduct")}><Plus size={13} /> 新增扣款項目</button>
        <button type="button" className="ledger-btn" style={{ fontSize: 12, alignSelf: "flex-start" }} onClick={() => addItem("add")}><Plus size={13} /> 新增獎金項目</button>
      </div>
    </div>
  );
}

function DesignerCard({ s, mk, transactions, materials, deductions, onChangeDeductions, onEdit, onDelete, onSettle, alreadySettled }) {
  const commissionTx = transactions.filter((t) => t.type === "income" && t.staffId === s.id && monthKey(t.date) === mk);
  const perf = designerPerformance(commissionTx, s, materials);
  const revenue = perf.revenue;
  const { materialRate, baseMaterial, commission } = perf;
  const netRevenue = perf.net;

  const itemAmount = (d) => (d.type === "percent" ? revenue * (d.value / 100) : d.value);
  const otherDeductionTotal = deductions.filter((d) => d.kind !== "add").reduce((sum, d) => sum + itemAmount(d), 0);
  const bonusTotal = deductions.filter((d) => d.kind === "add").reduce((sum, d) => sum + itemAmount(d), 0);
  const payable = s.baseSalary + commission + bonusTotal - otherDeductionTotal;

  return (
    <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <div>
          <div style={{ fontFamily: "'Fraunces', serif", fontWeight: 600, fontSize: 16, color: INK }}>{s.name}</div>
          <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>{s.role || "設計師"} · 抽成 {s.commissionRate}% · 基本物料 {materialRate}% · 底薪 {fmtMoney(s.baseSalary)}</div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button className="ledger-icon-btn" onClick={() => onEdit(s)} aria-label="編輯"><Pencil size={14} /></button>
          <ConfirmDelete onConfirm={() => onDelete(s.id)} />
        </div>
      </div>
      <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px dashed " + PAPER_LINE, fontSize: 13, color: MUTED, display: "flex", flexDirection: "column", gap: 2 }}>
        <div>{monthLabel(mk)}服務業績 {fmtMoney(perf.service)} － 基本物料 {materialRate}%（{fmtMoney(baseMaterial)}）＝ {fmtMoney(netRevenue)}</div>
        <div>服務抽成 {fmtMoney(netRevenue)} × {s.commissionRate}% ＝ {fmtMoney(perf.serviceCommission)}</div>
        {perf.product > 0 && <div>產品差價（定價一成，整筆歸設計師）＝ {fmtMoney(perf.product)}</div>}
        <div style={{ color: INK }}>抽成合計 {fmtMoney(commission)}</div>
      </div>
      <div style={{ marginTop: 10 }}>
        <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>其他獎金／扣款（代購、賠償、業績獎金等，從應付薪資中再加減；基本物料已內含在抽成計算中，不用重複列在這裡）</div>
        <DesignerDeductionsEditor items={deductions} onChange={onChangeDeductions} />
      </div>
      <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px dashed " + PAPER_LINE, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <div style={{ fontSize: 13, color: MUTED }}>底薪 {fmtMoney(s.baseSalary)} ＋ 抽成 {fmtMoney(commission)} ＋ 獎金 {fmtMoney(bonusTotal)} － 其他扣款 {fmtMoney(otherDeductionTotal)}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 16, color: INK }}>{Number(mk.slice(5))}月應付 {fmtMoney(payable)}</div>
          <button className="ledger-btn" disabled={alreadySettled || payable <= 0} onClick={() => onSettle(s, payable)} style={{ fontSize: 12, opacity: alreadySettled || payable <= 0 ? 0.5 : 1 }}>
            {alreadySettled ? <><Check size={13} /> 已結算</> : "建立薪資支出"}
          </button>
        </div>
      </div>
    </div>
  );
}

function StaffView({
  staff, transactions, materials, assistantItems, designerDeductions, templates,
  onAdd, onUpdate, onDelete, onSettle,
  onChangeAssistantItems, onChangeDesignerDeductions, onAddTemplate, onRemoveTemplate,
}) {
  const [category, setCategory] = useState("designer");
  const [editingId, setEditingId] = useState(null);

  // 每月 1～10 號通常在算上個月的薪水，所以預設顯示上個月；之後預設這個月
  const thisMonth = currentMonthKey();
  const lastMonth = shiftMonth(thisMonth, -1);
  const [mk, setMk] = useState(() => (new Date().getDate() <= 10 ? lastMonth : thisMonth));
  const monthOptions = useMemo(() => {
    const set = new Set(transactions.map((t) => monthKey(t.date)).filter((m) => m && m <= thisMonth));
    set.add(thisMonth); set.add(lastMonth); set.add(mk);
    return Array.from(set).sort().reverse();
  }, [transactions, thisMonth, lastMonth, mk]);
  const monthNotOver = mk >= thisMonth;

  const list = staff.filter((s) => staffCategory(s) === category);
  const editingStaff = editingId ? staff.find((s) => s.id === editingId) : null;

  function saveStaff(payload) {
    if (editingId) { onUpdate(editingId, payload); setEditingId(null); }
    else onAdd({ id: uid(), ...payload });
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {[["designer", "設計師"], ["assistant", "助理"]].map(([v, l]) => (
          <button key={v} className={"chip" + (category === v ? " chip-on" : "")} onClick={() => { setCategory(v); setEditingId(null); }}>{l}</button>
        ))}
        <div style={{ flex: 1 }} />
        <span style={{ fontSize: 13, color: MUTED }}>薪資月份</span>
        <select className="ledger-input" style={{ width: 140 }} value={mk} onChange={(e) => setMk(e.target.value)}>
          {monthOptions.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
        <button className={"chip" + (mk === lastMonth ? " chip-on" : "")} onClick={() => setMk(lastMonth)}>上個月</button>
        <button className={"chip" + (mk === thisMonth ? " chip-on" : "")} onClick={() => setMk(thisMonth)}>這個月</button>
      </div>

      {monthNotOver && (
        <div style={{ fontSize: 13, background: BRASS_LIGHT, color: BRASS, padding: "9px 12px", borderRadius: 8, lineHeight: 1.6 }}>
          {monthLabel(mk)}還沒結束，業績還會再增加。建議月底後再按「建立薪資支出」。
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "300px 1fr", gap: 20 }} className="responsive-grid">
        <StaffEditForm category={category} editingStaff={editingStaff} onSave={saveStaff} onCancel={() => setEditingId(null)} />

        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {list.length === 0 && <div style={{ color: MUTED, fontSize: 13, padding: 20 }}>還沒有{category === "designer" ? "設計師" : "助理"}資料，先在左邊新增一位吧。</div>}
          {list.map((s) => {
            const settledNote = "薪資結算：" + s.name + " " + mk;
            const alreadySettled = transactions.some((t) => t.type === "expense" && t.note === settledNote);
            const handleSettle = (staffObj, payable) => onSettle(staffObj, payable, settledNote, mk);
            if (category === "assistant") {
              const items = assistantItems.filter((i) => i.staffId === s.id && i.month === mk);
              return (
                <AssistantCard
                  key={s.id} s={s} mk={mk} items={items} templates={templates}
                  onChangeItems={(next) => onChangeAssistantItems(s.id, mk, next)}
                  onAddTemplate={onAddTemplate} onRemoveTemplate={onRemoveTemplate}
                  onEdit={() => setEditingId(s.id)} onDelete={onDelete}
                  onSettle={handleSettle} alreadySettled={alreadySettled}
                />
              );
            }
            const deductions = designerDeductions.filter((d) => d.staffId === s.id && d.month === mk);
            return (
              <DesignerCard
                key={s.id} s={s} mk={mk} transactions={transactions} materials={materials} deductions={deductions}
                onChangeDeductions={(next) => onChangeDesignerDeductions(s.id, mk, next)}
                onEdit={() => setEditingId(s.id)} onDelete={onDelete}
                onSettle={handleSettle} alreadySettled={alreadySettled}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function DailyClosingView({ transactions, closings, storeFilter, onSave }) {
  const [date, setDate] = useState(todayStr());
  const [storeId, setStoreId] = useState(
    storeFilter && storeFilter !== ALL_STORES && storeFilter !== NO_STORE ? storeFilter : STORES[0].id
  );
  const [opening, setOpening] = useState("");
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");

  const dayTx = transactions.filter((t) => t.date === date && (t.storeId || "") === storeId);
  const cashIn = dayTx.filter((t) => t.type === "income" && t.paymentMethod === "現金").reduce((s, t) => s + t.amount, 0);
  const cashOut = dayTx.filter((t) => t.type === "expense" && t.paymentMethod === "現金").reduce((s, t) => s + t.amount, 0);
  const totalIncome = dayTx.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const totalExpense = dayTx.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);
  // 當日收入依付款方式拆開，方便對刷卡機、行動支付後台、銀行存摺
  const incomeByMethod = PAYMENT_METHODS.map((m) => ({
    method: m,
    amount: dayTx.filter((t) => t.type === "income" && t.paymentMethod === m).reduce((s, t) => s + t.amount, 0),
  }));
  // 舊資料可能沒填付款方式，另外列出來，各行加起來才會等於當日收入
  const incomeOther = totalIncome - incomeByMethod.reduce((s, x) => s + x.amount, 0);
  const openingNum = parseFloat(opening) || 0;
  const expectedCash = openingNum + cashIn - cashOut;
  const countedNum = parseFloat(counted) || 0;
  const diff = counted === "" ? null : countedNum - expectedCash;

  const existing = closings.find((c) => c.date === date && (c.storeId || STORES[0].id) === storeId);

  useEffect(() => {
    if (existing) {
      setOpening(String(existing.openingCash));
      setCounted(String(existing.closingCashCounted));
      setNote(existing.note || "");
    } else {
      setOpening(""); setCounted(""); setNote("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, storeId]);

  useEffect(() => {
    if (storeFilter && storeFilter !== ALL_STORES && storeFilter !== NO_STORE) setStoreId(storeFilter);
  }, [storeFilter]);

  function save() {
    onSave({
      id: existing ? existing.id : uid(), date, storeId,
      openingCash: openingNum, closingCashCounted: countedNum,
      expectedCash, note: note.trim(),
    });
  }

  const sortedClosings = [...closings].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10);

  return (
    <div style={{ display: "grid", gridTemplateColumns: "360px 1fr", gap: 20 }} className="responsive-grid">
      <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
        <label className="field-label">日期<input type="date" className="ledger-input" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label className="field-label">分店
          <select className="ledger-input" value={storeId} onChange={(e) => setStoreId(e.target.value)}>
            {STORES.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
          </select>
        </label>

        <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, color: MUTED, background: PAPER, borderRadius: 8, padding: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", color: INK, fontWeight: 600 }}><span>當日收入</span><span style={{ fontFamily: "IBM Plex Mono", color: SAGE }}>{fmtMoney(totalIncome)}</span></div>
          {incomeByMethod.map((x) => (
            <div key={x.method} style={{ display: "flex", justifyContent: "space-between", paddingLeft: 14 }}>
              <span>{x.method}</span>
              <span style={{ fontFamily: "IBM Plex Mono", color: x.amount ? INK : MUTED }}>{fmtMoney(x.amount)}</span>
            </div>
          ))}
          {incomeOther !== 0 && (
            <div style={{ display: "flex", justifyContent: "space-between", paddingLeft: 14 }}>
              <span>未填付款方式</span>
              <span style={{ fontFamily: "IBM Plex Mono", color: INK }}>{fmtMoney(incomeOther)}</span>
            </div>
          )}
          <div style={{ borderTop: "1px dashed " + PAPER_LINE, margin: "4px 0" }} />
          <div style={{ display: "flex", justifyContent: "space-between", color: INK, fontWeight: 600 }}><span>當日支出</span><span style={{ fontFamily: "IBM Plex Mono", color: WINE }}>{fmtMoney(totalExpense)}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", paddingLeft: 14 }}><span>其中現金支出</span><span style={{ fontFamily: "IBM Plex Mono" }}>{fmtMoney(cashOut)}</span></div>
        </div>

        <label className="field-label">今日開店現金（零用金）<input type="number" className="ledger-input" value={opening} onChange={(e) => setOpening(e.target.value)} placeholder="0" /></label>

        <div style={{ fontSize: 13, color: MUTED, display: "flex", justifyContent: "space-between", padding: "0 2px" }}>
          <span>系統預估應有現金</span>
          <span style={{ fontFamily: "IBM Plex Mono", fontWeight: 600, color: INK }}>{fmtMoney(expectedCash)}</span>
        </div>

        <label className="field-label">實際清點現金<input type="number" className="ledger-input" value={counted} onChange={(e) => setCounted(e.target.value)} placeholder="0" /></label>

        {diff !== null && (
          <div style={{
            fontSize: 13, padding: "8px 12px", borderRadius: 8,
            background: diff === 0 ? SAGE_LIGHT : WINE_LIGHT, color: diff === 0 ? SAGE : WINE, fontWeight: 500,
          }}>
            {diff === 0 ? "帳款相符" : diff > 0 ? "現金多出 " + fmtMoney(diff) : "現金短少 " + fmtMoney(Math.abs(diff))}
          </div>
        )}

        <label className="field-label">備註<input className="ledger-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：找零不足、代墊款項" /></label>

        <button className="ledger-btn ledger-btn-primary" style={{ justifyContent: "center" }} onClick={save}>
          <CalendarCheck size={15} /> {existing ? "更新結帳紀錄" : "儲存結帳紀錄"}
        </button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ fontFamily: "'Fraunces', serif", fontSize: 15, fontWeight: 600, color: INK }}>近期結帳紀錄</div>
        {sortedClosings.length === 0 ? (
          <div style={{ color: MUTED, fontSize: 13 }}>還沒有結帳紀錄。</div>
        ) : (
          <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, overflow: "hidden" }}>
            {sortedClosings.map((c) => {
              const d = c.closingCashCounted - c.expectedCash;
              return (
                <div key={c.id} className="ledger-row" style={{ cursor: "pointer" }} onClick={() => setDate(c.date)}>
                  <div style={{ width: 90, fontFamily: "IBM Plex Mono", fontSize: 12, color: MUTED }}>{c.date}</div>
                  <div style={{ flex: 1, fontSize: 13, color: INK }}>應有 {fmtMoney(c.expectedCash)} · 實際 {fmtMoney(c.closingCashCounted)}</div>
                  <div style={{ fontFamily: "IBM Plex Mono", fontSize: 13, fontWeight: 600, color: d === 0 ? SAGE : WINE }}>
                    {d === 0 ? "相符" : (d > 0 ? "+" : "") + fmtMoney(d)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

const PIE_COLORS = [BRASS, SAGE, WINE, "#6B5B95", "#4C7C8C", MUTED];

function ReportsView({ transactions, allTransactions, storeFilter }) {
  const [mk, setMk] = useState(monthKey(todayStr()));
  const monthTx = transactions.filter((t) => monthKey(t.date) === mk);
  const income = monthTx.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const expense = monthTx.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);

  const incomeByCat = useMemo(() => {
    const map = {};
    monthTx.filter((t) => t.type === "income").forEach((t) => { map[t.category] = (map[t.category] || 0) + t.amount; });
    return Object.entries(map).map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value);
  }, [monthTx]);

  const expenseByCat = useMemo(() => {
    const map = {};
    monthTx.filter((t) => t.type === "expense").forEach((t) => { map[t.category] = (map[t.category] || 0) + t.amount; });
    return Object.entries(map).map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value);
  }, [monthTx]);

  const trend = useMemo(() => {
    return last6Months(mk).map((m) => {
      const tx = transactions.filter((t) => monthKey(t.date) === m);
      const inc = tx.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
      const exp = tx.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);
      return { month: m.slice(5) + "月", 淨利: inc - exp };
    });
  }, [transactions, mk]);

  const sortedTx = groupTx([...monthTx].sort((a, b) => (a.date < b.date ? 1 : -1)));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button className="ledger-icon-btn" onClick={() => setMk(addMonths(mk, -1))} aria-label="上個月"><ChevronLeft size={16} /></button>
        <div style={{ fontFamily: "'Fraunces', serif", fontSize: 18, fontWeight: 600, color: INK, minWidth: 100, textAlign: "center" }}>{monthLabel(mk)}</div>
        <button className="ledger-icon-btn" onClick={() => setMk(addMonths(mk, 1))} aria-label="下個月"><ChevronRight size={16} /></button>
        <div style={{ marginLeft: "auto", display: "flex", gap: 20, fontSize: 13, color: MUTED }}>
          <span>收入 <b style={{ color: SAGE, fontFamily: "IBM Plex Mono" }}>{fmtMoney(income)}</b></span>
          <span>支出 <b style={{ color: WINE, fontFamily: "IBM Plex Mono" }}>{fmtMoney(expense)}</b></span>
          <span>淨利 <b style={{ color: INK, fontFamily: "IBM Plex Mono" }}>{fmtSigned(income - expense)}</b></span>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }} className="responsive-grid">
        <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 500, color: INK, marginBottom: 8 }}>收入分類佔比</div>
          {incomeByCat.length === 0 ? <div style={{ color: MUTED, fontSize: 13, padding: 20 }}>本月尚無收入</div> : (
            <div style={{ height: 180 }}>
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={incomeByCat} dataKey="value" nameKey="name" innerRadius={40} outerRadius={70} paddingAngle={2}>
                    {incomeByCat.map((_, i) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
                  </Pie>
                  <Tooltip formatter={(v) => fmtMoney(v)} contentStyle={{ fontSize: 12, fontFamily: "IBM Plex Sans", border: "1px solid " + PAPER_LINE, borderRadius: 8 }} />
                  <Legend wrapperStyle={{ fontSize: 11, fontFamily: "IBM Plex Sans" }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
        <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 500, color: INK, marginBottom: 8 }}>支出分類佔比</div>
          {expenseByCat.length === 0 ? <div style={{ color: MUTED, fontSize: 13, padding: 20 }}>本月尚無支出</div> : (
            <div style={{ height: 180 }}>
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={expenseByCat} dataKey="value" nameKey="name" innerRadius={40} outerRadius={70} paddingAngle={2}>
                    {expenseByCat.map((_, i) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
                  </Pie>
                  <Tooltip formatter={(v) => fmtMoney(v)} contentStyle={{ fontSize: 12, fontFamily: "IBM Plex Sans", border: "1px solid " + PAPER_LINE, borderRadius: 8 }} />
                  <Legend wrapperStyle={{ fontSize: 11, fontFamily: "IBM Plex Sans" }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 16 }}>
        <div style={{ fontSize: 13, fontWeight: 500, color: INK, marginBottom: 8 }}>近六個月淨利趨勢</div>
        <div style={{ height: 180 }}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={trend}>
              <CartesianGrid strokeDasharray="3 3" stroke={PAPER_LINE} vertical={false} />
              <XAxis dataKey="month" tick={{ fontSize: 12, fill: MUTED, fontFamily: "IBM Plex Sans" }} axisLine={{ stroke: PAPER_LINE }} tickLine={false} />
              <YAxis tick={{ fontSize: 11, fill: MUTED, fontFamily: "IBM Plex Mono" }} axisLine={false} tickLine={false} width={50} />
              <Tooltip formatter={(v) => fmtMoney(v)} contentStyle={{ fontSize: 12, fontFamily: "IBM Plex Sans", border: "1px solid " + PAPER_LINE, borderRadius: 8 }} />
              <Line type="monotone" dataKey="淨利" stroke={BRASS_DARK} strokeWidth={2.5} dot={{ r: 3, fill: BRASS_DARK }} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, overflow: "hidden" }}>
        <div style={{ fontSize: 13, fontWeight: 500, color: INK, padding: "14px 18px 6px" }}>本月收支明細</div>
        {sortedTx.length === 0 ? (
          <div style={{ padding: "8px 18px 24px", color: MUTED, fontSize: 13 }}>本月尚無交易紀錄。</div>
        ) : sortedTx.map((g) => <GroupRow key={g.groupId} g={g} staff={[]} onDelete={() => {}} />)}
      </div>
    </div>
  );
}

function MaterialForm({ editing, onSave, onCancel }) {
  const [name, setName] = useState("");
  const [brand, setBrand] = useState("");
  const [unit, setUnit] = useState("");
  const [stock, setStock] = useState("");
  const [cost, setCost] = useState("");
  const [price, setPrice] = useState("");

  useEffect(() => {
    if (editing) {
      setName(editing.name); setBrand(editing.brand || ""); setUnit(editing.unit || "");
      setStock(String(editing.stock ?? "")); setCost(String(editing.costPerUnit ?? ""));
      setPrice(String(editing.price ?? ""));
    } else {
      setName(""); setBrand(""); setUnit(""); setStock(""); setCost(""); setPrice("");
    }
  }, [editing]);

  function submit(e) {
    e.preventDefault();
    if (!name.trim()) return;
    onSave({
      name: name.trim(), brand: brand.trim(), unit: unit.trim() || "個",
      stock: parseFloat(stock) || 0, costPerUnit: parseFloat(cost) || 0,
      price: price === "" ? 0 : parseFloat(price) || 0,
    });
    if (!editing) { setName(""); setBrand(""); setUnit(""); setStock(""); setCost(""); setPrice(""); }
  }

  return (
    <form onSubmit={submit} style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, padding: 18, display: "flex", flexDirection: "column", gap: 10, height: "fit-content" }}>
      <div style={{ fontFamily: "'Fraunces', serif", fontSize: 15, fontWeight: 600, color: INK }}>{editing ? "編輯物料" : "新增物料"}</div>
      <label className="field-label">名稱<input className="ledger-input" value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label className="field-label">品牌 (選填)<input className="ledger-input" placeholder="例：覺亞 / SU/TE" value={brand} onChange={(e) => setBrand(e.target.value)} /></label>
      <label className="field-label">單位<input className="ledger-input" placeholder="瓶 / 罐 / 份" value={unit} onChange={(e) => setUnit(e.target.value)} /></label>
      <label className="field-label">目前庫存量<input className="ledger-input" type="number" min="0" value={stock} onChange={(e) => setStock(e.target.value)} placeholder="0" /></label>
      <label className="field-label">單位成本 (NT$，選填)<input className="ledger-input" type="number" min="0" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0" /></label>
      <label className="field-label">售價 (NT$，選填，不販售可留空)<input className="ledger-input" type="number" min="0" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0" /></label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" className="ledger-btn ledger-btn-primary" style={{ flex: 1, justifyContent: "center" }}>{editing ? "儲存" : "新增"}</button>
        {editing && <button type="button" className="ledger-btn" onClick={onCancel}>取消</button>}
      </div>
    </form>
  );
}

function MaterialsView({ materials, onAdd, onUpdate, onDelete }) {
  const [editingId, setEditingId] = useState(null);
  const editing = editingId ? materials.find((m) => m.id === editingId) : null;

  function save(payload) {
    if (editingId) { onUpdate(editingId, payload); setEditingId(null); }
    else onAdd({ id: uid(), ...payload });
  }

  return (
    <div style={{ display: "grid", gridTemplateColumns: "300px 1fr", gap: 20 }} className="responsive-grid">
      <MaterialForm editing={editing} onSave={save} onCancel={() => setEditingId(null)} />
      <div style={{ background: PAPER_RAISED, border: "1px solid " + PAPER_LINE, borderRadius: 10, overflow: "hidden" }}>
        {materials.length === 0 ? (
          <div style={{ padding: 32, textAlign: "center", color: MUTED, fontSize: 13 }}>
            還沒有物料資料，先在左邊新增一項。之後在記帳選「產品銷售」時，就能選對應的物料自動扣庫存。
          </div>
        ) : materials.map((m) => (
          <div key={m.id} className="ledger-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 500, color: INK }}>{m.brand ? m.brand + " · " : ""}{m.name}</div>
              <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>
                單位 {m.unit}{m.costPerUnit > 0 ? " · 成本 " + fmtMoney(m.costPerUnit) : ""}{m.price > 0 ? " · 售價 " + fmtMoney(m.price) : ""}
              </div>
            </div>
            <select
              className="ledger-input"
              style={{ width: 90, textAlign: "right", fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 14, color: m.stock <= 5 ? WINE : INK, padding: "4px 6px" }}
              value={m.stock}
              onChange={(e) => onUpdate(m.id, { stock: parseInt(e.target.value, 10) || 0 })}
            >
              {Array.from({ length: 11 }, (_, i) => i).map((n) => (
                <option key={n} value={n}>{n} {m.unit}</option>
              ))}
              {m.stock > 10 && <option value={m.stock}>{m.stock} {m.unit}</option>}
            </select>
            <button className="ledger-icon-btn" onClick={() => setEditingId(m.id)} aria-label="編輯"><Pencil size={14} /></button>
            <ConfirmDelete onConfirm={() => onDelete(m.id)} />
          </div>
        ))}
      </div>
    </div>
  );
}

const TABS = [
  { id: "dashboard", label: "總覽", icon: Wallet },
  { id: "ledger", label: "記帳", icon: Receipt },
  { id: "materials", label: "物料", icon: Package },
  { id: "staff", label: "員工薪資", icon: Users },
  { id: "closing", label: "每日結帳", icon: CalendarCheck },
  { id: "reports", label: "報表", icon: BarChart3 },
];

export default function FinanceApp() {
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState("dashboard");
  const [storeFilter, setStoreFilter] = useState(ALL_STORES);
  const [services, setServices] = useState(() => normalizeServices(null));
  const [transactions, setTransactions] = useState([]);
  const [staff, setStaff] = useState([]);
  const [closings, setClosings] = useState([]);
  const [assistantItems, setAssistantItems] = useState([]);
  const [designerDeductions, setDesignerDeductions] = useState([]);
  const [templates, setTemplates] = useState(DEFAULT_ASSISTANT_TEMPLATES);
  const [materials, setMaterials] = useState([]);
  // 顧客與預約不在這裡自動存檔（顧客清單很大），只有記帳時新增客人才寫回
  const [customers, setCustomers] = useState([]);
  const [customersReady, setCustomersReady] = useState(false);
  const [appointments, setAppointments] = useState([]);
  // 排班設定只讀不寫（固定方案用），存檔在排班頁
  const [roster, setRoster] = useState(null);
  // 優惠券種類只讀（設定在「優惠券」頁）
  const [coupons, setCoupons] = useState([]);

  useEffect(() => {
    (async () => {
      const [tx, st, cl, ai, dd, tpl, mat, svc, cs, ap] = await Promise.all([
        loadKey(TX_KEY, []), loadKey(STAFF_KEY, []), loadKey(CLOSING_KEY, []),
        loadKey(ASSISTANT_ITEMS_KEY, []), loadKey(DESIGNER_DEDUCTIONS_KEY, []),
        loadKey(ITEM_TEMPLATES_KEY, DEFAULT_ASSISTANT_TEMPLATES), loadKey(MATERIALS_KEY, []),
        loadKey(SERVICE_KEY, null), loadKey(CUSTOMER_KEY, null), loadKey(APPT_KEY, []),
      ]);
      loadKey("appointments:roster", null).then((r) => setRoster(r));
      loadKey(COUPON_KEY, []).then((c) => setCoupons(Array.isArray(c) ? c : []));
      setTransactions(tx); setStaff(st); setClosings(cl);
      setAssistantItems(ai); setDesignerDeductions(dd); setTemplates(tpl); setMaterials(mat);
      setServices(normalizeServices(svc));
      setCustomers(Array.isArray(cs) ? cs : []); setCustomersReady(Array.isArray(cs));
      setAppointments(Array.isArray(ap) ? ap : []);
      setLoaded(true);
    })();
  }, []);

  useEffect(() => { if (loaded) saveKey(TX_KEY, transactions); }, [transactions, loaded]);
  useEffect(() => { if (loaded) saveKey(STAFF_KEY, staff); }, [staff, loaded]);
  useEffect(() => { if (loaded) saveKey(CLOSING_KEY, closings); }, [closings, loaded]);
  useEffect(() => { if (loaded) saveKey(ASSISTANT_ITEMS_KEY, assistantItems); }, [assistantItems, loaded]);
  useEffect(() => { if (loaded) saveKey(DESIGNER_DEDUCTIONS_KEY, designerDeductions); }, [designerDeductions, loaded]);
  useEffect(() => { if (loaded) saveKey(ITEM_TEMPLATES_KEY, templates); }, [templates, loaded]);
  useEffect(() => { if (loaded) saveKey(MATERIALS_KEY, materials); }, [materials, loaded]);

  const addTx = useCallback((tx) => setTransactions((prev) => [tx, ...prev]), []);
  const deleteTx = useCallback((id) => setTransactions((prev) => prev.filter((t) => t.id !== id)), []);
  const incomeCats = useMemo(
    () => withLegacy(incomeCategories(services), transactions),
    [services, transactions]
  );
  const priceChips = useMemo(() => priceChipsByCategory(services), [services]);
  const staffPlans = useMemo(() => staffFixedPlans(roster, services), [roster, services]);

  const visibleTx = useMemo(() => filterByStore(transactions, storeFilter), [transactions, storeFilter]);
  const activeStoreId = storeFilter === ALL_STORES || storeFilter === NO_STORE ? STORES[0].id : storeFilter;

  const addTxGroup = useCallback((rows, meta) => {
    const groupId = uid();
    const txs = rows.map((r) => buildTx(r, meta, groupId, uid()));
    setTransactions((prev) => [...txs, ...prev]);
    applyStockDelta(stockDelta([], txs));
    return groupId;
  }, []);

  /** 整筆刪除：產品銷售扣掉的庫存加回去 */
  const deleteTxGroup = useCallback((groupId) => {
    const gone = transactions.filter((t) => (t.groupId || t.id) === groupId);
    setTransactions((prev) => prev.filter((t) => (t.groupId || t.id) !== groupId));
    applyStockDelta(stockDelta(gone, []));
    // 這筆用過券：手動發的券還給客人，自動條件的使用紀錄刪掉
    if (gone.some((t) => t.couponId)) {
      releaseForGroup(groupId).catch((e) => console.error("[coupon] 刪帳後還券失敗", e));
    }
  }, [transactions]);

  /** 修改一整筆：用新的品項取代舊的；商品或數量有變才調整庫存，只改金額不動庫存 */
  const updateTxGroup = useCallback((groupId, rows, meta) => {
    const old = transactions.filter((t) => (t.groupId || t.id) === groupId);
    if (old.length === 0) return;
    const next = rows.map((r) => buildTx(r, { ...meta, type: old[0].type }, groupId, r.txId || uid()));
    setTransactions((prev) => {
      const at = prev.findIndex((t) => (t.groupId || t.id) === groupId);
      const rest = prev.filter((t) => (t.groupId || t.id) !== groupId);
      const idx = at < 0 ? 0 : Math.min(at, rest.length);
      return [...rest.slice(0, idx), ...next, ...rest.slice(idx)];
    });
    applyStockDelta(stockDelta(old, next));
  }, [transactions]);

  /** delta = {物料id: 要加回的數量}（負數 = 再扣） */
  function applyStockDelta(delta) {
    const ids = Object.keys(delta).filter((k) => delta[k] !== 0);
    if (ids.length === 0) return;
    setMaterials((prev) => prev.map((m) => (
      delta[m.id] ? { ...m, stock: Math.max(0, (Number(m.stock) || 0) + delta[m.id]) } : m
    )));
  }
  /** 記帳時當場新增客人：寫回顧客資料，回傳新客人的 id */
  // 存檔前重讀最新的整包清單再加進去；讀不到就不寫，避免把整份顧客資料蓋掉
  const createCustomer = useCallback(({ name, phone }) => {
    const c = { ...blankCustomer(), name, phone, source: "其他", notes: "在財務帳本記帳時新增" };
    setCustomers((prev) => [c, ...prev]);
    (async () => {
      const latest = await loadKey(CUSTOMER_KEY, null, { fresh: true });
      if (!Array.isArray(latest)) {
        window.alert("顧客資料讀取失敗，新客人「" + name + "」沒有存進顧客資料，請重新整理後再試。");
        return;
      }
      saveKey(CUSTOMER_KEY, [c, ...latest.filter((x) => x.id !== c.id)]);
    })();
    return c.id;
  }, []);
  const addStaff = useCallback((s) => setStaff((prev) => [...prev, s]), []);
  const updateStaff = useCallback((id, patch) => setStaff((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s))), []);
  const deleteStaff = useCallback((id) => setStaff((prev) => prev.filter((s) => s.id !== id)), []);
  const addMaterial = useCallback((m) => setMaterials((prev) => [...prev, m]), []);
  const updateMaterial = useCallback((id, patch) => setMaterials((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m))), []);
  const deleteMaterial = useCallback((id) => setMaterials((prev) => prev.filter((m) => m.id !== id)), []);
  // 薪資支出記在那個月的最後一天，月報表才會把薪水算在該月
  const settleStaff = useCallback((s, amount, note, month) => {
    addTx({ id: uid(), type: "expense", date: month ? monthEnd(month) : todayStr(), category: "員工薪資", amount, note, paymentMethod: "銀行轉帳", staffId: null });
  }, [addTx]);
  const changeAssistantItems = useCallback((staffId, month, nextItems) => {
    setAssistantItems((prev) => {
      const rest = prev.filter((i) => !(i.staffId === staffId && i.month === month));
      return [...rest, ...nextItems.map((i) => ({ ...i, staffId, month }))];
    });
  }, []);
  const changeDesignerDeductions = useCallback((staffId, month, nextItems) => {
    setDesignerDeductions((prev) => {
      const rest = prev.filter((i) => !(i.staffId === staffId && i.month === month));
      return [...rest, ...nextItems.map((i) => ({ ...i, staffId, month }))];
    });
  }, []);
  const addTemplate = useCallback((name) => setTemplates((prev) => (prev.includes(name) ? prev : [...prev, name])), []);
  const removeTemplate = useCallback((name) => setTemplates((prev) => prev.filter((t) => t !== name)), []);
  const saveClosing = useCallback((c) => {
    const same = (x) => x.date === c.date && (x.storeId || STORES[0].id) === (c.storeId || STORES[0].id);
    setClosings((prev) => {
      if (prev.some(same)) return prev.map((x) => (same(x) ? c : x));
      return [c, ...prev];
    });
  }, []);

  if (!loaded) {
    return (
      <div style={{ padding: 60, textAlign: "center", color: MUTED, fontFamily: "'IBM Plex Sans', sans-serif" }}>
        帳本載入中…
      </div>
    );
  }

  return (
    <div style={{
      fontFamily: "'IBM Plex Sans', sans-serif", background: PAPER, color: INK,
      minHeight: "100vh", padding: "0 0 60px",
    }}>
      <style>{`
        ${FONT_IMPORT}
        * { box-sizing: border-box; }
        .field-label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: ${MUTED}; }
        .ledger-input {
          font-family: 'IBM Plex Sans', sans-serif; font-size: 14px; color: ${INK};
          background: #FFFDF8; border: 1px solid ${PAPER_LINE}; border-radius: 6px;
          padding: 8px 10px; outline: none; width: 100%;
        }
        .ledger-input:focus { border-color: ${BRASS}; box-shadow: 0 0 0 2px rgba(169,129,47,0.15); }
        .ledger-btn {
          display: inline-flex; align-items: center; gap: 6px; font-family: 'IBM Plex Sans', sans-serif;
          font-size: 13px; font-weight: 500; color: ${INK}; background: #FFFDF8;
          border: 1px solid ${PAPER_LINE}; border-radius: 6px; padding: 8px 14px; cursor: pointer;
        }
        .ledger-btn:hover { border-color: ${BRASS}; }
        .ledger-btn:disabled { cursor: not-allowed; }
        .ledger-btn-primary { background: ${INK}; color: ${PAPER}; border-color: ${INK}; }
        .ledger-btn-primary:hover { background: #3A322A; }
        .ledger-btn-danger { background: ${WINE}; color: white; border-color: ${WINE}; }
        .ledger-icon-btn {
          display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px;
          border-radius: 6px; border: 1px solid transparent; background: transparent; color: ${MUTED}; cursor: pointer;
        }
        .ledger-icon-btn:hover { background: ${PAPER}; color: ${INK}; }
        .pricechip {
          font-family: 'IBM Plex Sans', sans-serif; font-size: 11.5px; padding: 5px 10px; border-radius: 6px;
          border: 1px solid ${PAPER_LINE}; background: #FFFDF8; color: ${MUTED}; cursor: pointer; white-space: nowrap;
        }
        .pricechip:hover { border-color: ${BRASS}; color: ${INK}; }
        .pricechip-on { background: ${BRASS_LIGHT}; border-color: ${BRASS}; color: ${BRASS}; font-weight: 600; }
        .pricechip-add { border-style: dashed; }
        .catchip { font-size: 18px; padding: 15px 22px; border-radius: 10px; -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
        .tier-pop {
          position: absolute; top: calc(100% + 6px); z-index: 50; min-width: 180px;
          background: ${PAPER_RAISED}; border: 1px solid ${BRASS}; border-radius: 10px; padding: 4px;
          box-shadow: 0 8px 22px rgba(38, 33, 28, 0.22); -webkit-user-select: none; user-select: none;
        }
        .tier-opt { display: flex; justify-content: space-between; gap: 18px; font-size: 16px; padding: 11px 12px; border-radius: 7px; color: ${INK}; font-family: 'IBM Plex Sans', sans-serif; }
        .tier-opt-on { background: ${BRASS}; color: #fff; font-weight: 600; }
        .toggle-pill {
          flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
          font-family: 'IBM Plex Sans', sans-serif; font-size: 13px; font-weight: 500; padding: 8px 0;
          border-radius: 6px; border: 1px solid ${PAPER_LINE}; background: #FFFDF8; color: ${MUTED}; cursor: pointer;
        }
        .toggle-pill-on-income { background: ${SAGE_LIGHT}; color: ${SAGE}; border-color: ${SAGE}; }
        .toggle-pill-on-expense { background: ${WINE_LIGHT}; color: ${WINE}; border-color: ${WINE}; }
        .chip {
          font-family: 'IBM Plex Sans', sans-serif; font-size: 12px; padding: 6px 12px; border-radius: 999px;
          border: 1px solid ${PAPER_LINE}; background: #FFFDF8; color: ${MUTED}; cursor: pointer;
        }
        .chip-on { background: ${INK}; color: ${PAPER}; border-color: ${INK}; }
        .tpl-chip {
          display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 5px 10px;
          border-radius: 999px; background: #FFFDF8; border: 1px solid ${PAPER_LINE}; color: ${INK}; cursor: pointer;
        }
        .ledger-row {
          display: flex; align-items: center; gap: 10px; padding: 10px 16px;
          border-bottom: 1px solid ${PAPER_LINE};
        }
        .ledger-row:last-child { border-bottom: none; }
        .nav-tab {
          display: inline-flex; align-items: center; gap: 6px; font-family: 'IBM Plex Sans', sans-serif;
          font-size: 13px; font-weight: 500; padding: 10px 16px; border: none; background: transparent;
          color: ${MUTED}; cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap;
        }
        .nav-tab-on { color: ${INK}; border-bottom-color: ${BRASS}; }
        select.ledger-input { appearance: none; }
        .ledger-tab {
          position: fixed; right: 0; top: 50%; transform: translateY(-50%); z-index: 900;
          writing-mode: vertical-rl; font-family: 'IBM Plex Sans', sans-serif; font-weight: 600;
          background: ${BRASS}; color: #fff; border: none; border-radius: 10px 0 0 10px; cursor: pointer;
          width: 26px; height: 78px; font-size: 12px; padding: 0;
          box-shadow: -2px 2px 8px rgba(38, 33, 28, 0.18);
        }
        .ledger-tab:hover { background: ${BRASS_DARK}; }
        .ledger-tab-big { width: 40px; height: 160px; font-size: 15px; letter-spacing: 3px; }
        @media (max-width: 760px) {
          .responsive-grid { grid-template-columns: 1fr !important; }
        }
      `}</style>

      <div style={{ maxWidth: 980, margin: "0 auto", padding: "24px 20px 0" }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 18, flexWrap: "wrap", gap: 8 }}>
          <div style={{ fontFamily: "'Fraunces', serif", fontSize: 24, fontWeight: 700, color: INK }}>{BRAND} · 財務帳本</div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <select
              value={storeFilter}
              onChange={(e) => setStoreFilter(e.target.value)}
              className="ledger-input"
              style={{ width: "auto", fontWeight: 600 }}
              title="選定分店後，總覽、記帳、報表、結帳都只顯示那家店"
            >
              <option value={ALL_STORES}>全部分店</option>
              {STORES.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
              <option value={NO_STORE}>未指定分店</option>
            </select>
            <div style={{ fontSize: 12, color: MUTED, fontFamily: "'IBM Plex Mono', monospace" }}>{todayStr()}</div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 4, borderBottom: "1px solid " + PAPER_LINE, marginBottom: 22, overflowX: "auto" }}>
          {TABS.map((t) => {
            const Icon = t.icon;
            return (
              <button key={t.id} className={"nav-tab" + (tab === t.id ? " nav-tab-on" : "")} onClick={() => setTab(t.id)}>
                <Icon size={15} /> {t.label}
              </button>
            );
          })}
        </div>

        {tab === "dashboard" && <Dashboard transactions={visibleTx} allTransactions={transactions} staff={staff} storeFilter={storeFilter} />}
        {tab === "ledger" && <LedgerView transactions={visibleTx} staff={staff} materials={materials} defaultStoreId={activeStoreId} incomeCats={incomeCats} priceChips={priceChips} staffPlans={staffPlans} coupons={coupons} onAdd={addTxGroup} onDelete={deleteTxGroup} onUpdate={updateTxGroup} allTransactions={transactions}
          customers={customers} appointments={appointments} onCreateCustomer={customersReady ? createCustomer : null} />}
        {tab === "materials" && <MaterialsView materials={materials} onAdd={addMaterial} onUpdate={updateMaterial} onDelete={deleteMaterial} />}
        {/* 薪資刻意用完整 transactions，不受分店篩選影響——設計師的抽成是兩店合併計算 */}
        {tab === "staff" && (
          <PayrollLock title="員工薪資">
            <StaffView
              staff={staff} transactions={transactions} materials={materials} assistantItems={assistantItems} designerDeductions={designerDeductions} templates={templates}
              onAdd={addStaff} onUpdate={updateStaff} onDelete={deleteStaff} onSettle={settleStaff}
              onChangeAssistantItems={changeAssistantItems} onChangeDesignerDeductions={changeDesignerDeductions}
              onAddTemplate={addTemplate} onRemoveTemplate={removeTemplate}
            />
          </PayrollLock>
        )}
        {tab === "closing" && <DailyClosingView transactions={transactions} closings={closings} storeFilter={storeFilter} onSave={saveClosing} />}
        {tab === "reports" && <ReportsView transactions={visibleTx} allTransactions={transactions} storeFilter={storeFilter} />}
      </div>
    </div>
  );
}
