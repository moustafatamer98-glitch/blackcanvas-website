/* Quote builder: the sums and the quote reader. No page code here, so it can be tested on its own. */
(function (root) {
  "use strict";

  function round2(n) { n = Number(n) || 0; return Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-7) / 100; }
  const blank = v => v === "" || v == null;
  const num = v => blank(v) ? 0 : Number(v) || 0;
  const daysOf = it => blank(it.days) ? 1 : num(it.days);
  const qtyOf = it => num(it.qty);

  /* ---------- pricing ---------- */
  /* mode "markup": price = cost + value% of cost.  mode "margin": value% of the price is profit. */
  function sellFromCost(cost, mode, value) {
    const v = num(value);
    if (mode === "margin") return v >= 100 ? cost : cost / (1 - v / 100);
    return cost * (1 + v / 100);
  }
  function roundUp(price, step) {
    step = num(step);
    if (!step || price <= 0) return round2(price);
    return round2(Math.ceil(round2(price) / step - 1e-9) * step);
  }
  /* A supplier unit price, in the client quote's currency and without the supplier's VAT or with their discount. */
  function unitCost(job, q, it) {
    let c = num(it.cost);
    if (q.vatIncluded) c = c / (1 + num(q.vatPct) / 100);
    c = c * (1 - num(q.discountPct) / 100);
    const fx = (q.currency || job.currency) === job.currency ? 1 : num(q.fx);
    return c * fx;
  }
  const marginFor = (job, q, it) => !blank(it && it.margin) ? num(it.margin) : (q && !blank(q.margin)) ? num(q.margin) : num(job.margin.value);
  function line(cost, price, it) {
    const k = qtyOf(it) * daysOf(it);
    return { unitCost: round2(cost), unitPrice: price, cost: round2(cost * k), sell: round2(price * k) };
  }
  function itemLine(job, q, it, f) {
    const cost = unitCost(job, q, it);
    const price = !blank(it.price) ? round2(it.price) : roundUp(sellFromCost(cost, job.margin.mode, marginFor(job, q, it)) * f, job.rounding);
    return line(cost, price, it);
  }
  function extraLine(job, x, f) {
    const cost = num(x.cost);
    const price = !blank(x.price) ? round2(x.price) : roundUp(sellFromCost(cost, job.margin.mode, blank(x.margin) ? job.margin.value : x.margin) * f, job.rounding);
    return line(cost, price, x);
  }
  /* Everything the screen and the client quote need. Percentage extras (e.g. a management fee)
     are worked out on the supplier lines plus the fixed extras, never on each other. */
  function priced(job, f, feeBase) {
    const quotes = (job.quotes || []).map(q => {
      const lines = (q.items || []).map(it => itemLine(job, q, it, f));
      return { lines, cost: round2(lines.reduce((a, l) => a + l.cost, 0)), sell: round2(lines.reduce((a, l) => a + l.sell, 0)) };
    });
    const extras = (job.extras || []).map(x => x.kind === "percent" ? null : extraLine(job, x, f));
    const base = round2(quotes.reduce((a, q) => a + q.sell, 0) + extras.reduce((a, l) => a + (l ? l.sell : 0), 0));
    /* With prices scaled up (f), a percentage fee is scaled once, along with the lines it's worked out on. */
    (job.extras || []).forEach((x, i) => {
      if (x.kind !== "percent") return;
      const amt = round2(f === 1 ? base * num(x.pct) / 100 : feeBase * num(x.pct) / 100 * f);
      extras[i] = { unitCost: 0, unitPrice: amt, cost: 0, sell: amt };
    });
    const cost = round2(quotes.reduce((a, q) => a + q.cost, 0) + extras.reduce((a, l) => a + l.cost, 0));
    const sell = round2(quotes.reduce((a, q) => a + q.sell, 0) + extras.reduce((a, l) => a + l.sell, 0));
    const vat = round2(sell * num(job.vatRate) / 100);
    const profit = round2(sell - cost);
    return { quotes, extras, base, cost, sell, profit, vat };
  }

  /* Zakat is a hidden cost: job.zakatPct of the profit, built into the calculated prices so the
     client never sees a line for it. Prices typed by hand are left exactly as typed. */
  function compute(job) {
    const plain = priced(job, 1);
    const zakat = round2(Math.max(0, plain.profit) * num(job.zakatPct) / 100);
    let t = plain;
    if (zakat) {
      const open = l => l && blank(l.price);
      let spread = 0;
      (job.quotes || []).forEach((q, i) => (q.items || []).forEach((it, j) => { if (open(it)) spread += plain.quotes[i].lines[j].sell; }));
      (job.extras || []).forEach((x, i) => { if (x.kind === "percent" || open(x)) spread += plain.extras[i].sell; });
      if (spread > 0) t = priced(job, 1 + zakat / spread, plain.base);
    }
    const profit = round2(t.sell - t.cost - zakat);
    return Object.assign(t, {
      zakat, profit, total: round2(t.sell + t.vat),
      marginPct: t.sell ? round2(profit / t.sell * 100) : 0, markupPct: t.cost ? round2(profit / t.cost * 100) : 0
    });
  }

  /* The sections of the client quote, in Billing's shape. Only client prices go in: no
     supplier names, costs or margins. */
  function billingSections(job, uid) {
    const t = compute(job), sections = [], byTitle = new Map();
    const section = title => {
      const name = (title || "").trim() || "Production";
      let s = byTitle.get(name.toLowerCase());
      if (!s) { s = { id: uid(), title: name, items: [] }; byTitle.set(name.toLowerCase(), s); sections.push(s); }
      return s;
    };
    const add = (title, it, rate, over) => section(title).items.push(Object.assign({
      id: uid(), desc: it.desc || "", detail: it.detail || "", qty: blank(it.qty) ? 0 : num(it.qty), unit: it.unit || "pc", days: blank(it.days) ? 1 : num(it.days), rate
    }, over));
    (job.quotes || []).forEach((q, i) => (q.items || []).forEach((it, j) => {
      if (!(it.desc || "").trim() && !t.quotes[i].lines[j].sell) return;
      add(q.title, it, t.quotes[i].lines[j].unitPrice);
    }));
    (job.extras || []).forEach((x, i) => {
      if (!(x.desc || "").trim() && !t.extras[i].sell) return;
      add(x.section || "Management & Services", x, t.extras[i].unitPrice, x.kind === "percent" ? { qty: 1, days: 1, unit: "lot" } : null);
    });
    return sections;
  }

  /* ---------- reading a supplier's quote ----------
     Input: rows, each a list of cell strings (from a spreadsheet, a PDF or pasted text). */
  const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩", FA_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
  const western = s => String(s == null ? "" : s).replace(/[٠-٩]/g, d => AR_DIGITS.indexOf(d)).replace(/[۰-۹]/g, d => FA_DIGITS.indexOf(d)).replace(/٫/g, ".").replace(/٬/g, ",");
  const CUR_WORDS = /(SAR|SR|USD|EUR|GBP|AED|EGP|KWD|QAR|BHD|OMR|ر\.?\s?س\.?|ريال|⃁|\$|€|£)/gi;
  function parseNum(v) {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    let s = western(v).replace(CUR_WORDS, "").replace(/\/-$/, "").replace(/\s+/g, "").trim();
    if (!s) return null;
    let neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    if (/^-/.test(s)) { neg = true; s = s.slice(1); }
    if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
    else if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
    else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(",", ".");
    if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
    return (neg ? -1 : 1) * Number(s);
  }

  const HEAD = {
    desc: /desc|item|particular|service|scope|product|details?\b|الوصف|البيان|الصنف|البند|الخدمة/i,
    qty: /^q\.?ty\.?|quantity|^no\.? of|^nos\.?$|^pcs$|الكمية|العدد/i,
    days: /^days?$|no\.? of days|duration|أيام|الأيام|المدة/i,
    unit: /^uom$|^u\/m$|unit of|^units?$|الوحدة/i,
    rate: /unit\s*(price|rate|cost)|price\s*\/?\s*unit|^rate|^price|^cost|u\.?\s?price|سعر/i,
    total: /total|amount|sub-?total|line|الإجمالي|الاجمالي|المجموع|المبلغ|القيمة/i,
    no: /^(#|no\.?|s\.?\s?no\.?|sr\.?\s?no\.?|م|رقم)$/i
  };
  /* Address, date and bank lines end in numbers but aren't items. */
  const NOT_ITEM = /^(date|tel|phone|mobile|fax|e-?mail|iban|account|swift|bank|p\.?\s?o\.?\s?box|c\.?\s?r\.?\s*(no|number|:)|vat\s*(no|number|reg)|quot(e|ation)\s*(no|number|ref|#|:)|ref\b|valid|التاريخ|هاتف|جوال|السجل|الرقم الضريبي)/i;
  const SUMMARY = /^(sub\s*-?\s*total|total|grand\s*total|net\s*(total|amount)|vat|tax|discount|amount\s*due|balance|الإجمالي|الاجمالي|المجموع|ضريبة|الضريبة|الخصم|المبلغ)/i;

  function headerOf(cells) {
    const map = {};
    cells.forEach((c, i) => {
      const t = western(c).trim();
      if (!t || t.length > 40) return;
      for (const k of ["no", "days", "rate", "qty", "unit", "desc", "total"]) {
        if (map[k] == null && HEAD[k].test(t)) { map[k] = i; return; }
      }
    });
    if (map.qty == null && map.unit != null && /^units?$/i.test(String(cells[map.unit]).trim())) { map.qty = map.unit; delete map.unit; }
    const priced = map.rate != null || map.total != null;
    return priced && (map.desc != null || map.qty != null) ? map : null;
  }

  const mk = (desc, qty, unit, days, cost, detail) => ({ desc: desc.trim(), detail: detail || "", qty, unit: unit || "pc", days, cost: round2(cost) });

  /* A line without column headings: "description  qty  unit price  total" read from the right. */
  function looseItem(cells) {
    const words = [], nums = [];
    cells.join("  ").split(/\s+/).forEach(tok => { if (tok) words.push(tok); });
    let unit = "";
    const UNIT = /^(pc|pcs|set|lot|day|days|hr|hrs|sqm|m|crew|trip|show|no|nos|unit|units|ea|each|ls)\.?$/i;
    while (words.length) {
      const last = words[words.length - 1];
      /* "24 pcs 350 8400": the unit sits between the quantity and the price. */
      if (nums.length && UNIT.test(last) && words.length > 2 && parseNum(words[words.length - 2]) !== null) { unit = words.pop(); continue; }
      if (/^(SAR|SR|USD|EUR|AED|GBP|EGP|ر\.س|ريال|⃁|\$|€|£)$/i.test(last)) { words.pop(); continue; }
      const n = parseNum(last);
      if (n === null || nums.length >= 4) break;
      nums.unshift(n); words.pop();
    }
    if (words.length > 1 && /^\d{1,3}[.)]?$/.test(words[0])) words.shift();
    let qty = 1, days = "", rate = null, total = null;
    if (words.length > 1 && UNIT.test(words[words.length - 1])) unit = words.pop();
    const desc = words.join(" ");
    if (!nums.length || !/[A-Za-z؀-ۿ]/.test(desc)) return null;
    const fits = (a, b) => Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.005);
    if (nums.length >= 4 && fits(nums[0] * nums[1] * nums[2], nums[3])) { qty = nums[0]; days = nums[1]; rate = nums[2]; total = nums[3]; }
    else if (nums.length >= 3 && fits(nums[nums.length - 3] * nums[nums.length - 2], nums[nums.length - 1])) { qty = nums[nums.length - 3]; rate = nums[nums.length - 2]; total = nums[nums.length - 1]; }
    else if (nums.length === 2 && nums[0] > 0 && nums[0] <= 10000 && Number.isInteger(nums[0]) && nums[1] >= nums[0]) { qty = nums[0]; total = nums[1]; rate = nums[1] / nums[0]; }
    else if (nums.length >= 2) { rate = nums[nums.length - 2]; total = nums[nums.length - 1]; if (rate) { const q = total / rate; if (fits(q, Math.round(q)) && Math.round(q) >= 1) qty = Math.round(q); else rate = total; } }
    else { rate = nums[0]; total = nums[0]; if (rate < 10) return null; }
    return mk(desc, qty, unit.replace(/\.$/, "").toLowerCase() || "pc", days, rate);
  }

  function fromColumns(cells, map) {
    const at = k => map[k] == null ? "" : String(cells[map[k]] == null ? "" : cells[map[k]]).trim();
    let desc = at("desc");
    if (map.desc == null) desc = cells.filter((c, i) => !Object.values(map).includes(i) && parseNum(c) === null && String(c).trim()).join(" ");
    const q = parseNum(at("qty")), d = parseNum(at("days")), r = parseNum(at("rate")), tot = parseNum(at("total"));
    if (!desc) return null;
    if (r === null && tot === null) return { heading: desc };
    const qty = q === null ? 1 : q, days = d === null ? "" : d;
    let rate = r;
    if (rate === null) { const k = qty * (days === "" ? 1 : days); rate = k ? tot / k : tot; }
    return mk(desc, qty, at("unit").toLowerCase(), days, rate);
  }

  /* Returns { items, statedTotal, statedSubtotal }. The stated totals are what the supplier
     wrote, so the screen can show whether the lines read add up to them. */
  function readQuote(rows) {
    const items = [];
    let map = null, statedTotal = null, statedSubtotal = null;
    for (const raw of rows) {
      const cells = raw.map(c => c == null ? "" : c);
      if (!cells.some(c => String(c).trim())) continue;
      const h = headerOf(cells.map(String));
      /* Anything read above the column headings is letterhead, not items. */
      if (h) { if (!map) items.length = 0; map = h; continue; }
      const text = western(cells.join(" ")).trim();
      if (NOT_ITEM.test(text)) continue;
      if (SUMMARY.test(text)) {
        const found = text.split(/\s+/).map(parseNum).filter(n => n !== null);
        const value = found.length ? found[found.length - 1] : null;
        if (value !== null) {
          if (/^(sub\s*-?\s*total|net)|before\s*vat|excl|المجموع الفرعي|قبل الضريبة/i.test(text)) statedSubtotal = value;
          else if (/^(total|grand|amount|الإجمالي|الاجمالي|المجموع|المبلغ)/i.test(text)) statedTotal = value;
        }
        continue;
      }
      if (map) {
        /* PDFs don't always keep every column: if this row doesn't line up, read it from the right. */
        const aligned = fromColumns(cells, map);
        if (aligned && !aligned.heading) { items.push(aligned); continue; }
        const loose = looseItem(cells.map(String));
        if (loose) items.push(loose);
      } else {
        const loose = looseItem(cells.map(String));
        if (loose) items.push(loose);
      }
    }
    return { items: items.filter(i => i.cost !== 0 || map), statedTotal, statedSubtotal };
  }

  /* PDF text fragments ({str, x, y, w, h} per page) into rows of cells. */
  function pdfRows(frags) {
    const list = frags.filter(f => f.str && f.str.trim()).slice().sort((a, b) => b.y - a.y || a.x - b.x);
    const lines = [];
    for (const f of list) {
      const l = lines[lines.length - 1];
      if (l && Math.abs(l.y - f.y) <= Math.max(2.5, (f.h || 10) * 0.45)) l.f.push(f);
      else lines.push({ y: f.y, f: [f] });
    }
    return lines.map(l => {
      l.f.sort((a, b) => a.x - b.x);
      const cells = [];
      let end = null;
      for (const f of l.f) {
        const gap = end === null ? Infinity : f.x - end;
        if (gap > Math.max(6, (f.h || 10) * 0.8)) cells.push({ s: f.str, x: f.x, e: f.x + f.w });
        else { const c = cells[cells.length - 1]; c.s += (gap > (f.h || 10) * 0.15 ? " " : "") + f.str; c.e = f.x + f.w; }
        end = f.x + f.w;
      }
      return cells;
    });
  }
  /* Line the cells up under the heading row's columns, so empty cells don't shift the rest. */
  function alignRows(lines) {
    let cols = null;
    return lines.map(cells => {
      const texts = cells.map(c => c.s.trim());
      if (headerOf(texts)) { cols = cells.map(c => (c.x + c.e) / 2); return texts; }
      if (!cols) return texts;
      const out = cols.map(() => "");
      for (const c of cells) {
        const mid = (c.x + c.e) / 2;
        let best = 0;
        cols.forEach((x, i) => { if (Math.abs(x - mid) < Math.abs(cols[best] - mid)) best = i; });
        out[best] = out[best] ? out[best] + " " + c.s.trim() : c.s.trim();
      }
      return out;
    });
  }

  /* A supplier's revised quote replaces the lines, but keeps what you set on lines that are still there:
     the margin and detail, and a price you typed if their price hasn't changed. */
  function mergeRevision(oldItems, newItems) {
    const key = it => western(it.desc).toLowerCase().replace(/\s+/g, " ").trim();
    const before = new Map();
    for (const it of oldItems) { const k = key(it); if (!before.has(k)) before.set(k, []); before.get(k).push(it); }
    let reset = 0;
    const items = newItems.map(n => {
      const o = (before.get(key(n)) || []).shift();
      if (!o) return n;
      const out = Object.assign({}, n, { margin: o.margin, detail: n.detail || o.detail });
      if (!blank(o.price)) { if (round2(o.cost) === round2(n.cost)) out.price = o.price; else reset++; }
      return out;
    });
    /* Typed prices on lines that are gone go with them. */
    for (const left of before.values()) reset += left.filter(o => !blank(o.price)).length;
    return { items, reset };
  }

  function csvRows(text) {
    const delim = [",", ";", "\t"].map(d => [d, text.split("\n", 5).join("").split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
      else if (ch === '"' && !cell) q = true;
      else if (ch === delim) { row.push(cell); cell = ""; }
      else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
      else if (ch !== "\r") cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }
  /* Text copied from an email, a spreadsheet or a PDF. */
  const textRows = text => String(text).split(/\r?\n/).map(l => l.split(/\t| {3,}|\s*\|\s*/).filter(c => c !== ""));

  const api = { round2, parseNum, sellFromCost, roundUp, compute, billingSections, readQuote, mergeRevision, pdfRows, alignRows, csvRows, textRows };
  if (typeof module !== "undefined") module.exports = api; else root.BCQuote = api;
})(this);
