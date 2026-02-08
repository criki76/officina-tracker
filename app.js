/* =========================================================
   Officina Tracker — app.js (frontend-only)
   - localStorage persistence
   - session timer: start/pause/resume
   - jobs linked to current session
   - close work session -> log to history
   - end day -> CSV export download
   ========================================================= */

/* =========================
   STORAGE
========================= */
const LS_KEY = "ot_state_v1";

/* =========================
   HELPERS
========================= */
function nowTs() {
    return Date.now();
}

function pad2(n) {
    return String(n).padStart(2, "0");
}

function msToHms(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return { h, m, sec };
}

function formatHM(ms) {
    const { h, m } = msToHms(ms);
    if (h <= 0) return `${m}m`;
    return `${h}h ${m}m`;
}

function formatHMS(ms) {
    const { h, m, sec } = msToHms(ms);
    return `${pad2(h)}:${pad2(m)}:${pad2(sec)}`;
}

function todayKey(d = new Date()) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function downloadTextFile(filename, text, mime = "text/csv") {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);

    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();

    URL.revokeObjectURL(url);
}

function closeAllSheets() {
    const ids = ["sheetActions", "sheetPdf", "sheetManual", "sheetCloseWork", "sheetEndDay"];
    ids.forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.checked = false;
    });
}

function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

