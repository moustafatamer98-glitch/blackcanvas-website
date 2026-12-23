/* Quote builder: upload suppliers' quotes, add a margin and extras, send a draft quote to Billing. */
(function () {
  "use strict";
  const Q = window.BCQuote;
  const DEMO = new URLSearchParams(location.search).has("demo");
  const TABLE = "costing_records", BUCKET = "quote-files", MAX_FILE = 15 * 1024 * 1024;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uid = () => ((crypto.randomUUID && crypto.randomUUID()) || (Date.now().toString(36) + Math.random().toString(36).slice(2))).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 24);
  const clone = o => JSON.parse(JSON.stringify(o));
  const money = n => Q.round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pad = n => String(n).padStart(2, "0");
  const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayISO = () => isoOf(new Date());
  const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00"); d.setDate(d.getDate() + (Number(n) || 0)); return isoOf(d); };
  const fmtDate = iso => iso ? new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "";
  const CURRENCIES = ["SAR", "USD", "EUR", "GBP", "AED", "EGP", "KWD", "QAR", "BHD", "OMR"];
  /* Riyals per unit, as a starting point only: the dollar-pegged ones are fixed, the rest move. */
  const IN_SAR = { SAR: 1, USD: 3.75, AED: 1.0211, QAR: 1.0302, BHD: 9.9734, OMR: 9.7529 };
  const fxGuess = (from, to) => IN_SAR[from] && IN_SAR[to] ? Math.round(IN_SAR[from] / IN_SAR[to] * 10000) / 10000 : "";
  /* Same defaults as Billing, for the case where its settings haven't been saved yet. */
  const BILLING_DEFAULTS = {
    quotePrefix: "BC-Q", vatRate: 15, validityDays: 14, currency: "SAR",
    quotePaymentTerms: "50% advance on confirmation. Balance due 7 days before load-in. Prices are in Saudi riyals (SAR) and exclude VAT unless shown.",
    quoteTerms: "This quotation is valid until the date shown. Scope changes after confirmation are quoted separately. Third-party costs committed on the client's behalf are non-refundable if the event is cancelled. Final crew and equipment lists are confirmed at the production meeting."
  };

  const S = { sb: null, jobs: new Map(), clients: [], settings: { ...BILLING_DEFAULTS }, job: null, dirty: false, timer: 0, saving: Promise.resolve(), busy: "" };
  const demoFiles = new Map();

  let toastT = 0;
  function toast(m) { const t = $("#toast"); t.textContent = m; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, 5000); }
  function setSave(t) { const n = $("#saveState"); if (n) n.textContent = t; }
  function failed(e, what) {
    console.error(e);
    const why = window.BCPortal && BCPortal.saveError(e);
    toast(why || `${what} ${/jwt/i.test(e?.message || "") ? "Your sign-in has expired: reload the page." : "Check your connection and try again."}`);
  }

  /* ---------- storage ---------- */
  const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const demoStore = () => lsGet("bc-quoting-demo", { jobs: [], docs: [] });
  const demoSave = st => { try { localStorage.setItem("bc-quoting-demo", JSON.stringify(st)); } catch {} };

  async function saveJob(job) {
    job.updatedAt = new Date().toISOString();
    const body = clone(job); delete body.id;
    S.jobs.set(job.id, clone(job));
    if (DEMO) { const st = demoStore(); st.jobs = [...S.jobs.values()]; demoSave(st); return; }
    const { error } = await S.sb.from(TABLE).upsert({ coll: "jobs", id: job.id, data: body }, { onConflict: "coll,id" });
    if (error) throw error;
  }
  function flush() {
    clearTimeout(S.timer);
    if (!S.dirty || !S.job) return S.saving;
    S.dirty = false;
    const job = clone(S.job);
    setSave("Saving…");
    S.saving = S.saving.then(() => saveJob(job)).then(() => setSave("Saved"), e => { S.dirty = true; setSave("Not saved"); failed(e, "Couldn't save."); });
    return S.saving;
  }
  function touch() { S.dirty = true; setSave("Editing"); clearTimeout(S.timer); S.timer = setTimeout(flush, 800); }

  async function uploadFile(jobId, file) {
    const safe = file.name.replace(/[^\w.\- ]+/g, "_").slice(-80);
    const path = `${jobId}/${uid().slice(0, 8)}-${safe}`;
    if (DEMO) { demoFiles.set(path, URL.createObjectURL(file)); return path; }
    const { error } = await S.sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || "application/octet-stream", upsert: false });
    if (error) throw error;
    return path;
  }
  async function openFile(path) {
    if (DEMO) { const u = demoFiles.get(path); if (!u) return toast("Files aren't kept in demo mode after a reload."); window.open(u, "_blank"); return; }
    const w = window.open("", "_blank");
    const { data, error } = await S.sb.storage.from(BUCKET).createSignedUrl(path, 300);
    if (error) { if (w) w.close(); return failed(error, "Couldn't open the file."); }
    if (w) { w.opener = null; w.location = data.signedUrl; } else location.href = data.signedUrl;
  }
  async function removeFiles(paths) {
    if (!paths.length || DEMO) return;
    const { error } = await S.sb.storage.from(BUCKET).remove(paths);
    if (error) console.error(error);
  }

  /* ---------- reading uploaded quotes ---------- */
  const loaded = {};
  const script = src => loaded[src] || (loaded[src] = new Promise((ok, no) => {
    const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => { delete loaded[src]; no(new Error("load " + src)); };
    document.head.appendChild(s);
  }));
  async function pdfToRows(file) {
    await script("../vendor/pdf.min.js");
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "../vendor/pdf.worker.min.js";
    /* isEvalSupported off: a supplier's PDF must never be able to run code here. */
    const pdf = await window.pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
    const pages = [];
    for (let p = 1; p <= Math.min(pdf.numPages, 30); p++) {
      const tc = await (await pdf.getPage(p)).getTextContent();
      pages.push(...Q.pdfRows(tc.items.map(i => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width, h: i.height || Math.abs(i.transform[3]) }))));
    }
    return Q.alignRows(pages);
  }
  async function xlsxToRows(file) {
    await script("../vendor/exceljs.min.js");
    const wb = new window.ExcelJS.Workbook();
    await wb.xlsx.load(await file.arrayBuffer());
    const rows = [];
    wb.eachSheet(ws => {
      if (ws.state !== "visible") return;
      ws.eachRow(r => {
        if (r.hidden) return;
        const cells = [];
        r.eachCell({ includeEmpty: true }, (c, i) => {
          let v = c.value;
          if (c.isMerged && c.master !== c) v = "";
          else if (v && typeof v === "object") v = v.result ?? (v.richText ? v.richText.map(t => t.text).join("") : v.text ?? "");
          cells[i - 1] = typeof v === "number" ? String(Math.round(v * 10000) / 10000) : String(v ?? "");
        });
        rows.push(Array.from(cells, c => c ?? ""));
      });
    });
    return rows;
  }
  async function readFile(file) {
    const n = file.name.toLowerCase();
    if (n.endsWith(".pdf")) return Q.readQuote(await pdfToRows(file));
    if (n.endsWith(".xlsx")) return Q.readQuote(await xlsxToRows(file));
    if (n.endsWith(".csv") || n.endsWith(".txt")) { const t = await file.text(); return Q.readQuote(n.endsWith(".csv") ? Q.csvRows(t) : Q.textRows(t)); }
    return { items: [], statedTotal: null, statedSubtotal: null };
  }

  const blankItem = () => ({ id: uid(), desc: "", detail: "", qty: 1, unit: "pc", days: "", cost: 0, margin: "", price: "" });
  const blankQuote = () => ({ id: uid(), supplier: "", ref: "", title: "Production", currency: S.job.currency, fx: 1, vatIncluded: false, vatPct: 15, discountPct: 0, margin: "", files: [], items: [], statedTotal: null, statedSubtotal: null });
  const withIds = items => items.map(it => ({ ...blankItem(), ...it }));
  function supplierFrom(name) { return name.replace(/\.[^.]+$/, "").replace(/[_\-]+/g, " ").replace(/\b(quotation|quote|offer|proposal|عرض سعر)\b/ig, "").replace(/\s+/g, " ").trim().slice(0, 60); }

  /* Each file becomes its own supplier quote, unless it's added to one that exists. */
  async function addFiles(files, quoteId) {
    const job = S.job; if (!job) return;
    for (const file of files) {
      if (file.size > MAX_FILE) { toast(`${file.name} is over 15 MB.`); continue; }
      if (/\.xls$/i.test(file.name)) { toast("Old .xls files can't be read. Save it as .xlsx and upload again."); continue; }
      S.busy = `Reading ${file.name}…`; render();
      let read = { items: [], statedTotal: null, statedSubtotal: null }, path = null;
      try { read = await readFile(file); } catch (e) { console.error(e); }
      try { path = await uploadFile(job.id, file); } catch (e) { failed(e, `Couldn't upload ${file.name}.`); }
      S.busy = "";
      if (S.job !== job) return;
      let q = job.quotes.find(x => x.id === quoteId);
      if (!q) { q = blankQuote(); q.supplier = supplierFrom(file.name); job.quotes.push(q); }
      if (path) q.files.push({ path, name: file.name, size: file.size });
      const current = q.items.filter(i => i.desc || Number(i.cost));
      if (!current.length) { if (read.items.length || !q.items.length) { q.items = withIds(read.items); q.statedTotal = read.statedTotal; q.statedSubtotal = read.statedSubtotal; } }
      else if (read.items.length && confirm(`Replace the ${current.length} line${current.length === 1 ? "" : "s"} from ${q.supplier || "this supplier"} with the ${read.items.length} read from ${file.name}?\n\nYour section name and margins are kept. Cancel keeps the old lines and only attaches the file.`)) {
        const merged = Q.mergeRevision(current, withIds(read.items));
        q.items = merged.items; q.statedTotal = read.statedTotal; q.statedSubtotal = read.statedSubtotal;
        toast(`Lines replaced.${merged.reset ? ` ${merged.reset} price${merged.reset === 1 ? "" : "s"} you typed no longer applied, so your margin is used there.` : ""}${job.billingDocId ? " Press “Update quote in Billing” to send the change." : ""}`);
      }
      if (!read.items.length) { if (!q.items.length) q.items = [blankItem()]; toast(current.length ? `${file.name} is attached, but no lines could be read from it, so the old lines are unchanged.` : `${file.name} is attached, but no lines could be read from it. Type them in, or use “Paste lines”.`); }
      touch();
    }
    render();
  }

  /* ---------- jobs ---------- */
  function newJob() {
    const now = new Date().toISOString();
    S.job = { id: uid(), name: "", clientId: "", client: { company: "", contact: "", email: "", phone: "", vat: "", cr: "", address: "" }, event: { name: "", venue: "", dates: "" },
      currency: S.settings.currency || "SAR", margin: { mode: "markup", value: 20 }, rounding: 0, zakatPct: 2.5, vatRate: Number(S.settings.vatRate) || 15, lumpSum: false,
      quotes: [], extras: [], billingDocId: "", billingNumber: "", createdAt: now, updatedAt: now };
    render(); window.scrollTo(0, 0); touch();
  }
  function openJob(id) { const j = S.jobs.get(id); if (!j) return; S.job = clone(j); render(); window.scrollTo(0, 0); }
  async function home() { await flush(); S.job = null; render(); window.scrollTo(0, 0); }
  async function deleteJob() {
    const job = S.job;
    if (!confirm("Delete this job and its uploaded supplier quotes? A quote already sent to Billing stays there. This can't be undone.")) return;
    clearTimeout(S.timer); S.dirty = false;
    await S.saving;
    if (DEMO) { S.jobs.delete(job.id); const st = demoStore(); st.jobs = [...S.jobs.values()]; demoSave(st); }
    else {
      const { error } = await S.sb.from(TABLE).delete().match({ coll: "jobs", id: job.id });
      if (error) return failed(error, "Couldn't delete.");
      S.jobs.delete(job.id);
      await removeFiles(job.quotes.flatMap(q => q.files.map(f => f.path)));
    }
    S.job = null; render();
  }

  /* ---------- screens ---------- */
  function render() {
    if (!S.job) return renderList();
    renderJob();
  }
  function renderList() {
    const jobs = [...S.jobs.values()].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    const rows = jobs.map(j => {
      const t = Q.compute(j);
      return `<button class="row" data-act="open" data-id="${esc(j.id)}">
        <span class="r-main"><b>${esc(j.name || j.event.name || "Untitled job")}</b><span>${esc(j.client.company || "No client yet")} · ${j.quotes.length} supplier quote${j.quotes.length === 1 ? "" : "s"} · ${esc(fmtDate(j.updatedAt))}</span></span>
        <span class="r-date">${esc(j.billingNumber || "Not in Billing")}</span>
        <span class="r-date">Profit ${money(t.profit)}</span>
        <span class="r-amt">${esc(j.currency)} ${money(t.total)}</span></button>`;
    }).join("");
    $("#main").innerHTML = `<section class="vhead"><div><p class="label">Supplier quotes → your price</p><h1 class="disp">Quote builder<span style="color:var(--ember)">.</span></h1></div>
      <div class="vhead-act"><button class="btn ember" data-act="new">New job</button></div></section>
      ${jobs.length ? `<div class="list">${rows}</div>` : `<div class="empty"><h2 class="disp">Start with a <span class="outline">supplier quote</span></h2><p>Make a job, upload the quotes you received, choose your margin and extras, then send the client quote to Billing.</p></div>`}`;
  }

  const fld = (label, path, val, o = {}) => `<label class="fld ${o.cls || ""}"><span class="fl">${label}</span><input data-f="${path}" ${o.num ? 'data-num inputmode="decimal"' : ""} type="${o.type || "text"}" value="${esc(val ?? "")}" placeholder="${esc(o.ph || "")}" ${o.list ? `list="${o.list}"` : ""}></label>`;
  const sel = (label, path, val, opts, o = {}) => `<label class="fld"><span class="fl">${label}</span><select data-f="${path}" ${o.num ? "data-num" : ""}>${opts.map(([v, t]) => `<option value="${esc(v)}" ${String(v) === String(val) ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;
  const cell = (path, val, label, o = {}) => `<input class="${o.num ? "n" : ""} ${o.own && val !== "" && val != null ? "own" : ""}" data-f="${path}" ${o.num ? 'data-num inputmode="decimal"' : ""} value="${esc(val ?? "")}" placeholder="${esc(o.ph ?? "")}" ${o.list ? `list="${o.list}"` : ""} ${o.id ? `data-ph="${o.id}"` : ""} aria-label="${esc(label)}">`;

  function quoteCard(q, qi, t) {
    const job = S.job, p = `quotes.${qi}`, foreign = q.currency !== job.currency;
    const lines = q.items.map((it, ii) => `<div class="ln">
      <div class="d">${cell(`${p}.items.${ii}.desc`, it.desc, "Item", { ph: "Item" })}${cell(`${p}.items.${ii}.detail`, it.detail, "Detail", { ph: "Detail (optional)" })}</div>
      ${cell(`${p}.items.${ii}.qty`, it.qty, "Quantity", { num: true })}${cell(`${p}.items.${ii}.unit`, it.unit, "Unit", { list: "units" })}${cell(`${p}.items.${ii}.days`, it.days, "Days", { num: true, ph: "1" })}
      ${cell(`${p}.items.${ii}.cost`, it.cost, "Supplier unit price", { num: true })}
      ${cell(`${p}.items.${ii}.margin`, it.margin, "Margin % for this line", { num: true, own: true, id: `m-${qi}-${ii}` })}
      ${cell(`${p}.items.${ii}.price`, it.price, "Your unit price", { num: true, own: true, id: `p-${qi}-${ii}` })}
      <div class="amt" data-out="s-${qi}-${ii}"></div>
      <button class="x" data-act="del-item" data-q="${qi}" data-i="${ii}" aria-label="Remove line">×</button></div>`).join("");
    return `<section class="card" data-quote="${esc(q.id)}">
      <div class="card-h"><h2>Supplier quote ${qi + 1}</h2><div class="acts">
        <button class="btn sm" data-act="attach" data-q="${q.id}">Attach or revise</button><button class="btn sm" data-act="paste" data-q="${q.id}">Paste lines</button>
        <button class="btn sm quiet danger" data-act="del-quote" data-q="${qi}">Remove quote</button></div></div>
      ${q.files.length ? `<div class="files">${q.files.map(f => `<button class="file" data-act="file" data-path="${esc(f.path)}">${esc(f.name)} ↗</button>`).join("")}</div>` : ""}
      <div class="grid4">${fld("Supplier (private)", `${p}.supplier`, q.supplier)}${fld("Their quote no.", `${p}.ref`, q.ref)}
        ${fld("Section name on your quote", `${p}.title`, q.title, { list: "secnames" })}${fld("Margin % for this quote", `${p}.margin`, q.margin, { num: true, ph: String(job.margin.value) })}
        ${sel("Their currency", `${p}.currency`, q.currency, CURRENCIES.map(c => [c, c]))}
        ${foreign ? fld(`1 ${esc(q.currency)} = ? ${esc(job.currency)}`, `${p}.fx`, q.fx, { num: true }) : ""}
        ${fld("Their discount %", `${p}.discountPct`, q.discountPct, { num: true })}
        <label class="ck" style="align-self:end;min-height:38px"><input type="checkbox" data-f="${p}.vatIncluded" ${q.vatIncluded ? "checked" : ""}>Their prices include VAT</label></div>
      ${foreign && !q.fx ? `<p class="check warn">Enter the exchange rate, or these lines count as zero.</p>` : ""}
      <div data-out="check-${qi}"></div>
      <div class="tbl"><div class="ln"><span class="h">Item</span><span class="h r">Qty</span><span class="h">Unit</span><span class="h r">Days</span><span class="h r">Their price (${esc(q.currency)})</span><span class="h r">Margin %</span><span class="h r">Your price (${esc(job.currency)})</span><span class="h r">Your amount</span><span></span></div>${lines}</div>
      <div class="acts"><button class="btn sm" data-act="add-item" data-q="${qi}">Add line</button></div>
      <div class="subt" data-out="sub-${qi}"></div></section>`;
  }
  function extrasCard() {
    const job = S.job;
    const lines = job.extras.map((x, i) => {
      const p = `extras.${i}`, pct = x.kind === "percent";
      return `<div class="ln x-ln">
        <div class="d">${cell(`${p}.desc`, x.desc, "Extra", { ph: pct ? "e.g. Management fee" : "e.g. Site visit" })}${cell(`${p}.detail`, x.detail, "Detail", { ph: "Detail (optional)" })}</div>
        ${cell(`${p}.section`, x.section, "Section on your quote", { list: "secnames", ph: "Management & Services" })}
        ${pct ? `<span></span><span></span><span></span><span></span><label class="d"><span class="h r">% of the quote</span>${cell(`${p}.pct`, x.pct, "Percent", { num: true })}</label>`
          : `${cell(`${p}.qty`, x.qty, "Quantity", { num: true })}${cell(`${p}.unit`, x.unit, "Unit", { list: "units" })}${cell(`${p}.days`, x.days, "Days", { num: true, ph: "1" })}
          ${cell(`${p}.cost`, x.cost, "Your cost per unit", { num: true })}${cell(`${p}.price`, x.price, "Price to client per unit", { num: true, own: true, id: `xp-${i}` })}`}
        <div class="amt" data-out="x-${i}"></div>
        <button class="x" data-act="del-extra" data-i="${i}" aria-label="Remove extra">×</button></div>`;
    }).join("");
    return `<section class="card"><div class="card-h"><h2>Extras</h2><div class="acts">
        <button class="btn sm" data-act="extra" data-kind="fee">Management fee %</button><button class="btn sm" data-act="extra" data-kind="cont">Contingency %</button>
        <button class="btn sm" data-act="extra" data-kind="transport">Transport</button><button class="btn sm" data-act="extra" data-kind="crew">Crew</button><button class="btn sm ember" data-act="extra" data-kind="own">Add your own</button></div></div>
      ${job.extras.length ? `<div class="tbl"><div class="ln x-ln"><span class="h">Extra</span><span class="h">Section</span><span class="h r">Qty</span><span class="h">Unit</span><span class="h r">Days</span><span class="h r">Your cost</span><span class="h r">Client price</span><span class="h r">Amount</span><span></span></div>${lines}</div>
        <p class="hint">Leave “Client price” empty to add your margin to the cost.</p>` : `<p class="hint">Anything you add on top of the supplier quotes: fees, transport, your own crew or equipment.</p>`}</section>`;
  }

  function renderJob() {
    const job = S.job, t = Q.compute(job), y = window.scrollY;
    const clients = S.clients.map(c => `<option value="${esc(c.id)}" ${c.id === job.clientId ? "selected" : ""}>${esc(c.company || c.contact)}</option>`).join("");
    $("#main").innerHTML = `<div class="ed-bar">
        <button class="btn sm quiet" data-act="home">← Jobs</button><h1 class="disp" data-out="title"></h1><span class="sp"></span>
        <span class="save-state" id="saveState">${S.dirty ? "Editing" : "Saved"}</span>
        <button class="btn sm danger" data-act="del-job">Delete</button></div>
      <div class="layout"><div class="stack">
        <section class="card"><div class="card-h"><h2>Job</h2>${clients ? `<select data-act="client" aria-label="Choose saved client" style="width:auto;height:30px;padding:0 8px;font-size:12.5px"><option value="">Choose a Billing client…</option>${clients}</select>` : ""}</div>
          <div class="grid2">${fld("Job name", "name", job.name, { ph: "e.g. Product launch" })}${fld("Client company", "client.company", job.client.company)}
          ${fld("Event / project", "event.name", job.event.name)}${fld("Contact person", "client.contact", job.client.contact)}
          ${fld("Venue", "event.venue", job.event.venue)}${fld("Event dates", "event.dates", job.event.dates)}</div></section>
        <section class="card"><div class="card-h"><h2>Your margin</h2></div>
          <div class="grid4">${sel("Work it out as", "margin.mode", job.margin.mode, [["markup", "Markup on cost"], ["margin", "Margin on price"]])}
            ${fld("Percent", "margin.value", job.margin.value, { num: true })}
            ${sel("Round unit prices up to", "rounding", job.rounding, [[0, "Don't round"], [1, "1"], [5, "5"], [10, "10"], [50, "50"], [100, "100"]], { num: true })}
            ${sel("Quote currency", "currency", job.currency, CURRENCIES.map(c => [c, c]))}
            ${fld("Zakat, % of profit (hidden)", "zakatPct", job.zakatPct, { num: true })}</div>
          <p class="hint" data-out="example"></p></section>
        <div class="drop" id="drop"><b>${S.busy ? esc(S.busy) : "Upload the quotes you received"}</b>
          <p>Drop PDF or Excel files here. Each file becomes a supplier quote. Photos and scans are attached, but you type their lines.</p>
          <div class="acts"><button class="btn ember" data-act="upload" ${S.busy ? "disabled" : ""}>Choose files</button><button class="btn" data-act="add-quote">Type one in</button></div></div>
        ${job.quotes.map((q, i) => quoteCard(q, i, t)).join("")}
        ${extrasCard()}
      </div>
      <aside class="side"><section class="card"><div class="card-h"><h2>Summary</h2><span class="label">${esc(job.currency)}</span></div>
        <div class="sum" data-out="sum"></div>
        ${fld("VAT %", "vatRate", job.vatRate, { num: true })}
        <label class="ck"><input type="checkbox" data-f="lumpSum" ${job.lumpSum ? "checked" : ""}>Client sees one price per section</label>
        <button class="btn ember" data-act="send" style="justify-content:center">${job.billingDocId ? "Update quote in Billing" : "Create quote in Billing"}</button>
        ${job.billingDocId ? `<a class="btn" style="justify-content:center;text-decoration:none;color:inherit" href="../billing/#doc=${encodeURIComponent(job.billingDocId)}">Open ${esc(job.billingNumber)}</a>` : ""}
        <p class="hint">Your client never sees supplier names, their prices, your margin or Zakat.</p></section></aside></div>
      <datalist id="secnames">${["Creative & Design", "Production", "Staging & Structures", "Rigging", "Lighting", "Audio", "Video & LED", "Power & Distribution", "Set & Scenic", "Special Effects", "Crew & Labour", "Transport & Logistics", "Management & Services"].map(n => `<option value="${esc(n)}">`).join("")}</datalist>
      <datalist id="units">${["pc", "set", "lot", "day", "hr", "sqm", "m", "crew", "trip", "show"].map(n => `<option value="${n}">`).join("")}</datalist>`;
    refresh();
    window.scrollTo(0, y);
  }

  /* Update the worked-out figures without redrawing the fields being typed in. */
  function refresh() {
    const job = S.job, t = Q.compute(job);
    const out = (k, html) => { const n = $(`[data-out="${k}"]`); if (n) n.innerHTML = html; };
    const ph = (k, v) => { const n = $(`[data-ph="${k}"]`); if (n) n.placeholder = v; };
    out("title", esc(job.name || job.event.name || "New job"));
    job.quotes.forEach((q, qi) => {
      q.items.forEach((it, ii) => {
        const l = t.quotes[qi].lines[ii];
        out(`s-${qi}-${ii}`, money(l.sell));
        /* With your own price typed in, show the margin it really gives. */
        const own = it.price !== "" && it.price != null, cost = l.cost, sell = l.sell;
        const real = job.margin.mode === "margin" ? (sell ? (sell - cost) / sell * 100 : 0) : (cost ? (sell - cost) / cost * 100 : 0);
        ph(`m-${qi}-${ii}`, String(Math.round((own ? real : (q.margin === "" ? Number(job.margin.value) || 0 : q.margin)) * 10) / 10));
        ph(`p-${qi}-${ii}`, String(l.unitPrice));
      });
      out(`sub-${qi}`, `<span>Your cost ${money(t.quotes[qi].cost)}</span><span>${t.zakat ? "Profit before Zakat" : "Profit"} ${money(t.quotes[qi].sell - t.quotes[qi].cost)}</span><b>Client pays ${money(t.quotes[qi].sell)}</b>`);
      out(`check-${qi}`, checkHtml(q));
    });
    job.extras.forEach((x, i) => { out(`x-${i}`, money(t.extras[i].sell)); if (x.kind !== "percent") ph(`xp-${i}`, String(t.extras[i].unitPrice)); });
    const v = Number(job.margin.value) || 0, ex = Q.sellFromCost(1000, job.margin.mode, v), zk = Q.round2(Math.max(0, ex - 1000) * (Number(job.zakatPct) || 0) / 100);
    out("example", job.margin.mode === "margin" && v >= 100 ? "A margin on price has to be under 100%." : `A cost of 1,000.00 is priced at ${money(ex + zk)}: ${money(ex - 1000)} profit${zk ? ` plus ${money(zk)} Zakat` : ""}. A margin typed on a quote or a line replaces this one.`);
    out("sum", `<div><span class="muted">Your cost</span><span>${money(t.cost)}</span></div>
      ${t.zakat ? `<div><span class="muted">Zakat (hidden)</span><span>${money(t.zakat)}</span></div>` : ""}
      <div class="${t.profit < 0 ? "loss" : "profit"}"><span>Profit</span><span>${money(t.profit)}</span></div>
      <div class="muted"><span>Margin · markup</span><span>${t.marginPct}% · ${t.markupPct}%</span></div>
      <div><span>Price before VAT</span><span>${money(t.sell)}</span></div>
      <div><span>VAT ${Number(job.vatRate) || 0}%</span><span>${money(t.vat)}</span></div>
      <div class="big"><span class="label" style="color:var(--fg)">Client total</span><b class="d">${money(t.total)}</b></div>`);
  }
  /* Do the lines read add up to what the supplier wrote? */
  function checkHtml(q) {
    const sum = Q.round2(q.items.reduce((a, it) => a + (Number(it.cost) || 0) * (Number(it.qty) || 0) * (it.days === "" || it.days == null ? 1 : Number(it.days) || 0), 0));
    const stated = [q.statedSubtotal, q.statedTotal].filter(n => n != null);
    if (!stated.length) return q.files.length && q.items.some(i => i.cost) ? `<p class="check warn">Check these lines against the file. They add up to ${esc(q.currency)} ${money(sum)} in the supplier's prices.</p>` : "";
    const near = n => Math.abs(n - sum) <= Math.max(1, n * 0.001);
    const hit = stated.find(n => near(n) || near(n / 1.15));
    if (hit != null) return `<p class="check ok">Lines add up to ${esc(q.currency)} ${money(sum)}, which matches the supplier's total${near(hit) ? "" : " before VAT"}. Still check the descriptions.</p>`;
    return `<p class="check warn">Lines add up to ${esc(q.currency)} ${money(sum)}, but the supplier's quote says ${money(stated[0])}. Check for a missed or misread line, or a discount.</p>`;
  }

  /* ---------- send to Billing ---------- */
  async function billingDocs() {
    if (DEMO) return demoStore().docs;
    const docs = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await S.sb.from("records").select("id,data").eq("coll", "docs").order("id").range(from, from + 999);
      if (error) throw error;
      docs.push(...data.map(r => ({ ...r.data, id: r.id })));
      if (data.length < 1000) return docs;
    }
  }
  function nextNumber(docs) {
    const base = `${S.settings.quotePrefix || "BC-Q"}-${todayISO().slice(0, 4)}-`;
    const max = docs.reduce((m, d) => (d.number || "").startsWith(base) ? Math.max(m, parseInt(d.number.slice(base.length), 10) || 0) : m, 0);
    return base + String(max + 1).padStart(3, "0");
  }
  async function send() {
    const job = S.job, t = Q.compute(job);
    if (!job.client.company.trim() && !job.client.contact.trim()) return toast("Add the client first.");
    if (job.quotes.some(q => q.currency !== job.currency && !Number(q.fx))) return toast("Add the missing exchange rate first.");
    if (job.margin.mode === "margin" && Number(job.margin.value) >= 100) return toast("A margin on price has to be under 100%.");
    const sections = Q.billingSections(job, uid);
    if (!sections.length || !t.sell) return toast("There's nothing priced to quote yet.");
    if (t.profit < 0 && !confirm("This quote is priced below your cost. Send it to Billing anyway?")) return;
    const btn = $('[data-act="send"]'); btn.disabled = true;
    try {
      await flush();
      const docs = await billingDocs();
      const prev = docs.find(d => d.id === job.billingDocId);
      let update = prev && prev.type === "quote" && (prev.status || "draft") === "draft";
      if (prev && !update && !confirm(`${prev.number} has already been ${prev.status}. Create a new quote and leave that one as it is?`)) return;
      if (update && !confirm(`Replace the client, event and line items on draft ${prev.number} with these? Changes made to its lines in Billing will be overwritten.`)) return;
      const s = S.settings, today = todayISO(), now = new Date().toISOString();
      const base = update ? prev : {
        id: uid(), type: "quote", number: nextNumber(docs), status: "draft", kind: "", issueDate: today, validUntil: addDays(today, s.validityDays), dueDate: "", supplyDate: "",
        issueTime: new Date().toTimeString().slice(0, 5), summary: "", discount: { type: "pct", value: 0 }, amountPaid: 0,
        paymentTerms: s.quotePaymentTerms, terms: s.quoteTerms, notes: "", fromQuote: "", createdAt: now
      };
      const doc = { ...base, clientId: job.clientId, client: { ...job.client }, event: { po: "", ...(base.event || {}), ...job.event, name: job.event.name || job.name },
        sections, vatRate: Number(job.vatRate) || 0, currency: job.currency, subtotalOverride: "",
        showRate: !job.lumpSum, showAmount: !job.lumpSum, showSecTotals: true, updatedAt: now };
      doc.total = Q.round2(t.total - Q.round2((doc.discount.type === "amt" ? Number(doc.discount.value) || 0 : t.sell * (Number(doc.discount.value) || 0) / 100) * (1 + doc.vatRate / 100)));
      const id = doc.id, body = { ...doc }; delete body.id;
      if (DEMO) { const st = demoStore(); st.docs = [...st.docs.filter(d => d.id !== id), doc]; demoSave(st); }
      else {
        const table = S.sb.from("records");
        const { error } = update ? await table.update({ data: body }).match({ coll: "docs", id }) : await table.insert({ coll: "docs", id, data: body });
        if (error) throw error;
      }
      job.billingDocId = id; job.billingNumber = doc.number; touch(); await flush();
      render();
      toast(`${doc.number} is ${update ? "updated" : "saved as a draft"} in Billing.`);
    } catch (e) { failed(e, "Couldn't send it to Billing."); }
    finally { if (btn.isConnected) btn.disabled = false; }
  }

  /* ---------- paste lines ---------- */
  function pasteBox(quoteId) {
    const m = $("#modal");
    m.innerHTML = `<div class="modal-in" role="dialog" aria-modal="true" aria-labelledby="pasteH"><h2 class="disp" id="pasteH">Paste lines</h2>
      <p>One line per item, such as “LED screen 3.9mm  40  150  6000” (item, quantity, unit price, total), or cells copied from a spreadsheet with their headings.</p>
      <textarea id="pasteText" rows="10" aria-label="Lines to add"></textarea>
      <div class="modal-act"><button class="btn" data-act="close">Cancel</button><button class="btn ember" data-act="paste-add" data-q="${quoteId}">Add lines</button></div></div>`;
    m.hidden = false; $("#pasteText").focus();
  }

  /* ---------- events ---------- */
  function setPath(obj, path, val) { const k = path.split("."); let o = obj; for (let i = 0; i < k.length - 1; i++) o = o[k[i]]; o[k[k.length - 1]] = val; }
  function onField(t) {
    const path = t.dataset.f; if (!path || !S.job) return;
    let v = t.type === "checkbox" ? t.checked : t.value;
    if (t.hasAttribute("data-num")) { v = v.trim() === "" ? "" : Number(v.replace(/,/g, "")); if (Number.isNaN(v)) return; }
    setPath(S.job, path, v);
    const m = path.match(/^quotes\.(\d+)\.currency$/);
    if (m) S.job.quotes[m[1]].fx = v === S.job.currency ? 1 : fxGuess(v, S.job.currency);
    if (path === "currency") S.job.quotes.forEach(q => q.fx = q.currency === v ? 1 : fxGuess(q.currency, v));
    touch();
    if (m || path === "currency" || /^margin\.|^quotes\.\d+\.margin$/.test(path)) renderJob(); else refresh();
    /* A typed price or margin is marked, so it's clear it replaces the default. */
    if (/\.(price|margin)$/.test(path) && t.isConnected) t.classList.toggle("own", v !== "");
  }
  document.addEventListener("input", e => { if (e.target.matches("input[data-f]:not([type=checkbox])") && !/^quotes\.\d+\.margin$|^margin\./.test(e.target.dataset.f)) onField(e.target); });
  document.addEventListener("change", e => {
    const t = e.target;
    if (t.id === "picker") { const files = [...t.files], q = t.dataset.q; t.value = ""; addFiles(files, q); return; }
    if (t.dataset.act === "client") {
      const c = S.clients.find(x => x.id === t.value); if (!c) return;
      S.job.clientId = c.id; Object.keys(S.job.client).forEach(k => S.job.client[k] = c[k] || "");
      touch(); renderJob(); return;
    }
    if (t.matches("select[data-f], input[type=checkbox][data-f]") || /^quotes\.\d+\.margin$|^margin\./.test(t.dataset.f || "")) onField(t);
  });
  document.addEventListener("click", e => {
    const b = e.target.closest("[data-act]"); if (!b || b.tagName === "SELECT") return;
    const a = b.dataset.act, job = S.job;
    if (a === "new") return newJob();
    if (a === "open") return openJob(b.dataset.id);
    if (a === "home") return void home();
    if (a === "close") { $("#modal").hidden = true; return; }
    if (!job) return;
    if (a === "upload" || a === "attach") { const p = $("#picker"); p.dataset.q = b.dataset.q || ""; p.click(); return; }
    if (a === "file") return void openFile(b.dataset.path);
    if (a === "paste") return pasteBox(b.dataset.q);
    if (a === "send") return void send();
    if (a === "del-job") return void deleteJob();
    if (a === "paste-add") {
      const q = job.quotes.find(x => x.id === b.dataset.q), read = Q.readQuote(Q.textRows($("#pasteText").value));
      if (!read.items.length) return toast("No priced lines found. Put a quantity or price at the end of each line.");
      q.items = [...q.items.filter(i => i.desc || i.cost), ...withIds(read.items)];
      if (read.statedTotal != null) q.statedTotal = read.statedTotal;
      $("#modal").hidden = true;
    }
    else if (a === "add-quote") { const q = blankQuote(); q.items = [blankItem()]; job.quotes.push(q); }
    else if (a === "del-quote") {
      const q = job.quotes[b.dataset.q];
      if (!confirm(`Remove this supplier quote${q.files.length ? " and its file" : ""}?`)) return;
      job.quotes.splice(b.dataset.q, 1); removeFiles(q.files.map(f => f.path));
    }
    else if (a === "add-item") job.quotes[b.dataset.q].items.push(blankItem());
    else if (a === "del-item") job.quotes[b.dataset.q].items.splice(b.dataset.i, 1);
    else if (a === "del-extra") job.extras.splice(b.dataset.i, 1);
    else if (a === "extra") {
      const x = { id: uid(), kind: "fixed", desc: "", detail: "", section: "Management & Services", qty: 1, unit: "lot", days: "", cost: 0, price: "", pct: 0 };
      const k = b.dataset.kind;
      if (k === "fee") Object.assign(x, { kind: "percent", desc: "Management fee", pct: 10 });
      if (k === "cont") Object.assign(x, { kind: "percent", desc: "Contingency", pct: 5 });
      if (k === "transport") Object.assign(x, { desc: "Transport & logistics", section: "Transport & Logistics", unit: "trip" });
      if (k === "crew") Object.assign(x, { desc: "Crew", section: "Crew & Labour", unit: "crew" });
      job.extras.push(x);
    }
    else return;
    touch(); renderJob();
  });
  ["dragover", "drop", "dragleave"].forEach(type => document.addEventListener(type, e => {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes("Files")) return;
    e.preventDefault();
    const zone = $("#drop"); if (!zone) return;
    zone.classList.toggle("over", type === "dragover");
    if (type === "drop" && !S.busy) addFiles([...e.dataTransfer.files], e.target.closest?.("[data-quote]")?.dataset.quote);
  }));
  document.addEventListener("keydown", e => { if (e.key === "Escape") $("#modal").hidden = true; });
  window.addEventListener("beforeunload", e => { if (S.dirty || S.busy) { flush(); e.preventDefault(); e.returnValue = ""; } });

  /* ---------- start ---------- */
  async function start() {
    $("#brandLogo").innerHTML = BCPortal.logoSvg("line");
    if (DEMO) {
      $("#modeNote").textContent = "Demo · kept in this browser only";
      $("#signOut").hidden = true;
      demoStore().jobs.forEach(j => S.jobs.set(j.id, j));
      return render();
    }
    const sb = BCPortal.client();
    if (!sb) { $("#main").innerHTML = "<p>The portal isn't connected to its database yet.</p>"; return; }
    S.sb = sb;
    const { data: { session } } = await sb.auth.getSession();
    if (!session) return location.replace("../?next=quoting");
    $("#signOut").onclick = async () => { await flush(); await sb.auth.signOut(); location.replace("../"); };
    const { data: allowed, error: accessError } = await sb.rpc("has_app", { p_app: "billing" });
    if (!accessError && allowed === false) return location.replace("../?noaccess=billing");
    sb.rpc("my_access").then(r => { if (!r.error) BCPortal.accessBanner(r.data); });
    $("#modeNote").textContent = BCPortal.displayName(session.user);
    const [jobs, billing] = await Promise.all([
      sb.from(TABLE).select("id,data").eq("coll", "jobs").limit(1000),
      sb.from("records").select("coll,id,data").in("coll", ["clients", "settings"]).limit(1000)
    ]);
    if (jobs.error || billing.error) { $("#main").innerHTML = "<p>Couldn't load your jobs. Reload the page to try again.</p>"; return; }
    jobs.data.forEach(r => S.jobs.set(r.id, { ...r.data, id: r.id }));
    S.clients = billing.data.filter(r => r.coll === "clients").map(r => ({ ...r.data, id: r.id })).sort((a, b) => (a.company || "").localeCompare(b.company || ""));
    const set = billing.data.find(r => r.coll === "settings" && r.id === "company");
    if (set) S.settings = { ...BILLING_DEFAULTS, ...set.data };
    render();
  }
  start();
})();