async function extractTextFromPdf(file) {
    if (!window.pdfjsLib) {
        throw new Error("pdf.js non caricato: manca vendor/pdf.min.js in index.html");
    }

    // Worker locale (OBBLIGATORIO se sei offline / firewall)
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";

    const buf = await file.arrayBuffer();
    const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();

    return content.items
        .map((it) => (it && it.str ? it.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
}

function parseCartiglio(text) {
    const clean = String(text || "")
        .replace(/\s+/g, " ")
        .trim();

    /* =====================
       COMMESSA
    ===================== */
    let commessa = "";
    const commessaMatch = clean.match(/\b\d{5}[A-Z]\d{2}\b/);
    if (commessaMatch) commessa = commessaMatch[0];

    /* =====================
       PEZZI
    ===================== */
    let pezzi = null;

    // Pezzi 8
    let m = clean.match(/\bPezzi\b\s*(\d+)/i);
    if (m) pezzi = Number(m[1]);

    // 8 Pezzi
    if (!pezzi) {
        m = clean.match(/\b(\d+)\s+Pezzi\b/i);
        if (m) pezzi = Number(m[1]);
    }

    // numero vicino a Materiale
    if (!pezzi) {
        m = clean.match(/\b(\d+)\s+Fe/i);
        if (m) pezzi = Number(m[1]);
    }

    /* =====================
       DISEGNO
    ===================== */
    let disegno = "";

    // dopo la parola Disegno fino alla commessa
    m = clean.match(/Disegno\s+(.+?)\s+\d{5}[A-Z]\d{2}/i);
    if (m) disegno = m[1];

    // a volte e prima di Revisione
    if (!disegno) {
        m = clean.match(/Disegno\s+(.+?)\s+Revisione/i);
        if (m) disegno = m[1];
    }

    // pulizia cliente
    disegno = disegno.replace(/^Constructa\s+/i, "").trim();

    return {
        commessa,
        disegno,
        pezzi
    };
}

/* =========================
   STATE
========================= */
function defaultState() {
    return {
        dayKey: todayKey(),
        dayStartedAt: null,

        // Session timer
        isRunning: false,
        sessionStartedAt: null,
        sessionElapsedMs: 0,

        // Manual time today
        manualTodayMs: 0,
        sessionManualMs: 0,

        // Jobs linked to current session
        activeJobs: [], // [{ code, desc, pieces, source }]

        // History for today (sessions + manual entries)
        history: [], // [{ type, ts, durationMs, jobs:[{code, shareMs}], note? }]

        // Totals by job for today
        jobTotals: {}, // code: { desc, sessionMs, manualMs, status }

        pendingJobs: [] // [{ code, desc, pieces }]
    };
}

function loadState() {
    try {
        const raw = localStorage.getItem(LS_KEY);
        if (!raw) return defaultState();

        const st = JSON.parse(raw);
        const dk = todayKey();

        // Nuovo giorno: NON buttare via tutto.
        // Porta avanti solo le commesse "resume".
        if (st.dayKey !== dk) {
            const fresh = defaultState();
            fresh.dayKey = dk;
            fresh.dayStartedAt = null;

            const carry = {};
            const jt = st.jobTotals || {};

            Object.entries(jt).forEach(([code, j]) => {
                if (j && j.status === "resume" && code !== "NO_JOB") {
                    carry[code] = {
                        desc: j.desc || "",
                        pieces: j.pieces ?? null,
                        sessionMs: 0,
                        manualMs: 0,
                        status: "resume"
                    };
                }
            });

            fresh.jobTotals = carry;
            return fresh;
        }

        return st;
    } catch (err) {
        console.warn("State load error:", err);
        return defaultState();
    }
}

function saveState() {
    localStorage.setItem(LS_KEY, JSON.stringify(state));
}

const state = loadState();
let pendingClose = null;
// pendingClose = { durationMs, jobs:[{code, desc}] }

function collectPendingJobs() {
    const pending = [];

    Object.entries(state.jobTotals).forEach(([code, data]) => {
        // tieni solo commesse "in corso"
        if (data.status === "in_progress" && code !== "NO_JOB") {
            pending.push({
                code,
                desc: data.desc || "",
                pieces: null
            });
        }
    });

    return pending;
}

/* =========================
   CORE LOGIC
========================= */
function ensureDayStarted() {
    if (!state.dayStartedAt) {
        state.dayKey = todayKey();
        state.dayStartedAt = nowTs();

        state.isRunning = false;
        state.sessionStartedAt = null;
        state.sessionElapsedMs = 0;

        state.manualTodayMs = 0;
        state.sessionManualMs = 0;
        state.activeJobs = [];
        state.history = [];
        state.jobTotals = {};
    }
}

function startSessionIfNeeded() {
    if (!state.isRunning) {
        state.isRunning = true;
        state.sessionStartedAt = nowTs();
    }
}

function pauseSession() {
    if (!state.isRunning) return;

    const delta = nowTs() - state.sessionStartedAt;
    state.sessionElapsedMs += delta;

    state.isRunning = false;
    state.sessionStartedAt = null;
}

function resumeSession() {
    if (state.isRunning) return;

    state.isRunning = true;
    state.sessionStartedAt = nowTs();
}

function getCurrentSessionMs() {
    if (!state.dayStartedAt) return 0;

    if (!state.isRunning) return state.sessionElapsedMs;

    return state.sessionElapsedMs + (nowTs() - state.sessionStartedAt);
}

function addJobToActive(job) {
    const code = String(job.code || "").trim();
    if (!code) return;

    const exists = state.activeJobs.some((j) => j.code === code);
    if (!exists) state.activeJobs.push({...job, code });

    if (!state.jobTotals[code]) {
        state.jobTotals[code] = {
            desc: job.desc || "",
            sessionMs: 0,
            manualMs: 0,
            status: "in_progress"
        };
    } else if (job.desc && !state.jobTotals[code].desc) {
        state.jobTotals[code].desc = job.desc;
    }
}

function addManualTime(jobCode, durationMs, note = "") {
    ensureDayStarted();

    const code = String(jobCode || "NO_JOB").trim().toUpperCase();
    const ms = Math.max(0, Number(durationMs) || 0);
    if (ms <= 0) return;

    state.manualTodayMs += ms;

    // ✅ manuale della sessione corrente: lo contiamo solo se una sessione è “in corso” o già avviata
    const sessionIsActive = state.isRunning || state.sessionElapsedMs > 0 || state.activeJobs.length > 0;
    if (sessionIsActive) state.sessionManualMs += ms;

    if (!state.jobTotals[code]) {
        state.jobTotals[code] = { desc: "", sessionMs: 0, manualMs: 0, status: "in_progress" };
    }
    state.jobTotals[code].manualMs += ms;

    state.history.push({
        type: "manual",
        ts: nowTs(),
        durationMs: ms,
        jobs: [{ code, shareMs: ms }],
        note
    });
}

function closeWorkSession() {
    ensureDayStarted();

    const durationMs = getCurrentSessionMs();

    // Se il timer sta girando -> fermalo
    if (state.isRunning) pauseSession();

    // Nessun tempo? reset e basta
    if (durationMs <= 0) {
        state.sessionElapsedMs = 0;
        state.sessionStartedAt = null;
        state.isRunning = false;
        state.activeJobs = [];
        return;
    }

    // Se non c'e nessuna commessa -> crea una fittizia
    const jobs = state.activeJobs.length
        ? state.activeJobs
        : [{ code: "NO_JOB", desc: "Nessuna commessa" }];

    const perJobMs = Math.floor(durationMs / jobs.length);

    const shares = jobs.map((j, i) => {
        const shareMs =
            i === jobs.length - 1
                ? durationMs - perJobMs * (jobs.length - 1)
                : perJobMs;

        if (!state.jobTotals[j.code]) {
            state.jobTotals[j.code] = {
                desc: j.desc || "",
                sessionMs: 0,
                manualMs: 0,
                status: "in_progress"
            };
        }

        state.jobTotals[j.code].sessionMs += shareMs;
        state.jobTotals[j.code].status = "done";

        if (j.desc && !state.jobTotals[j.code].desc) {
            state.jobTotals[j.code].desc = j.desc;
        }

        return { code: j.code, shareMs };
    });

    // salva nello storico
    state.history.push({
        type: "session",
        ts: nowTs(),
        durationMs,
        jobs: shares
    });

    console.log("SESSIONE CHIUSA:");
    console.table(shares.map(s => ({
        commessa: s.code,
        minuti: Math.round(s.shareMs / 60000)
    })));

    // RESET pronto per nuovo piazzamento
    state.sessionElapsedMs = 0;
    state.sessionStartedAt = null;
    state.isRunning = false;
    state.activeJobs = [];

    // Reset PDF UI (opzionale ma consigliato)
    const pdfInput = document.getElementById("pdfInput");
    if (pdfInput) pdfInput.value = "";
    setText("pdfFileInfo", "Nessun PDF selezionato");
    setText("pvCode", "-");
    setText("pvPieces", "-");
    setText("pvDesc", "-");

    state.sessionManualMs = 0; // ✅ manuale sessione si azzera
    renderActiveJobs();
}

function openCloseWorkSheet() {
    ensureDayStarted();

    // calcola durata "congelata" da ripartire
    const durationMs = getCurrentSessionMs();

    // aggiorna KPI sheet closework
    setText("cwSession", formatHM(durationMs));
    setText("cwJobs", String(state.activeJobs?.length || 0));
    setText("cwManual", formatHM(state.manualTodayMs || 0));

    // se la sessione sta correndo, la mettiamo in pausa per non far scorrere il tempo mentre scegli
    if (state.isRunning) pauseSession();

    const jobs = (state.activeJobs || []).map((j) => ({
        code: j.code,
        desc: j.desc || ""
    }));

    pendingClose = { durationMs, jobs };

    renderCloseWorkSplitUI();
}

function renderCloseWorkSplitUI() {
    const splitBox = document.getElementById("cwSplitBox");
    const splitList = document.getElementById("cwSplitList");
    const noSplitNote = document.getElementById("cwNoSplitNote");
    const splitNote = document.getElementById("cwSplitNote");

    if (!splitBox || !splitList || !noSplitNote) return;

    const jobs = pendingClose?.jobs || [];
    const count = jobs.length;

    // 0 o 1 commessa: nessuna ripartizione
    if (count <= 1) {
        splitBox.classList.add("hidden");
        noSplitNote.classList.remove("hidden");
        return;
    }

    // 2+ commesse: mostra ripartizione
    splitBox.classList.remove("hidden");
    noSplitNote.classList.add("hidden");

    // default: divisione equa
    const base = Math.floor(100 / count);
    const perc = jobs.map((_, i) => (i === count - 1 ? 100 - base * (count - 1) : base));

    splitList.innerHTML = jobs
        .map((j, i) => {
            return `
        <div class="endRow" style="margin-top: 10px;">
          <div class="endRow__left">
            <div class="endRow__title"><span class="code">#${j.code}</span> — ${escapeHtml(j.desc || "(senza descrizione)")}</div>
            <div class="endRow__meta">Percentuale tempo sessione</div>
          </div>

          <div style="display:flex; align-items:center; gap:10px; min-width: 220px; justify-content:flex-end;">
            <input data-split="${i}" data-code="${j.code}" class="cwSplitRange" type="range" min="0" max="100" value="${perc[i]}" />
            <div style="width:90px; text-align:right;">
              <span id="distMeta_${j.code}">${perc[i]}% • ${formatHM(pctToMs(pendingClose?.durationMs || 0, perc[i]))}</span>
            </div>
          </div>
        </div>
      `;
        })
        .join("");

    // aggiorna nota
    if (splitNote) splitNote.textContent = "Totale: 100%";

    // aggancia eventi range con “somma a 100” (2 commesse: semplice, 3+: aggiusta l’ultima)
    const ranges = Array.from(document.querySelectorAll(".cwSplitRange"));
    ranges.forEach((r) => {
        r.addEventListener("input", () => {
            normalizeSplitTo100();
        });
    });

    // preset buttons (solo se esistono)
    const p5050 = document.getElementById("cwPreset5050");
    const p7030 = document.getElementById("cwPreset7030");
    const p8020 = document.getElementById("cwPreset8020");

    if (p5050) p5050.onclick = () => applyPreset([50, 50]);
    if (p7030) p7030.onclick = () => applyPreset([70, 30]);
    if (p8020) p8020.onclick = () => applyPreset([80, 20]);

    // normalizza subito
    normalizeSplitTo100();
}

function applyPreset(arr) {
    const ranges = Array.from(document.querySelectorAll(".cwSplitRange"));
    if (ranges.length < 2) return;

    // solo 2 commesse: applichiamo preset 2 valori
    if (ranges.length === 2) {
        ranges[0].value = String(arr[0]);
        ranges[1].value = String(arr[1]);
    }
    normalizeSplitTo100();
}

function pctToMs(totalMs, pct) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    return Math.round((totalMs * p) / 100);
}

function updateCloseWorkRowMeta(jobCode, pct, sessionMs) {
    const meta = document.getElementById(`distMeta_${jobCode}`);
    if (!meta) return;

    const ms = pctToMs(sessionMs, pct);
    meta.textContent = `${pct}% • ${formatHM(ms)}`;
}

function refreshAllCloseWorkMeta() {
    const jobs = pendingClose?.jobs || [];
    const sessionMs = pendingClose?.durationMs || 0;

    jobs.forEach((j) => {
        const range = document.querySelector(`.cwSplitRange[data-code="${j.code}"]`);
        const pct = range ? Number(range.value || 0) : 0;
        updateCloseWorkRowMeta(j.code, pct, sessionMs);
    });
}

function normalizeSplitTo100() {
    const ranges = Array.from(document.querySelectorAll(".cwSplitRange"));
    const splitNote = document.getElementById("cwSplitNote");

    if (ranges.length === 0) return;

    // leggi valori
    const vals = ranges.map((r) => Number(r.value || 0));

    // regola: fissiamo tutti, e aggiustiamo l’ultimo per arrivare a 100
    const sumExceptLast = vals.slice(0, -1).reduce((a, b) => a + b, 0);
    let last = 100 - sumExceptLast;
    if (last < 0) last = 0;
    if (last > 100) last = 100;

    ranges[ranges.length - 1].value = String(last);

    // totale reale
    const total = ranges.reduce((a, r) => a + Number(r.value || 0), 0);
    if (splitNote) splitNote.textContent = `Totale: ${total}%`;

    // aggiorna meta per riga
    refreshAllCloseWorkMeta();
}

function finalizeCloseWorkWithSplit() {
    ensureDayStarted();

    const durationMs = pendingClose?.durationMs || 0;
    const jobs = pendingClose?.jobs || [];

    if (durationMs <= 0) {
        // reset session
        state.sessionElapsedMs = 0;
        state.sessionStartedAt = null;
        state.isRunning = false;
        state.activeJobs = [];
        pendingClose = null;
        return;
    }

    let shares = [];

    if (jobs.length <= 1) {
        const one = jobs[0] || { code: "NO_JOB", desc: "Nessuna commessa" };
        shares = [{ code: one.code, shareMs: durationMs }];
    } else {
        // percentuali dai range
        const ranges = Array.from(document.querySelectorAll(".cwSplitRange"));
        const perc = ranges.map((r) => Math.max(0, Number(r.value || 0)));

        // fallback sicurezza: equa
        const sum = perc.reduce((a, b) => a + b, 0);
        const safePerc = sum === 100 ? perc : perc.map((_, i) => (i === perc.length - 1 ? 100 - Math.floor(100 / perc.length) * (perc.length - 1) : Math.floor(100 / perc.length)));

        // converti in ms (ultima riga corregge arrotondamenti)
        let allocated = 0;
        jobs.forEach((j, i) => {
            const p = safePerc[i] ?? 0;
            const ms = i === jobs.length - 1
                ? durationMs - allocated
                : Math.floor((durationMs * p) / 100);

            allocated += ms;

            shares.push({ code: j.code, shareMs: ms });

            if (!state.jobTotals[j.code]) {
                state.jobTotals[j.code] = { desc: j.desc || "", sessionMs: 0, manualMs: 0, status: "in_progress" };
            }
            state.jobTotals[j.code].sessionMs += ms;
            if (j.desc && !state.jobTotals[j.code].desc) state.jobTotals[j.code].desc = j.desc;

            // chiusura sessione -> badge "Completata" nello storico
            state.jobTotals[j.code].status = "done";
        });
    }

    state.history.push({
        type: "session",
        ts: nowTs(),
        durationMs,
        jobs: shares
    });

    // reset sessione per prossimo piazzamento
    state.sessionElapsedMs = 0;
    state.sessionStartedAt = null;
    state.isRunning = false;
    state.activeJobs = [];

    pendingClose = null;

    // Reset PDF UI (opzionale ma consigliato)
    const pdfInput = document.getElementById("pdfInput");
    if (pdfInput) pdfInput.value = "";
    setText("pdfFileInfo", "Nessun PDF selezionato");
    setText("pvCode", "-");
    setText("pvPieces", "-");
    setText("pvDesc", "-");
}

function buildCsvForDay() {
    const lines = [];
    lines.push(["date", "time", "type", "job_code", "job_desc", "minutes", "note"].join(";"));

    const dateStr = state.dayKey;

    state.history.forEach((row) => {
        const t = new Date(row.ts);
        const timeStr = `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`;

        row.jobs.forEach((j) => {
            const desc = state.jobTotals[j.code]?.desc || "";
            const minutes = Math.round(j.shareMs / 60000);
            const note = (row.note || "").replaceAll(";", ",");

            lines.push([dateStr, timeStr, row.type, j.code, desc, String(minutes), note].join(";"));
        });
    });

    return lines.join("\n");
}

/* =========================
   UI UPDATE
========================= */
function getJobStatusLabel(code) {
    // Se la sessione è in pausa, i badge “in corso” diventano “in pausa”
    const isActiveNow = state.activeJobs?.some((j) => j.code === code);

    if (isActiveNow) return state.isRunning ? "In corso" : "In pausa";

    const st = state.jobTotals?.[code]?.status || "resume";
    if (st === "done") return "Completata";
    return "Da riprendere";
}

function getJobStatusChipClass(label) {
    if (label === "In corso") return "chip chip--live";
    if (label === "In pausa") return "chip chip--pause";
    if (label === "Completata") return "chip chip--ok";
    return "chip";
}

function renderHistory() {
    const host = document.getElementById("historyList");
    if (!host) return;

    const totals = state.jobTotals || {};
    const codes = Object.keys(totals);

    // Ordina: attive sopra, poi per minuti desc
    codes.sort((a, b) => {
        const aActive = state.activeJobs?.some((j) => j.code === a) ? 1 : 0;
        const bActive = state.activeJobs?.some((j) => j.code === b) ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;

        const aMs = (totals[a].sessionMs || 0) + (totals[a].manualMs || 0);
        const bMs = (totals[b].sessionMs || 0) + (totals[b].manualMs || 0);
        return bMs - aMs;
    });

    if (codes.length === 0) {
        host.innerHTML = "";
        return;
    }

    host.innerHTML = codes
        .map((code) => {
            const row = totals[code];
            const desc = row.desc || "(senza descrizione)";
            const sessionMs = row.sessionMs || 0;
            const manualMs = row.manualMs || 0;
            const totalMs = sessionMs + manualMs;

            const label = getJobStatusLabel(code);
            const chipClass = getJobStatusChipClass(label);

            return `
      <div class="historyRow">
        <div class="historyLeft">
          <div class="historyCode code">#${escapeHtml(code)}</div>
          <div class="historyName">${escapeHtml(desc)}</div>
          <div class="historyMeta">Sessione: ${formatHM(sessionMs)} • Manuale: ${formatHM(manualMs)}</div>
        </div>
        <div class="historyCenter">
          <span class="${chipClass}">${label}</span>
        </div>
        <div class="historyRight">
          <div class="historyTotal">${formatHM(totalMs)}</div>
        </div>
      </div>
    `;
        })
        .join("");
}

function updateHeroStatusText() {
    const el = document.getElementById("heroStatusText");
    if (!el) return;

    const hasJobs = state.activeJobs && state.activeJobs.length > 0;

    // 🚨 PRIORITÀ ASSOLUTA
    if (!hasJobs) {
        el.textContent = "Collega una commessa per iniziare a registrare";
        return;
    }

    if (!state.isRunning) {
        el.textContent = "Timer fermo. Nessun tempo viene conteggiato";
        return;
    }

    el.textContent = "Il tempo viene registrato sulle commesse collegate";
}

function refreshUi() {
    const sessionMs = getCurrentSessionMs();
    const manualMs = state.manualTodayMs;
    const totalMs = sessionMs + manualMs;

    // These ids are optional: if missing, nothing breaks
    setText("kpiSession", formatHM(sessionMs));
    setText("kpiManual", formatHM(manualMs));
    setText("kpiTotal", formatHM(totalMs));
    setText("totalDayValue", formatHM(totalMs));
    setText("timerLive", formatHMS(sessionMs));

    // Sheet "Chiudi lavorazione" -> dati veri
    setText("cwSession", formatHM(sessionMs));
    setText("cwJobs", String(state.activeJobs.length));
    setText("cwManual", formatHM(state.manualTodayMs));

    // Update pause button label if you added these nodes/ids
    const pauseTitle = document.getElementById("pauseTitle");
    const pauseSub = document.getElementById("pauseSub");
    const pauseIcon = document.getElementById("pauseIcon");
    if (pauseTitle) pauseTitle.textContent = state.isRunning ? "Pausa" : "Riprendi";
    if (pauseSub) pauseSub.textContent = state.isRunning ? "Metti in pausa la sessione" : "Riprendi la sessione";
    if (pauseIcon) pauseIcon.textContent = state.isRunning ? "⏸" : "▶";

    // aggiorna badge stato
    document.querySelectorAll(".pill--live").forEach((el) => {
        if (state.isRunning) {
            el.textContent = "In corso";
            el.classList.remove("pill--pause");
        } else {
            el.textContent = "In pausa";
            el.classList.add("pill--pause");
        }
    });

    renderHistory();
    renderActiveJobs();
    updateHeroStatusText();

    // CNC state
    document.body.classList.toggle("is-running", state.isRunning);
    document.body.classList.toggle("is-idle", !state.isRunning);
    saveState();
}

function getSessionTodayMs() {
    // sessioni già chiuse (somma dei totali per commessa)
    let closed = 0;
    Object.values(state.jobTotals || {}).forEach((j) => {
        closed += j.sessionMs || 0;
    });

    // sessione attuale non ancora chiusa (se esiste)
    const current = getCurrentSessionMs();
    return closed + current;
}

function renderEndDaySheet() {
    // KPI top nello sheet
    const sessionMs = getSessionTodayMs();
    const manualMs = state.manualTodayMs || 0;
    const totalMs = sessionMs + manualMs;

    setText("edSession", formatHM(sessionMs));
    setText("edManual", formatHM(manualMs));
    setText("edTotal", formatHM(totalMs));

    const host = document.getElementById("endDayList");
    if (!host) return;

    const totals = state.jobTotals || {};
    const openJobs = Object.entries(totals)
        .filter(([code, j]) => code !== "NO_JOB" && j.status !== "done");

    if (openJobs.length === 0) {
        host.innerHTML = `<div class="note">Nessuna commessa aperta. Puoi esportare e chiudere.</div>`;
        return;
    }

    host.innerHTML = openJobs
        .map(([code, row], idx) => {
            const desc = row.desc || "(senza descrizione)";
            const sessionMs = row.sessionMs || 0;
            const manualMs = row.manualMs || 0;
            const totalMs = sessionMs + manualMs;

            // status attuale
            const st = row.status || "resume";
            const checkedResume = st === "resume" || st === "in_progress" ? "checked" : "";
            const checkedDone = st === "done" ? "checked" : "";

            const name = `endjob_${idx}`;

            return `
      <div class="endRow">
        <div class="endRow__left">
          <div class="endRow__title"><span class="code">#${escapeHtml(code)}</span> — ${escapeHtml(desc)}</div>
          <div class="endRow__meta">Oggi: ${formatHM(totalMs)} (Sessione: ${formatHM(sessionMs)} • Manuale: ${formatHM(manualMs)})</div>
        </div>

        <div class="segmented" role="group" aria-label="Stato commessa ${escapeHtml(code)}">
          <input id="ed_${idx}_a" name="${name}" type="radio" ${checkedResume} data-edcode="${escapeHtml(code)}" data-edval="resume" />
          <label for="ed_${idx}_a">Da riprendere</label>

          <input id="ed_${idx}_b" name="${name}" type="radio" ${checkedDone} data-edcode="${escapeHtml(code)}" data-edval="done" />
          <label for="ed_${idx}_b">Completata</label>
        </div>
      </div>
    `;
        })
        .join("");

    // salva scelte stato in tempo reale
    host.querySelectorAll('input[type="radio"][data-edcode]').forEach((r) => {
        r.addEventListener("change", () => {
            const code = r.getAttribute("data-edcode");
            const val = r.getAttribute("data-edval");
            if (!code || !val) return;

            if (!state.jobTotals[code]) return;
            state.jobTotals[code].status = val; // "done" oppure "resume"
            saveState();

            // aggiorna storico subito
            renderHistory();
            renderEndDaySheet();
        });
    });
}

function syncEndDaySelections() {
    const host = document.getElementById("endDayList");
    if (!host) return;

    const checked = host.querySelectorAll('input[type="radio"][data-edcode]:checked');
    checked.forEach((r) => {
        const code = r.getAttribute("data-edcode");
        const val = r.getAttribute("data-edval"); // "resume" | "done"
        if (!code || !val) return;
        if (!state.jobTotals[code]) return;
        state.jobTotals[code].status = val;
    });

    saveState();
}

function resetForNextDayKeepResumeJobs() {
    const carry = {};
    Object.entries(state.jobTotals || {}).forEach(([code, j]) => {
        if (j.status === "resume") {
            carry[code] = {
                desc: j.desc || "",
                pieces: j.pieces ?? null,
                sessionMs: 0,
                manualMs: 0,
                status: "resume"
            };
        }
    });

    state.dayKey = todayKey();
    state.dayStartedAt = null;

    state.isRunning = false;
    state.sessionStartedAt = null;
    state.sessionElapsedMs = 0;

    state.manualTodayMs = 0;
    state.sessionManualMs = 0;
    state.activeJobs = [];

    state.history = [];
    state.jobTotals = carry;
}

// mini helper per evitare HTML sporco
function escapeHtml(str) {
    return String(str || "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");
}

function renderActiveJobs() {
    const host = document.getElementById("activeJobsList");
    const countEl = document.getElementById("jobsCount");
    if (!host || !countEl) return;

    const jobs = state.activeJobs || [];
    const resumeJobs = Object.entries(state.jobTotals || {})
        .filter(([code, j]) => code !== "NO_JOB" && j && j.status === "resume")
        .map(([code, j]) => ({ code, desc: j.desc || "(senza descrizione)" }));

    // Il numerino in alto: conta solo quelle "collegate" alla sessione attiva
    countEl.textContent = String(jobs.length);

    // Se non hai commesse collegate ma hai "da riprendere", mostrale qui
    if (jobs.length === 0) {
        if (resumeJobs.length === 0) {
            host.innerHTML = `<div class="note">Nessuna commessa collegata. Aggiungi un PDF per iniziare.</div>`;
            return;
        }

        host.innerHTML = `
          <div class="note"><b>Da riprendere</b> (turno precedente)</div>
          ${resumeJobs.map(j => `
            <div class="job">
              <div class="job__left">
                <div class="job__code code">#${escapeHtml(j.code)}</div>
                <div class="job__name">${escapeHtml(j.desc)}</div>
              </div>
              <div class="job__right" style="display:flex; gap:8px; align-items:center;">
                <div class="pill">Da riprendere</div>
                <button class="btn btn--ghost btn--mini attachResume" data-code="${escapeHtml(j.code)}" data-desc="${escapeHtml(j.desc)}" type="button">Aggancia</button>
              </div>
            </div>
          `).join("")}
        `;
        return;
    }

    // Commesse attive
    host.innerHTML = jobs.map((j) => {
        const code = j.code || "";
        const desc = j.desc || "(senza descrizione)";
        const badge = state.isRunning ? "In corso" : "In pausa";
        const badgeClass = state.isRunning ? "pill pill--live" : "pill";

        return `
            <div class="job">
              <div class="job__left">
                <div class="job__code code">#${escapeHtml(code)}</div>
                <div class="job__name">${escapeHtml(desc)}</div>
              </div>
              <div class="job__right">
                <div class="${badgeClass}">${badge}</div>
              </div>
            </div>
        `;
    }).join("");
}

/* =========================
   EVENTS
========================= */
function bindEvents() {
    // START DAY (optional button id)
    const btnStartDay = document.getElementById("btnStartDay");
    if (btnStartDay) {
        btnStartDay.addEventListener("click", () => {
            const fresh = defaultState();
            fresh.dayKey = todayKey();
            fresh.dayStartedAt = nowTs();

            Object.keys(state).forEach((k) => delete state[k]);
            Object.assign(state, fresh);

            refreshUi();
            closeAllSheets();
        });
    }
    // PDF input
    const pdfInput = document.getElementById("pdfInput");
    const pdfInfo = document.getElementById("pdfFileInfo");

    // --- PREVIEW elements
    const pvCode = document.getElementById("pvCode");
    const pvPieces = document.getElementById("pvPieces");
    const pvDesc = document.getElementById("pvDesc");

    const editCode = document.getElementById("editCode");
    const editPieces = document.getElementById("editPieces");
    const editDesc = document.getElementById("editDesc");

    const btnEditPreview = document.getElementById("btnEditPreview");

    // preview state
    let previewIsEditing = false;
    let previewData = { commessa: "", disegno: "", pezzi: null };

    function setPreview(data) {
        previewData = {
            commessa: data.commessa || "",
            disegno: data.disegno || "",
            pezzi: (data.pezzi ?? null)
        };

        if (pvCode) pvCode.textContent = previewData.commessa || "-";
        if (pvPieces) pvPieces.textContent = (previewData.pezzi ?? "-");
        if (pvDesc) pvDesc.textContent = previewData.disegno || "-";

        // sync inputs too
        if (editCode) editCode.value = previewData.commessa || "";
        if (editPieces) editPieces.value = (previewData.pezzi ?? "");
        if (editDesc) editDesc.value = previewData.disegno || "";
    }

    async function updatePreviewFromSelectedPdf() {
        try {
            const f = pdfInput?.files?.[0];
            if (!f) return;

            const txt = await extractTextFromPdf(f);
            const data = parseCartiglio(txt);

            // qui togliamo "Constructa" dalla descrizione
            if (data.disegno) {
                data.disegno = data.disegno.replace(/\bConstructa\b/gi, "").replace(/\s+/g, " ").trim();
            }

            setPreview(data);
        } catch (err) {
            console.warn("Preview PDF errore:", err);
            setPreview({ commessa: "", disegno: "", pezzi: null });
        }
    }

    function setEditMode(on) {
        previewIsEditing = on;

        if (pvCode) pvCode.classList.toggle("hidden", on);
        if (pvPieces) pvPieces.classList.toggle("hidden", on);
        if (pvDesc) pvDesc.classList.toggle("hidden", on);

        if (editCode) editCode.classList.toggle("hidden", !on);
        if (editPieces) editPieces.classList.toggle("hidden", !on);
        if (editDesc) editDesc.classList.toggle("hidden", !on);

        if (btnEditPreview) btnEditPreview.textContent = on ? "Salva" : "Modifica";
    }

    const resetPdfPreview = () => {
        if (pdfInput) pdfInput.value = "";
        if (pdfInfo) pdfInfo.textContent = "Nessun PDF selezionato";
        setPreview({ commessa: "", disegno: "", pezzi: null });
        setEditMode(false);
    };

    if (pdfInput && pdfInfo) {
        const sheetPdf = document.getElementById("sheetPdf");
        if (sheetPdf) {
            sheetPdf.addEventListener("change", () => {
                if (!sheetPdf.checked) resetPdfPreview();
            });
        }

        // quando scegli file: aggiorna preview
        pdfInput.addEventListener("change", async () => {
            const f = pdfInput?.files?.[0];
            pdfInfo.textContent = f ? `Selezionato: ${f.name}` : "Nessun PDF selezionato";

            if (!f) {
                setPreview({ commessa: "", disegno: "", pezzi: null });
                setEditMode(false);
                return;
            }

            await updatePreviewFromSelectedPdf();
        });
    }

    if (btnEditPreview) {
        btnEditPreview.addEventListener("click", () => {
            if (!previewIsEditing) {
                // entra in modifica
                setEditMode(true);
                return;
            }

            // salva input -> preview
            const c = (editCode?.value || "").trim();
            const pRaw = (editPieces?.value || "").trim();
            const d = (editDesc?.value || "").trim();

            const p = pRaw ? Number(pRaw) : null;

            setPreview({
                commessa: c,
                pezzi: Number.isFinite(p) ? p : null,
                disegno: d
            });

            setEditMode(false);
        });
    }
    // ADD PDF
    const btnAddPdf = document.getElementById("btnAddPdf");
    if (btnAddPdf) {
        btnAddPdf.addEventListener("click", async() => {
            ensureDayStarted();

            const f = pdfInput?.files?.[0];
            if (!f) return;

            // usa preview (che può essere editata)
            const code = (previewData.commessa || "").trim();
            const desc = (previewData.disegno || "").trim().replace(/\bConstructa\b/gi, "").trim();
            const pieces = previewData.pezzi ?? 1;

            const job = {
                code: code || "NO_CODE",
                desc: desc || "Descrizione non trovata",
                pieces: pieces,
                source: "pdf"
            };

            addJobToActive(job);
            startSessionIfNeeded();

            renderActiveJobs();
            refreshUi();
            closeAllSheets();
        });
    }

    // ADD MANUAL (placeholder: adds 15m)
    const btnAddManual = document.getElementById("btnAddManual");
    if (btnAddManual) {
        btnAddManual.addEventListener("click", () => {
            ensureDayStarted();

            const sel = document.getElementById("jobSelect");
            const val = sel ? sel.value : "";
            const codeMatch = val.match(/#?([A-Z0-9]+)/i);
            const jobCode = codeMatch ? codeMatch[1].toUpperCase() : "NO_JOB";

            addManualTime(jobCode, 15 * 60 * 1000, "Manuale (mock)");

            refreshUi();
            closeAllSheets();
        });
    }

    // PAUSE / RESUME
    const btnPause = document.getElementById("btnPause");
    if (btnPause) {
        btnPause.addEventListener("click", () => {
            ensureDayStarted();

            if (state.isRunning) pauseSession();
            else resumeSession();

            refreshUi();
        });
    }

    // OK nello sheet Azioni -> chiudi sheet
    const btnActionsOk = document.getElementById("btnActionsOk");
    if (btnActionsOk) {
        btnActionsOk.addEventListener("click", () => {
            closeAllSheets(); // chiude sheetActions e gli altri
        });
    }

    // CLOSE WORK SESSION
    const btnCloseWork = document.getElementById("btnCloseWork");
    if (btnCloseWork) {
        btnCloseWork.addEventListener("click", () => {
            finalizeCloseWorkWithSplit();
            refreshUi();
            closeAllSheets();
        });
    }

    // END DAY -> CSV download (does NOT auto-close current session)
    const btnEndDay = document.getElementById("btnEndDay");
    if (btnEndDay) {
        btnEndDay.addEventListener("click", () => {
            ensureDayStarted();

            // salva l’ultima scelta status (anche se la UI è stata rerenderizzata)
            syncEndDaySelections();

            const csv = buildCsvForDay();
            const filename = `officina_${state.dayKey}.csv`;
            downloadTextFile(filename, csv);

            // RESET per il giorno successivo / nuova giornata (mantiene "resume")
            resetForNextDayKeepResumeJobs();

            refreshUi();
            closeAllSheets();
        });
    }

    const sheetClose = document.getElementById("sheetCloseWork");
    if (sheetClose) {
        sheetClose.addEventListener("change", () => {
            if (sheetClose.checked) {
                openCloseWorkSheet();
            }
        });
    }

    // QUICK ADD MANUAL TIME
    document.querySelectorAll(".quickAdd").forEach((btn) => {
        btn.addEventListener("click", () => {
            ensureDayStarted();

            const minutes = Number(btn.dataset.min);
            const ms = minutes * 60 * 1000;

            const sel = document.getElementById("jobSelect");
            const val = sel ? sel.value : "";
            const codeMatch = val.match(/#?([A-Z0-9]+)/i);
            const jobCode = codeMatch ? codeMatch[1].toUpperCase() : "NO_JOB";

            addManualTime(jobCode, ms, `Manuale ${minutes}m`);

            refreshUi();
            closeAllSheets();
        });
    });

    const activeJobsHost = document.getElementById("activeJobsList");
    if (activeJobsHost) {
        activeJobsHost.addEventListener("click", (e) => {
            const btn = e.target.closest(".attachResume");
            if (!btn) return;

            const code = String(btn.dataset.code || "").trim().toUpperCase();
            const desc = String(btn.dataset.desc || "").trim();
            if (!code) return;

            addJobToActive({ code, desc, pieces: null, source: "resume" });
            startSessionIfNeeded();
            refreshUi();
        });
    }

    const sheetEnd = document.getElementById("sheetEndDay");
    if (sheetEnd) {
        sheetEnd.addEventListener("change", () => {
            if (sheetEnd.checked) {
                ensureDayStarted();
                renderEndDaySheet();
            }
        });
    }
}

/* =========================
   BOOT
========================= */
bindEvents();
renderActiveJobs();
refreshUi();

// tick
setInterval(() => {
    refreshUi();
}, 1000);
