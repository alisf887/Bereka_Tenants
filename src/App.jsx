import './styles.css'; 
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "./supabaseClient";
import { MONTHS, addMonths, fmtEth, statusOf, todayEth, parseEth } from "./ethiopianCalendar";
import { useI18n, setLang, getLang, translate } from "./i18n";
import ReceiptModal from "./pdf/ReceiptModal";

function money(n, lang = "am") {
  return n == null ? "—" : Number(n).toLocaleString("en-US") + (lang === "en" ? " ETB" : " ብር");
}
function confirmPayment(t, cycle, onFlash) { const amt = cycle === 3 ? t.amt3 : t.amt6; const period = t.payEnd ? `${fmtEth(t.payEnd)} → ${fmtEth(addMonths(t.payEnd, cycle))}` : ""; const warn = (amt == null || Number(amt) <= 0) ? "ማስጠንቀቂያ፦ ለዚህ ዙር የክፍያ መጠን አልተመዘገበም፤ ደረሰኙ 0 ብር ያሳያል።\n" : ""; return window.confirm(`${t.name}\n${cycle} ወር · ${money(amt)}\n${period}\n${warn}\nክፍያው ይመዝገብ?`); }
// Contract dates are stored as Amharic text (e.g. "ጥቅምት 20/2019"); show English months in the English interface.
function fmtDateText(txt, lang) {
  if (!txt) return "—";
  if (lang !== "en") return txt;
  const d = parseEth(txt);
  return d ? fmtEth(d, "en") : txt;
}

// A tenant who has moved out never counts days: always show 0 (gray), never "late".
function rentStatus(tn) {
  if (tn.status === "moved_out") return { key: "moved", label: "0 ቀን አለፈ", cls: "none", days: 0 };
  return statusOf(tn.payEnd);
}

// Amharic / English switch
function LangSwitch() {
  const { lang } = useI18n();
  return (
    <div className="langsw" role="group" aria-label="Language">
      <button type="button" aria-pressed={lang === "am"} onClick={() => setLang("am")}>አማርኛ</button>
      <button type="button" aria-pressed={lang === "en"} onClick={() => setLang("en")}>English</button>
    </div>
  );
}

function NoAccess() {
  const { t } = useI18n();
  return (
    <div className="loginwrap">
      <LangSwitch />
      <div className="loginbox">
        <h1>{t("app")}</h1>
        <p className="sub">{t("noAccess")}</p>
        <button className="btn btn-logout" onClick={() => supabase.auth.signOut()}>{t("logout")}</button>
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------
// Payment details shown to tenants. Fill in the building's REAL accounts.
// ----------------------------------------------------------------------
const TELEGRAM = "iyad06";
const BANKS = [
  { bank: "Commercial Bank of Ethiopia", short: "CBE", number: "1000 5104 0284 8", holder: "Murad Kedir Murad Kedir Rent Fix.p" },
  { bank: "Buna International Bank",     short: "BIB", number: "1929 6010 0005 1", holder: "Murad Kedir Awash" },
];

const ROLES = ["owner", "viewer", "tenant"];
const safeRole = (r) => (ROLES.includes(r) ? r : "none");

function errText(err) {
  return err?.message || translate(getLang(), "errGeneric");
}

// ----------------------------------------------------------------------
// Ethiopian contract-date helpers (work on text like "ታህሳስ 14/2019")
// ----------------------------------------------------------------------
const normAm = (s) =>
  String(s || "")
    .replace(/[ሐኀ]/g, "ሀ").replace(/[ሕኅ]/g, "ህ")
    .replace(/ሠ/g, "ሰ").replace(/ሥ/g, "ስ").replace(/ሣ/g, "ሳ")
    .replace(/ዐ/g, "አ").replace(/ፀ/g, "ጸ")
    .replace(/\s+/g, "");

function parseContractDate(txt) {
  const m = String(txt || "").trim().match(/^(\D+?)\s*(\d{1,2})\s*[\/\-.]\s*(\d{4})$/);
  if (!m) return null;
  const idx = MONTHS.slice(0, 12).findIndex((n) => normAm(n) === normAm(m[1]));
  if (idx < 0) return null;
  return { idx, d: Number(m[2]), y: Number(m[3]) };
}

function addMonthsToContract(txt, months) {
  const p = parseContractDate(txt);
  if (!p) return null;
  const total = p.y * 12 + p.idx + months;
  const idx = total % 12;
  const y = Math.floor(total / 12);
  const d = Math.min(p.d, 30); // every regular Ethiopian month has 30 days
  return `${MONTHS[idx]} ${String(d).padStart(2, "0")}/${y}`;
}

// ----------------------------------------------------------------------
// Data loading + realtime sync
// ----------------------------------------------------------------------
const CACHE_KEY = "bereka-offline-snapshot-v1";
const ROLE_KEY = "bereka-offline-role-v1";
function readCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY)); } catch { return null; }
}
function writeCache(tRows, pRows) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ tRows, pRows, savedAt: Date.now() })); } catch { /* storage full */ }
}

function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);
  return online;
}

function useTenants() {
  const [tenants, setTenants] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [savedAt, setSavedAt] = useState(null);

  const load = useCallback(async () => {
    let tRows, pRows, tErr, pErr;
    try {
      const [a, b] = await Promise.all([
        supabase.from("tenants").select("*").order("created_at", { ascending: true }),
        supabase.from("payments").select("*").order("recorded_at", { ascending: true }),
      ]);
      tRows = a.data; tErr = a.error; pRows = b.data; pErr = b.error;
    } catch (e) { tErr = e; }
    if (tErr || pErr || !tRows || !pRows) {
      // Offline or server unreachable: show the last saved copy instead of an empty screen.
      const c = readCache();
      if (c) { tRows = c.tRows; pRows = c.pRows; setSavedAt(c.savedAt); }
      else { setError(tErr || pErr); setLoading(false); return; }
    } else {
      writeCache(tRows, pRows);
      setSavedAt(null);
    }
    const byTenant = {};
    for (const p of pRows) (byTenant[p.tenant_id] ??= []).push(p);
    
    const merged = tRows.map((t) => {
      let floor = t.floor;
      let room = t.room;

      return {
        id: t.id,
        name: t.name,
        room: room,
        floor: floor,
        phone: t.phone,
        status: t.status || "active",
        contractStart: t.contract_start,
        contractEnd: t.contract_end,
        prevContractEnd: t.prev_contract_end || null,
        payStartRaw: t.pay_start_raw,
        amt3: t.amt3 == null ? null : Number(t.amt3),
        amt6: t.amt6 == null ? null : Number(t.amt6),
        prevAmt3: t.prev_amt3 == null ? null : Number(t.prev_amt3),
        prevAmt6: t.prev_amt6 == null ? null : Number(t.prev_amt6),
        payEnd: t.pay_end_y == null ? null : { y: t.pay_end_y, m: t.pay_end_m, d: t.pay_end_d },
        payments: byTenant[t.id] || [],
      };
    }); 
    setTenants(merged);
    setError(null);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
    const channel = supabase
      .channel("tenant-register-sync")
      .on("postgres_changes", { event: "*", schema: "public", table: "tenants" }, load)
      .on("postgres_changes", { event: "*", schema: "public", table: "payments" }, load)
      .subscribe();
    const onBack = () => load();
    window.addEventListener("online", onBack);
    return () => { window.removeEventListener("online", onBack); supabase.removeChannel(channel); };
  }, [load]);

  return { tenants, loading, error, reload: load, savedAt };
}

// ----------------------------------------------------------------------
// Login Component (Username & Password with Show/Hide & Forgot Password)
// ----------------------------------------------------------------------
const FLOOR_STYLES = {
  all:     { bg: "#334155", fg: "#FFFFFF" },
  "G-F":   { bg: "#1F3864", fg: "#FFFFFF" },
  "1-F":   { bg: "#1F6F5C", fg: "#FFFFFF" },
  "2-F":   { bg: "#2E7D4F", fg: "#FFFFFF" },
  "3-F":   { bg: "#6B3FA0", fg: "#FFFFFF" },
  "4-F":   { bg: "#0E7490", fg: "#FFFFFF" },
  "5-F":   { bg: "#C25E1B", fg: "#FFFFFF" },
  store:   { bg: "#F4E3C1", fg: "#5B3A0A" },
};
const FALLBACK_FLOOR = { bg: "#475569", fg: "#FFFFFF" };
const floorStyle = (f) => {
  const s = FLOOR_STYLES[f] || FALLBACK_FLOOR;
  return { "--c": s.bg, "--fg": s.fg };
};

const STATUS_STYLES = {
  all:  "#334155",
  late: "#BE123C",
  soon: "#B45309",
  paid: "#0F766E",
};

// ----------------------------------------------------------------------
// Password field with SVG show/hide icon (emoji icons often render blank on Windows)
// ----------------------------------------------------------------------
function PasswordField({ id, value, onChange, autoComplete, autoFocus }) {
  const { t } = useI18n();
  const [show, setShow] = useState(false);
  return (
    <div className="pw">
      <input
        id={id}
        type={show ? "text" : "password"}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        required
        value={value}
        onChange={onChange}
      />
      <button
        type="button"
        className="pw-toggle"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? t("hidePw") : t("showPw")}
        aria-pressed={show}
        title={show ? t("hidePw") : t("showPw")}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {show ? (
            <>
              <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
              <line x1="1" y1="1" x2="23" y2="23" />
            </>
          ) : (
            <>
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
              <circle cx="12" cy="12" r="3" />
            </>
          )}
        </svg>
      </button>
    </div>
  );
}

// ----------------------------------------------------------------------
// Tenant portal: a tenant sees ONLY their own record.
// (The database also enforces this with Row Level Security.)
// ----------------------------------------------------------------------
function TenantCard({ t: tn }) {
  const { t, lang } = useI18n();
  const s = statusOf(tn.payEnd, lang);
  return (
    <section style={{ marginBottom: 28 }}>
      <div className="filterbar" style={{ gap: 10 }}>
        <h2 style={{ margin: 0 }}>{tn.name}</h2>
        <div className="sub">{tn.room || "—"} · {tn.floor}{tn.phone ? " · 0" + tn.phone : ""}</div>
        <div><span className={`pill ${s.cls}`}>{s.label}</span></div>
      </div>

      <div className="stats" style={{ marginTop: 16 }}>
        <div className="stat"><b style={{ fontSize: 20 }}>{fmtDateText(tn.contractStart, lang)}</b><span>{t("contractStart")}</span></div>
        <div className="stat"><b style={{ fontSize: 20 }}>{fmtDateText(tn.contractEnd, lang)}</b><span>{t("contractEnd")}</span></div>
        <div className="stat"><b style={{ fontSize: 20 }}>{fmtEth(tn.payEnd, lang)}</b><span>{t("payEnd")}</span></div>
        <div className="stat accent"><b style={{ fontSize: 20 }}>{money(tn.amt3, lang)}</b><span>{t("amt3")}</span></div>
        {tn.amt6 != null && <div className="stat accent"><b style={{ fontSize: 20 }}>{money(tn.amt6, lang)}</b><span>{t("amt6")}</span></div>}
      </div>

      {tn.prevAmt3 != null && tn.amt3 != null && tn.amt3 > tn.prevAmt3 && (
        <div className="inc-card">
          <h3>{t("incTitle")}</h3>
          <div className="inc-row"><span>{t("incPrev3")}</span><b>{money(tn.prevAmt3, lang)}</b></div>
          <div className="inc-row"><span>{t("incInc")}</span><b>+ {money(tn.amt3 - tn.prevAmt3, lang)}</b></div>
          <div className="inc-row inc-total"><span>{t("incTotal3")}</span><b>{money(tn.amt3, lang)}</b></div>
        </div>
      )}

      <div className="hist">
        <h3>{t("history")}</h3>
        {tn.payments.length === 0 ? (
          <p className="muted small">{t("noPay")}</p>
        ) : (
          <ul>
            {[...tn.payments].reverse().map((p) => (
              <li key={p.id}>
                <span><b>{t("cycle", { n: p.cycle })}</b> · {money(p.amount, lang)}</span>
                <span className="muted small" style={{ textAlign: "right" }}>
                  {fmtEth({ y: p.from_y, m: p.from_m, d: p.from_d }, lang)} → {fmtEth({ y: p.to_y, m: p.to_m, d: p.to_d }, lang)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

// ----------------------------------------------------------------------
// Tenant payment + contact panel (bank accounts, Telegram with a prefilled message)
// ----------------------------------------------------------------------
const PLANE_PATH = "M21.9 3.6 2.7 11c-1.3.5-1.3 1.3-.2 1.6l4.9 1.5 1.9 5.8c.2.6.1.8.7.8.5 0 .7-.2 1-.5l2.4-2.3 4.9 3.6c.9.5 1.5.2 1.7-.8L23 4.9c.3-1.3-.5-1.9-1.1-1.3zM8.5 13.3l9.9-6.2c.5-.3.9-.1.5.2l-8.1 7.3-.3 3.4-2-4.7z";

function PayPanel({ tenants }) {
  const { t, lang } = useI18n();
  const [copied, setCopied] = useState(null);
  const name = tenants[0]?.name || "";
  const rooms = tenants.map((x) => x.room).filter(Boolean).join(", ");
  const msg = t("tgMsg", { name, rooms });
  const link = `https://t.me/${TELEGRAM}?text=${encodeURIComponent(msg)}`;

  async function copy(num, i) {
    const digits = num.replace(/\s/g, "");
    try {
      await navigator.clipboard.writeText(digits);
    } catch {
      const a = document.createElement("textarea");
      a.value = digits; a.style.position = "fixed"; a.style.opacity = "0";
      document.body.appendChild(a); a.select();
      try { document.execCommand("copy"); } catch { /* ignore */ }
      a.remove();
    }
    setCopied(i);
    setTimeout(() => setCopied(null), 1800);
  }

  return (
    <section className="paypanel" aria-labelledby="paytitle">
      <div className="pay-hero">
        <span className="pay-eyebrow">{t("payEyebrow")}</span>
        <h2 id="paytitle">{t("payTitle")}</h2>
        {BANKS.length > 0 && <p>{t("payIntro")}</p>}
      </div>

      {BANKS.map((b, i) => (
        <article key={i} className={`bankcard bank-${i % 2}`}>
          <div className="bank-head">
            <span className="bank-mono" aria-hidden="true">{b.short || b.bank.slice(0, 3).toUpperCase()}</span>
            <div>
              <small>{t("bank")}</small>
              <b className="bank-name">{b.bank}</b>
            </div>
            <span className="bank-chip">{t("accountN", { n: i + 1 })}</span>
          </div>

          {b.holder && (
            <div className="bank-holder">
              <small>{t("holder")}</small>
              <b>{b.holder}</b>
            </div>
          )}

          <div className="bank-label">{t("accNumber")}</div>
          <div className="bank-num"><code>{b.number}</code></div>

          <div className="bank-foot">
            <small className="bank-hint">{t("copyHint")}</small>
            <button type="button" className={`copybtn${copied === i ? " done" : ""}`} onClick={() => copy(b.number, i)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {copied === i
                  ? <path d="M20 6 9 17l-5-5" />
                  : <><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>}
              </svg>
              {copied === i ? t("copied") : t("copy")}
            </button>
          </div>
        </article>
      ))}

      {BANKS.length > 0 && (
        <>
          <div className="pay-ok">
            <span className="pay-check" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5" /></svg>
            </span>
            <span><b>{t("okBold")}</b>{t("okRest")}</span>
          </div>
          <ol className="paysteps">
            <li>{t("step1")}</li>
            <li>{t("step2")}</li>
            <li>{t("step3")}</li>
          </ol>
        </>
      )}

      <a className="tgbtn" href={link} target="_blank" rel="noopener noreferrer">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={PLANE_PATH} /></svg>
        <span>{t("tgBtn")}</span>
      </a>
      <p className="muted small paynote">{t("tgOfficial")} <b>@{TELEGRAM}</b></p>
      <p className="muted small paynote">
        {t("tgNotOpen")} <a href={`https://web.telegram.org/k/#@${TELEGRAM}`} target="_blank" rel="noopener noreferrer">{t("tgWeb")}</a>
      </p>
      <p className="paythanks">{t("thanks")}</p>
    </section>
  );
}

function TenantPortal({ tenants, loading, onChangePw }) {
  // One login can own several rooms (e.g. a company with 2 rooms): show every row linked to it.
  const { t, lang } = useI18n();
  return (
    <div className="wrap">
      <header className="top" style={{ borderBottom: "1px solid var(--border)", paddingBottom: 16, marginBottom: 20 }}>
        <div>
          <h1>{t("myInfo")}</h1>
          <div className="sub">{t("today")} <b>{fmtEth(todayEth(), lang)} {t("era")}</b></div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <LangSwitch />
          <button className="btn btn-ghost" onClick={onChangePw}>{t("changePw")}</button>
          <button className="btn btn-logout" onClick={() => supabase.auth.signOut()}>{t("logout")}</button>
        </div>
      </header>

      {loading ? (
        <div className="empty">{t("loading")}</div>
      ) : tenants.length === 0 ? (
        <div className="empty">{t("noTenantData")}</div>
      ) : (
        <>
          {tenants.map((x) => <TenantCard key={x.id} t={x} />)}
          <PayPanel tenants={tenants} />
        </>
      )}
    </div>
  );
}

// Tenants without an email log in with their phone number (stored as <digits>@tenants.invalid)
function toLoginEmail(input) {
  const v = String(input || "").toLowerCase().trim();
  if (v.includes("@")) return v;
  let d = v.replace(/\D/g, "");
  if (d.startsWith("251")) d = d.slice(3);
  d = d.replace(/^0+/, "");
  return d ? `${d}@tenants.invalid` : v;
}

// ----------------------------------------------------------------------
// Login (Username & Password, Show/Hide, Forgot Password)
// ----------------------------------------------------------------------
function Login({ onDone }) {
  const { t } = useI18n();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(null);
  const [infoMsg, setInfoMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError(null); setInfoMsg(null);

    const { error } = await supabase.auth.signInWithPassword({
      email: toLoginEmail(username),
      password,
    });

    setBusy(false);
    if (error) setError(t("badLogin"));
    else onDone();
  }

  async function handleForgotPassword() {
    const emailInput = username.toLowerCase().trim();
    if (!emailInput) {
      setError(t("needEmail"));
      return;
    }
    if (!emailInput.includes("@")) {
      setError(t("phoneReset"));
      return;
    }
    setBusy(true); setError(null); setInfoMsg(null);

    const { error } = await supabase.auth.resetPasswordForEmail(emailInput, {
      redirectTo: window.location.origin,
    });

    setBusy(false);
    if (error) setError(errText(error));
    else setInfoMsg(t("resetSent"));
  }

  return (
    <div className="loginwrap">
      <LangSwitch />
      <form className="loginbox" onSubmit={submit} noValidate>
        <div className="login-mark" aria-hidden="true">🏢</div>
        <h1>{t("app")}</h1>
        <p className="sub">{t("loginSub")}</p>

        <label htmlFor="username">{t("userLabel")}</label>
        <input
          id="username"
          type="text"
          autoComplete="username"
          required
          autoFocus
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />

        <label htmlFor="password">{t("passLabel")}</label>
        <PasswordField
          id="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />

        <button className="btn btn-primary" type="submit" disabled={busy}>
          {busy ? "..." : t("loginBtn")}
        </button>

        <button type="button" className="forgot" onClick={handleForgotPassword} disabled={busy}>
          {t("forgot")}
        </button>

        {error && <div className="err" role="alert" style={{ marginTop: 12 }}>{error}</div>}
        {infoMsg && <div className="info-ok" role="status">{infoMsg}</div>}
      </form>
    </div>
  );
}

// ----------------------------------------------------------------------
// Two-factor authentication (TOTP authenticator app) for the owner
// ----------------------------------------------------------------------
function MfaChallenge({ onDone }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError(null); setBusy(true);
    const { data, error: e1 } = await supabase.auth.mfa.listFactors();
    const factor = data?.totp?.[0];
    if (e1 || !factor) { setBusy(false); setError(errText(e1)); return; }
    const { error: e2 } = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code: code.trim() });
    setBusy(false);
    if (e2) { setError("ኮዱ ትክክል አይደለም ወይም ጊዜው አልፏል። እንደገና ይሞክሩ።"); return; }
    onDone();
  }

  return (
    <div className="loginwrap">
      <form className="loginbox" onSubmit={submit} noValidate>
        <div className="login-mark" aria-hidden="true">🔐</div>
        <h1>ሁለተኛ ደረጃ ማረጋገጫ</h1>
        <p className="sub">በ Authenticator መተግበሪያዎ ላይ ያለውን 6 ዲጂት ኮድ ያስገቡ</p>

        <label htmlFor="mfacode">6 ዲጂት ኮድ</label>
        <input
          id="mfacode" inputMode="numeric" pattern="[0-9]*" maxLength={6}
          autoComplete="one-time-code" autoFocus value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
        />

        <button className="btn btn-primary" type="submit" disabled={busy || code.length !== 6}>
          {busy ? "..." : "አረጋግጥ (Verify)"}
        </button>
        <button type="button" className="forgot" onClick={() => supabase.auth.signOut()}>ውጣ</button>

        {error && <div className="err" role="alert" style={{ marginTop: 12 }}>{error}</div>}
      </form>
    </div>
  );
}

function MfaSetup({ onDone }) {
  const [state, setState] = useState("loading"); // loading | enabled | enroll | done | error
  const [factorId, setFactorId] = useState(null);
  const [qr, setQr] = useState(null);
  const [secret, setSecret] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      const { data, error: e1 } = await supabase.auth.mfa.listFactors();
      if (e1) { setError(errText(e1)); setState("error"); return; }
      if (data.totp.length > 0) { setFactorId(data.totp[0].id); setState("enabled"); return; }
      // remove abandoned, never-verified factors before creating a new one
      for (const f of data.all.filter((x) => x.status === "unverified")) {
        await supabase.auth.mfa.unenroll({ factorId: f.id });
      }
      const { data: en, error: e2 } = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "Bereka owner " + Date.now(),
      });
      if (e2) { setError(errText(e2)); setState("error"); return; }
      setFactorId(en.id);
      setQr(en.totp.qr_code);
      setSecret(en.totp.secret);
      setState("enroll");
    })();
  }, []);

  async function verify(e) {
    e.preventDefault();
    setError(null); setBusy(true);
    const { error: e1 } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: code.trim() });
    setBusy(false);
    if (e1) { setError("ኮዱ ትክክል አይደለም። እንደገና ይሞክሩ።"); return; }
    setState("done");
  }

  async function disable() {
    if (!window.confirm("ሁለተኛ ደረጃ ማረጋገጫውን ማጥፋት ይፈልጋሉ?")) return;
    setBusy(true);
    const { error: e1 } = await supabase.auth.mfa.unenroll({ factorId });
    setBusy(false);
    if (e1) { setError(errText(e1)); return; }
    onDone();
  }

  return (
    <div className="loginwrap">
      <div className="loginbox">
        <div className="login-mark" aria-hidden="true">🔐</div>
        <h1>ባለ2 ደረጃ ጥበቃ</h1>

        {state === "loading" && <p className="sub">በመጫን ላይ...</p>}

        {state === "enroll" && (
          <form onSubmit={verify} noValidate>
            <p className="sub">1. Google Authenticator ወይም ተመሳሳይ መተግበሪያ ይክፈቱ። 2. ይህን QR ኮድ ይቃኙ። 3. የሚታየውን 6 ዲጂት ኮድ ያስገቡ።</p>
            <img src={qr} alt="QR code" style={{ width: 200, height: 200, display: "block", margin: "0 auto 12px", background: "#fff" }} />
            <p className="sub" style={{ wordBreak: "break-all" }}>
              መቃኘት ካልተቻለ ይህን ቁልፍ በእጅ ያስገቡ፦ <b>{secret}</b><br />
              ይህን ቁልፍ በጥንቃቄ ያስቀምጡ (ስልክዎ ቢጠፋ ለማገገም ይረዳል)።
            </p>
            <label htmlFor="mfasetup">6 ዲጂት ኮድ</label>
            <input
              id="mfasetup" inputMode="numeric" pattern="[0-9]*" maxLength={6}
              autoComplete="one-time-code" value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            />
            <button className="btn btn-primary" type="submit" disabled={busy || code.length !== 6}>
              {busy ? "..." : "አረጋግጥ እና አብራ"}
            </button>
          </form>
        )}

        {state === "enabled" && (
          <div>
            <p className="sub">ሁለተኛ ደረጃ ማረጋገጫ በርቷል። ✅</p>
            <button className="btn btn-logout" onClick={disable} disabled={busy}>አጥፋ</button>
          </div>
        )}

        {state === "done" && <div className="info-ok" role="status">ሁለተኛ ደረጃ ማረጋገጫ በተሳካ ሁኔታ በርቷል። ✅</div>}

        {error && <div className="err" role="alert" style={{ marginTop: 12 }}>{error}</div>}

        <button type="button" className="forgot" onClick={onDone}>
          {state === "done" ? "ወደ ገጹ ተመለስ" : "ተመለስ"}
        </button>
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------
// Change password (logged-in user; asks for the current password first)
// ----------------------------------------------------------------------
function ChangePassword({ email, onDone }) {
  const { t } = useI18n();
  const [cur, setCur] = useState("");
  const [pw1, setPw1] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError(null);
    if (pw1.length < 6) { setError(t("newPwShort")); return; }
    if (pw1 !== pw2) { setError(t("pwMismatch")); return; }
    if (pw1 === cur) { setError(t("samePw")); return; }

    setBusy(true);
    const { error: e1 } = await supabase.auth.signInWithPassword({ email, password: cur });
    if (e1) { setBusy(false); setError(t("curWrong")); return; }
    const { error: e2 } = await supabase.auth.updateUser({ password: pw1 });
    setBusy(false);
    if (e2) { setError(errText(e2)); return; }
    setOk(true);
    setCur(""); setPw1(""); setPw2("");
  }

  return (
    <div className="loginwrap">
      <LangSwitch />
      <form className="loginbox" onSubmit={submit} noValidate>
        <div className="login-mark" aria-hidden="true">🔑</div>
        <h1>{t("chTitle")}</h1>
        <p className="sub">{t("chSub")}</p>

        <label htmlFor="curpw">{t("curPw")}</label>
        <PasswordField id="curpw" autoComplete="current-password" autoFocus value={cur} onChange={(e) => setCur(e.target.value)} />

        <label htmlFor="chpw1">{t("newPw6")}</label>
        <PasswordField id="chpw1" autoComplete="new-password" value={pw1} onChange={(e) => setPw1(e.target.value)} />

        <label htmlFor="chpw2">{t("repeatNew")}</label>
        <PasswordField id="chpw2" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />

        <button className="btn btn-primary" type="submit" disabled={busy}>
          {busy ? "..." : t("saveBtn")}
        </button>
        <button type="button" className="forgot" onClick={onDone}>
          {ok ? t("backToPage") : t("cancel")}
        </button>

        {error && <div className="err" role="alert" style={{ marginTop: 12 }}>{error}</div>}
        {ok && <div className="info-ok" role="status">{t("pwChanged")}</div>}
      </form>
    </div>
  );
}

// ----------------------------------------------------------------------
// Set a new password (shown after the user opens the reset link in their email)
// ----------------------------------------------------------------------
function ResetPassword({ onDone }) {
  const { t } = useI18n();
  const [pw1, setPw1] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError(null);
    if (pw1.length < 6) { setError(t("pwShort")); return; }
    if (pw1 !== pw2) { setError(t("pwMismatch")); return; }

    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password: pw1 });
    setBusy(false);

    if (error) { setError(errText(error)); return; }
    window.history.replaceState(null, "", window.location.pathname);
    onDone();
  }

  return (
    <div className="loginwrap">
      <LangSwitch />
      <form className="loginbox" onSubmit={submit} noValidate>
        <div className="login-mark" aria-hidden="true">🔑</div>
        <h1>{t("newPwTitle")}</h1>
        <p className="sub">{t("newPwSub")}</p>

        <label htmlFor="newpw">{t("newPw")}</label>
        <PasswordField id="newpw" autoComplete="new-password" autoFocus value={pw1} onChange={(e) => setPw1(e.target.value)} />

        <label htmlFor="newpw2">{t("repeatPw")}</label>
        <PasswordField id="newpw2" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />

        <button className="btn btn-primary" type="submit" disabled={busy}>
          {busy ? "..." : t("saveBtn")}
        </button>

        {error && <div className="err" role="alert" style={{ marginTop: 12 }}>{error}</div>}
      </form>
    </div>
  );
}

// ----------------------------------------------------------------------
// Drawer Component
// ----------------------------------------------------------------------
function Drawer({ tenant, mode, owner, floors, defaultFloor, onClose, onSaved, onFlash, onPaid }) {
  const isAdd = mode === "add";
  const t = tenant;
  const [form, setForm] = useState(() =>
    isAdd
      ? { name: "", floor: defaultFloor || "", room: "", phone: "", contractStart: "", contractEnd: "",
          amt3: "", amt6: "", y: todayEth().y, m: todayEth().m, d: todayEth().d }
      : { name: t.name, floor: t.floor, room: t.room, phone: t.phone,
          contractStart: t.contractStart, contractEnd: t.contractEnd, payStartRaw: t.payStartRaw,
          amt3: t.amt3 ?? "", amt6: t.amt6 ?? "",
          y: t.payEnd?.y ?? todayEth().y, m: t.payEnd?.m ?? todayEth().m, d: t.payEnd?.d ?? todayEth().d }
  );
  const [busy, setBusy] = useState(false);
  const [showMoveOutModal, setShowMoveOutModal] = useState(false);
  const [showIncrease, setShowIncrease] = useState(false);
  const [inc3, setInc3] = useState("");
  const [inc6, setInc6] = useState("");
  const [inc6Touched, setInc6Touched] = useState(false);
  const [checkoutDate, setCheckoutDate] = useState("");
  const firstFieldRef = useRef(null);
  
  useEffect(() => { firstFieldRef.current?.focus(); }, []);

  // Private staff note about this tenant (separate table: tenants can never read it)
  const [note, setNote] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteMsg, setNoteMsg] = useState("");
  useEffect(() => {
    if (isAdd || !t?.id) return;
    let alive = true;
    supabase.from("tenant_notes").select("note").eq("tenant_id", t.id).maybeSingle()
      .then(({ data, error }) => {
        if (!alive) return;
        if (error) { setNoteMsg("ማስታወሻ ገና አልተዘጋጀም (SQL ያስኬዱ)።"); return; }
        setNote(data?.note ?? "");
      });
    return () => { alive = false; };
  }, [isAdd, t?.id]);

  async function saveNote() {
    setNoteBusy(true); setNoteMsg("");
    const { error } = await supabase.from("tenant_notes")
      .upsert({ tenant_id: t.id, note: note.trim(), updated_at: new Date().toISOString() }, { onConflict: "tenant_id" });
    setNoteBusy(false);
    setNoteMsg(error ? errText(error) : "ተቀምጧል ✓");
  }

  function set(key, value) { setForm((f) => ({ ...f, [key]: value })); }

  async function saveInfo() {
    setBusy(true);
    const payload = {
      name: form.name.trim(), 
      floor: form.floor.trim(), 
      room: form.room.trim(),
      phone: form.phone.replace(/\D/g, ""),
      contract_start: form.contractStart.trim(), 
      contract_end: form.contractEnd.trim(), 
      pay_start_raw: form.payStartRaw?.trim() ?? "",
      amt3: form.amt3 === "" ? null : Number(form.amt3),
      amt6: form.amt6 === "" ? null : Number(form.amt6),
    };
    const { error } = await supabase.from("tenants").update(payload).eq("id", t.id);
    setBusy(false);
    if (error) onFlash(errText(error), false);
    else { onFlash("መረጃው ተስተካክሏል።", false); onSaved(); }
  }

  async function extendContract(monthsToAdd) {
    const current = (t.contractEnd || "").trim();
    if (!current) {
      onFlash("የውል ማብቂያ ቀን አልተመዘገበም። መጀመሪያ 'ውል የሚያበቃበት' ያስገቡ።", false);
      return;
    }
    const newEnd = addMonthsToContract(current, monthsToAdd);
    if (!newEnd) {
      onFlash(`የውል ማብቂያ ቀን "${current}" ሊነበብ አልቻለም። ቅርጸቱ "ወር ቀን/ዓመት" መሆን አለበት (ለምሳሌ፦ ታህሳስ 14/2019)።`, false);
      return;
    }
    setBusy(true);
    const { error } = await supabase
      .from("tenants")
      .update({ contract_end: newEnd, prev_contract_end: current })
      .eq("id", t.id);
    setBusy(false);
    if (error) {
      onFlash(errText(error), false);
    } else {
      // undoable=false: the toast "መልስ" button only undoes payments, never contracts
      onFlash(`ውሉ በ${monthsToAdd === 12 ? "1 ዓመት" : "6 ወር"} ተራዝሟል → ${newEnd}`, false);
      setForm((f) => ({ ...f, contractEnd: newEnd })); onSaved();
    }
  }

  async function revertContract() {
    if (!t.prevContractEnd) return;
    if (!window.confirm(`የመጨረሻው ውል ይሰረዝ? ውሉ ወደ "${t.prevContractEnd}" ይመለሳል።`)) return;
    setBusy(true);
    const { error } = await supabase
      .from("tenants")
      .update({ contract_end: t.prevContractEnd, prev_contract_end: null })
      .eq("id", t.id);
    setBusy(false);
    if (error) {
      onFlash(errText(error), false);
    } else {
      onFlash("ውሉ ወደ ነበረበት ተመልሷል።", false);
      setForm((f) => ({ ...f, contractEnd: t.prevContractEnd })); onSaved();
    }
  }

  async function applyIncrease() {
    const add3 = Number(inc3);
    if (!Number.isFinite(add3) || add3 <= 0) {
      onFlash("እባክዎ ትክክለኛ የጭማሪ መጠን ያስገቡ (ከ0 በላይ)።", false);
      return;
    }
    if (t.amt3 == null) {
      onFlash("መጀመሪያ የ3 ወር ክፍያ መጠን ያስገቡ።", false);
      return;
    }
    const newAmt3 = t.amt3 + add3;
    let newAmt6 = t.amt6;
    if (t.amt6 != null) {
      const add6 = Number(inc6);
      if (!Number.isFinite(add6) || add6 < 0) {
        onFlash("የ6 ወር ጭማሪ መጠን ትክክል አይደለም።", false);
        return;
      }
      newAmt6 = t.amt6 + add6;
    }
    setBusy(true);
    const { error } = await supabase
      .from("tenants")
      .update({ amt3: newAmt3, amt6: newAmt6, prev_amt3: t.amt3, prev_amt6: t.amt6 })
      .eq("id", t.id);
    setBusy(false);
    if (error) {
      onFlash(errText(error), false);
      return;
    }
    setForm((f) => ({ ...f, amt3: newAmt3, amt6: newAmt6 ?? "" })); // keep the edit form in sync
    setShowIncrease(false); setInc3(""); setInc6(""); setInc6Touched(false);
    onFlash(`ኪራይ ጨምሯል፦ ${money(t.amt3)} → ${money(newAmt3)}`, false);
    onSaved();
  }

  async function revertIncrease() {
    if (t.prevAmt3 == null) return;
    if (!window.confirm(`የመጨረሻው ጭማሪ ይሰረዝ? ክፍያው ወደ ${money(t.prevAmt3)} ይመለሳል።`)) return;
    setBusy(true);
    const { error } = await supabase
      .from("tenants")
      .update({ amt3: t.prevAmt3, amt6: t.prevAmt6, prev_amt3: null, prev_amt6: null })
      .eq("id", t.id);
    setBusy(false);
    if (error) {
      onFlash(errText(error), false);
      return;
    }
    setForm((f) => ({ ...f, amt3: t.prevAmt3, amt6: t.prevAmt6 ?? "" }));
    onFlash("ጭማሪው ተሰርዟል፤ ክፍያው ወደ ነበረበት ተመልሷል።", false);
    onSaved();
  }

  async function handleMoveOut() {
    setBusy(true);
    const { error } = await supabase.from("tenants").update({
      status: "moved_out",
      room: t.room ? `${t.room} (ባዶ/ነጻ)` : "ባዶ/ነጻ"
    }).eq("id", t.id);
    setBusy(false);
    setShowMoveOutModal(false);
    if (error) {
      onFlash(errText(error), false);
    } else {
      onFlash(`${t.name} ውል አቋርጦ ወጥቷል። (ክፍሉ ነጻ ሆኗል)`, false);
      onSaved();
      onClose();
    }
  }

  async function saveDate() {
    setBusy(true);
    const d = Number(form.d);
    if (!(d >= 1 && d <= 30)) { setBusy(false); onFlash("ቀን ከ1 እስከ 30 መሆን አለበት።", false); return; }
    const { error } = await supabase.from("tenants")
      .update({ pay_end_y: Number(form.y), pay_end_m: Number(form.m), pay_end_d: d })
      .eq("id", t.id);
    setBusy(false);
    if (error) onFlash(errText(error), false);
    else { onFlash("ቀኑ ተስተካክሏል።", false); onSaved(); }
  }

  async function recordPayment(cycle) {
    if (!confirmPayment(t, cycle, onFlash)) return; setBusy(true);
    const { data, error } = await supabase.rpc("record_payment", { p_tenant_id: t.id, p_cycle: cycle });
    setBusy(false);
    if (error) onFlash(errText(error), false);
    else {
      onFlash(`${cycle} ወር ተመዝግቧል። አዲስ ማብቂያ ${fmtEth({ y: data.pay_end_y, m: data.pay_end_m, d: data.pay_end_d })}`, true, t.id);
      setForm((f) => ({ ...f, y: data.pay_end_y, m: data.pay_end_m, d: data.pay_end_d })); onSaved();
      onPaid(t);
    }
  }

  async function revertLast() {
    setBusy(true);
    const { error } = await supabase.rpc("revert_last_payment", { p_tenant_id: t.id });
    setBusy(false);
    if (error) onFlash(errText(error), false);
    else { onFlash("የመጨረሻው ክፍያ ተሰርዟል።", false); onSaved(); }
  }

  async function createTenant() {
    setBusy(true);
    const name = form.name.trim(), floor = form.floor.trim();
    if (!name || !floor) { setBusy(false); onFlash("ስም እና ወለል ያስፈልጋሉ።", false); return; }
    const d = Number(form.d);
    if (!(d >= 1 && d <= 30)) { setBusy(false); onFlash("ቀን ከ1 እስከ 30 መሆን አለበት።", false); return; }
    const payload = {
      name, floor, room: form.room.trim(), phone: form.phone.replace(/\D/g, ""),
      contract_start: form.contractStart.trim(), contract_end: form.contractEnd.trim(),
      amt3: form.amt3 === "" ? null : Number(form.amt3),
      amt6: form.amt6 === "" ? null : Number(form.amt6),
      pay_end_y: Number(form.y), pay_end_m: Number(form.m), pay_end_d: d,
      status: "active",
    };
    const { error } = await supabase.from("tenants").insert([payload]);
    setBusy(false);
    if (error) onFlash(errText(error), false);
    else { onFlash(`${name} ተጨምሯል።`, false); onSaved(); onClose(); }
  }

  async function deleteTenant() {
    if (!window.confirm(`${t.name} ከመዝገብ ሙሉ በሙሉ ይጥፋ?`)) return;
    setBusy(true);
    const { error } = await supabase.from("tenants").delete().eq("id", t.id);
    setBusy(false);
    if (error) onFlash(errText(error), false);
    else { onFlash(`${t.name} ከመዝገብ ጠፍቷል።`, false); onSaved(); onClose(); }
  }

  const monthOptions = MONTHS.slice(0, 12).map((mn, i) => (
    <option key={mn} value={i + 1}>{mn}</option>
  ));
  const floorOptions = floors.filter((f) => f !== "all");

  if (isAdd) {
    return (
      <>
        <h2>አዲስ ተከራይ ጨምር</h2>
        <div className="field"><label htmlFor="nName">ስም *</label>
          <input id="nName" ref={firstFieldRef} value={form.name} onChange={(e) => set("name", e.target.value)} /></div>
        <div className="field"><label htmlFor="nFloor">ወለል *</label>
          <input id="nFloor" list="floorList" value={form.floor} onChange={(e) => set("floor", e.target.value)} /></div>
        <datalist id="floorList">{floorOptions.map((f) => <option key={f} value={f} />)}</datalist>
        <div className="field"><label htmlFor="nRoom">ክፍል ቁጥር / ሱቅ</label>
          <input id="nRoom" value={form.room} onChange={(e) => set("room", e.target.value)} /></div>
        <div className="field"><label htmlFor="nPhone">ስልክ</label>
          <input id="nPhone" value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div>
        <div className="field"><label htmlFor="nCStart">ውል የጀመረበት</label>
          <input id="nCStart" placeholder="ለምሳሌ፦ መስከረም 01/2019" value={form.contractStart} onChange={(e) => set("contractStart", e.target.value)} /></div>
        <div className="field"><label htmlFor="nCEnd">ውል የሚያበቃበት</label>
          <input id="nCEnd" value={form.contractEnd} onChange={(e) => set("contractEnd", e.target.value)} /></div>
        <div className="field"><label htmlFor="nAmt3">ክፍያ (3 ወር)</label>
          <input id="nAmt3" type="number" value={form.amt3} onChange={(e) => set("amt3", e.target.value)} /></div>
        <div className="field"><label htmlFor="nAmt6">ክፍያ (6 ወር)</label>
          <input id="nAmt6" type="number" value={form.amt6} onChange={(e) => set("amt6", e.target.value)} /></div>
        <div className="field"><label>ክፍያ የሚያበቃበት</label>
          <div>
            <select value={form.m} onChange={(e) => set("m", e.target.value)}>{monthOptions}</select>{" "}
            <input type="number" min="1" max="30" style={{ width: 66 }} value={form.d} onChange={(e) => set("d", e.target.value)} />{" "}
            <input type="number" min="1990" max="2100" style={{ width: 86 }} value={form.y} onChange={(e) => set("y", e.target.value)} />
          </div>
        </div>
        <button className="btn btn-primary" style={{ marginTop: 12 }} disabled={busy} onClick={createTenant}>ተከራይ ፍጠር</button>
      </>
    );
  }

  const s = rentStatus(t);
  return (
    <>
      <h2>{t.name}</h2>
      <div className="sub">{t.room || "—"} · {t.floor} · {t.phone ? "0" + t.phone : "ስልክ የለም"}</div>
      <p>
        <span className={`pill ${s.cls}`}>{s.label}</span>
        {t.status === "moved_out" && <span className="pill" style={{ background: "#fee2e2", color: "#991b1b", marginLeft: 6 }}>ወጥቷል (Moved Out)</span>}
      </p>

      <div className="notebox">
        <label htmlFor="edNote">📝 ማስታወሻ</label>
        {owner ? (
          <>
            <textarea id="edNote" maxLength={2000} value={note} onChange={(e) => { setNote(e.target.value); setNoteMsg(""); }}
              placeholder="ስለዚህ ተከራይ ማስታወሻ ይጻፉ..." />
            <div className="note-actions">
              <button className="btn btn-save" disabled={noteBusy} onClick={saveNote}>ማስታወሻ አስቀምጥ</button>
              {noteMsg && <small role="status">{noteMsg}</small>}
            </div>
          </>
        ) : (
          <div className="note-read">{note || "ማስታወሻ የለም።"}</div>
        )}
      </div>

      {owner ? (
        <>
          <div className="field"><label htmlFor="edName">ስም</label>
            <input id="edName" ref={firstFieldRef} value={form.name} onChange={(e) => set("name", e.target.value)} /></div>
          <div className="field"><label htmlFor="edRoom">ክፍል ቁጥር</label>
            <input id="edRoom" value={form.room} onChange={(e) => set("room", e.target.value)} /></div>
          <div className="field"><label htmlFor="edFloor">ወለል</label>
            <input id="edFloor" list="floorList" value={form.floor} onChange={(e) => set("floor", e.target.value)} /></div>
          <datalist id="floorList">{floorOptions.map((f) => <option key={f} value={f} />)}</datalist>
          <div className="field"><label htmlFor="edPhone">ስልክ</label>
            <input id="edPhone" value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div>
          <button className="btn btn-save" disabled={busy} onClick={saveInfo}>መረጃ አስቀምጥ</button>

          <div className="field"><label htmlFor="edCStart">ውል የጀመረበት</label>
            <input id="edCStart" value={form.contractStart} onChange={(e) => set("contractStart", e.target.value)} /></div>
          <div className="field"><label htmlFor="edCEnd">ውል የሚያበቃበት</label>
            <input id="edCEnd" value={form.contractEnd} onChange={(e) => set("contractEnd", e.target.value)} /></div>
          <div className="field"><label htmlFor="edPStart">ክፍያ የጀመረበት</label>
            <input id="edPStart" value={form.payStartRaw} onChange={(e) => set("payStartRaw", e.target.value)} /></div>
          <div className="field"><label htmlFor="edAmt3">ክፍያ (3 ወር)</label>
            <input id="edAmt3" type="number" value={form.amt3} onChange={(e) => set("amt3", e.target.value)} /></div>
          <div className="field"><label htmlFor="edAmt6">ክፍያ (6 ወር)</label>
            <input id="edAmt6" type="number" value={form.amt6} onChange={(e) => set("amt6", e.target.value)} /></div>
          <div className="field"><label>ክፍያ የሚያበቃበት</label>
            <div>
              <select value={form.m} onChange={(e) => set("m", e.target.value)}>{monthOptions}</select>{" "}
              <input type="number" min="1" max="30" style={{ width: 66 }} value={form.d} onChange={(e) => set("d", e.target.value)} />{" "}
              <input type="number" min="1990" max="2100" style={{ width: 86 }} value={form.y} onChange={(e) => set("y", e.target.value)} />{" "}
              <button className="btn btn-save" disabled={busy} onClick={saveDate}>አስቀምጥ</button>
            </div>
          </div>

          <div className="pay drawer-actions" style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="paybtn" disabled={busy} onClick={() => recordPayment(3)}>3 ወር ተከፈለ</button>
              <button className="paybtn" disabled={busy} onClick={() => recordPayment(6)}>6 ወር ተከፈለ</button>
            </div>

            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-6m" style={{ flex: 1 }} disabled={busy} onClick={() => extendContract(6)}>
                የስድስት ወር ውል
              </button>
              <button className="btn btn-1y" style={{ flex: 1 }} disabled={busy} onClick={() => extendContract(12)}>
                የአንድ አመት ውል
              </button>
            </div>
            {t.prevContractEnd && (
              <button className="btn" style={{ background: "#fee2e2", color: "#991b1b", border: "1px solid #f87171" }} disabled={busy} onClick={revertContract}>
                ↩ የመጨረሻውን ውል ሰርዝ
              </button>
            )}

            <button className="btn btn-rent" disabled={busy} onClick={() => setShowIncrease((v) => !v)}>
              + አዲስ ኪራይ ጭማሪ
            </button>
            {showIncrease && (
              <div className="inc-box">
                <div className="field">
                  <label htmlFor="inc3">የ3 ወር ጭማሪ (ብር)</label>
                  <input id="inc3" type="number" inputMode="numeric" min="1" autoFocus value={inc3}
                    onChange={(e) => {
                      setInc3(e.target.value);
                      if (!inc6Touched) setInc6(e.target.value === "" ? "" : String(Number(e.target.value) * 2));
                    }} />
                </div>
                {t.amt6 != null && (
                  <div className="field">
                    <label htmlFor="inc6">የ6 ወር ጭማሪ (ብር)</label>
                    <input id="inc6" type="number" inputMode="numeric" min="0" value={inc6}
                      onChange={(e) => { setInc6(e.target.value); setInc6Touched(true); }} />
                  </div>
                )}
                {Number(inc3) > 0 && t.amt3 != null && (
                  <p className="inc-preview">
                    የ3 ወር ክፍያ፦ <b>{money(t.amt3)}</b> → <b>{money(t.amt3 + Number(inc3))}</b>
                    {t.amt6 != null && Number(inc6) >= 0 && inc6 !== "" && (
                      <><br />የ6 ወር ክፍያ፦ <b>{money(t.amt6)}</b> → <b>{money(t.amt6 + Number(inc6))}</b></>
                    )}
                  </p>
                )}
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-primary" disabled={busy} onClick={applyIncrease}>አረጋግጥ</button>
                  <button className="btn" disabled={busy} onClick={() => { setShowIncrease(false); setInc3(""); setInc6(""); setInc6Touched(false); }}>ይቅር</button>
                </div>
              </div>
            )}
            {t.prevAmt3 != null && (
              <button className="btn" style={{ background: "#fee2e2", color: "#991b1b", border: "1px solid #f87171" }} disabled={busy} onClick={revertIncrease}>
                ↩ የመጨረሻውን ጭማሪ ሰርዝ
              </button>
            )}

            {t.status !== "moved_out" && (
              <button className="btn" style={{ background: "#ef4444", color: "#fff", border: "none" }} disabled={busy} onClick={() => setShowMoveOutModal(true)}>
                ወጥቷል (Move Out)
              </button>
            )}
            {t.payments.length > 0 && (
              <button className="btn" disabled={busy} onClick={revertLast}>የመጨረሻውን ክፍያ ሰርዝ</button>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="field"><span className="muted">ውል የጀመረበት</span><span>{t.contractStart || "—"}</span></div>
          <div className="field"><span className="muted">ውል የሚያበቃበት</span><span>{t.contractEnd || "—"}</span></div>
          <div className="field"><span className="muted">ክፍያ (3 ወር)</span><span className="money">{money(t.amt3)}</span></div>
          <div className="field"><span className="muted">ክፍያ (6 ወር)</span><span className="money">{money(t.amt6)}</span></div>
        </>
      )}

      {showMoveOutModal && (
        <div style={{ background: "var(--bg-secondary)", padding: 12, borderRadius: 8, marginTop: 12, border: "1px solid var(--border)" }}>
          <h4 style={{ margin: "0 0 8px 0", color: "var(--late)" }}>ተከራይ ውል አቋርጦ መውጣቱን ያረጋግጡ</h4>
          <div className="field">
            <label>የወጡበት ቀን (የኢትዮጵያ አቆጣጠር)</label>
            <input placeholder="ለምሳሌ፦ መጋቢት 12/2019" value={checkoutDate} onChange={(e) => setCheckoutDate(e.target.value)} />
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button className="btn btn-primary" disabled={busy} onClick={handleMoveOut}>አዎ፣ ውል ጨርሶ ወጥቷል</button>
            <button className="btn" onClick={() => setShowMoveOutModal(false)}>ይቅር</button>
          </div>
        </div>
      )}

      <div className="hist">
        <h3>የክፍያ ታሪክ</h3>
        {t.payments.length === 0 ? (
          <p className="muted small">እስካሁን የተመዘገበ ክፍያ የለም።</p>
        ) : (
          <ul>
            {[...t.payments].reverse().map((p) => (
              <li key={p.id}>
                <span><b>{p.cycle} ወር</b> · {money(p.amount)}</span>
                <span className="muted small" style={{ textAlign: "right" }}>
                  {fmtEth({ y: p.from_y, m: p.from_m, d: p.from_d })} → {fmtEth({ y: p.to_y, m: p.to_m, d: p.to_d })}
                  <br />
                  {"የተመዘገበው "}{new Date(p.recorded_at).toLocaleDateString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {owner && (
        <button className="btn" style={{ marginTop: 16, color: "var(--late)" }} disabled={busy} onClick={deleteTenant}>
          ተከራይ ከመዝገብ ሰርዝ (Delete)
        </button>
      )}
    </>
  );
}

// ----------------------------------------------------------------------
// Main App Component
// ----------------------------------------------------------------------
export default function App() {
  const [session, setSession] = useState(undefined);
  const [userRole, setUserRole] = useState(null);
  const [changingPw, setChangingPw] = useState(false);
  const [settingMfa, setSettingMfa] = useState(false);
  const [aal, setAal] = useState(null); // { cur, next } assurance level (owner only)
  const [mfaTick, setMfaTick] = useState(0);
  const { tenants, loading, error, reload, savedAt } = useTenants();
  const online = useOnline();
  const [filters, setFilters] = useState({ floor: "all", status: "all", viewMode: "active", q: "" });
  const [drawer, setDrawer] = useState(null);
  const [toast, setToast] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [theme, setTheme] = useState("auto");
  const [recovery, setRecovery] = useState(() => /type=recovery/.test(window.location.hash));
  const toastTimer = useRef(null);

  useEffect(() => {
    async function fetchRole(uid) {
      try {
        const { data: profile, error } = await supabase.from("app_users").select("role").eq("id", uid).single();
        if (error || !profile) throw error || new Error("no profile");
        try { localStorage.setItem(ROLE_KEY, JSON.stringify({ uid, role: profile.role })); } catch { /* ignore */ }
        return safeRole(profile.role);
      } catch {
        try {
          const c = JSON.parse(localStorage.getItem(ROLE_KEY));
          if (c && c.uid === uid) return safeRole(c.role);
        } catch { /* ignore */ }
        return safeRole(null);
      }
    }
    supabase.auth.getSession().then(async ({ data }) => {
      setSession(data.session);
      if (data.session) setUserRole(await fetchRole(data.session.user.id));
    }).catch(() => setSession(null));

    const { data: sub } = supabase.auth.onAuthStateChange(async (event, s) => {
      if (event === "PASSWORD_RECOVERY") setRecovery(true);
      setSession(s);
      if (s) {
        setUserRole(await fetchRole(s.user.id));
      } else {
        setUserRole(null);
      }
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!session || userRole !== "owner") { setAal(null); return; }
    supabase.auth.mfa.getAuthenticatorAssuranceLevel().then(({ data }) => {
      setAal({ cur: data?.currentLevel || "aal1", next: data?.nextLevel || "aal1" });
    }).catch(() => setAal({ cur: "aal2", next: "aal2" })); // offline: session already passed 2FA on this device
  }, [session, userRole, mfaTick]);

  useEffect(() => {
    const el = document.documentElement;
    if (theme === "auto") el.removeAttribute("data-theme");
    else el.setAttribute("data-theme", theme);
  }, [theme]);

  const owner = !!session && userRole === "owner";

  function flash(msg, undoable, tenantId) {
    setToast({ msg, undoable, tenantId });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 6000);
  }

  async function openReceipt(tenant) {
    const { data: latest, error } = await supabase
      .from("payments")
      .select("*")
      .eq("tenant_id", tenant.id)
      .order("recorded_at", { ascending: false })
      .limit(1)
      .single();
    if (error || !latest) {
      flash("ደረሰኝ ማዘጋጀት አልተቻለም።", false);
      return;
    }
    setReceipt({
      tenant,
      payment: {
        total: latest.amount,
        receipt_no: "RCT-" + latest.id.slice(0, 8).toUpperCase(),
      },
    });
  }

  const floors = useMemo(() => {
    const set = new Set(tenants.map((t) => t.floor));
    return ["all", ...[...set].sort()];
  }, [tenants]);

  const scopedByViewMode = useMemo(() => {
    if (filters.viewMode === "archive") {
      return tenants.filter((t) => t.status === "moved_out");
    }
    return tenants.filter((t) => t.status !== "moved_out");
  }, [tenants, filters.viewMode]);

  const inFloorScope = useMemo(
    () => scopedByViewMode.filter((t) => filters.floor === "all" || t.floor === filters.floor),
    [scopedByViewMode, filters.floor]
  );

  const visible = useMemo(() => {
    const q = filters.q.toLowerCase();
    return inFloorScope.filter((t) => {
      const s = rentStatus(t);
      if (filters.status !== "all" && s.key !== filters.status) return false;
      if (q && !(`${t.name} ${t.room} ${t.phone}`).toLowerCase().includes(q)) return false;
      return true;
    });
  }, [inFloorScope, filters.status, filters.q]);

  const stats = useMemo(() => {
    let late = 0, soon = 0, paid = 0, expected = 0;
    for (const t of inFloorScope) {
      const k = rentStatus(t).key;
      if (k === "late") late++; else if (k === "soon") soon++; else if (k === "paid") paid++;
      expected += t.amt3 ?? t.amt6 ?? 0;
    }
    return { count: inFloorScope.length, late, soon, paid, expected };
  }, [inFloorScope]);

  function exportCsv() {
    const head = ["ተ.ቁ", "ስም", "ክፍል", "ወለል", "ስልክ", "ውል የሚያበቃበት", "ክፍያ የሚያበቃበት", "ሁኔታ", "ክፍያ 3 ወር", "ክፍያ 6 ወር"];
    const lines = [head.join(",")].concat(
      visible.map((t, i) => {
        const s = rentStatus(t);
        return [i + 1, t.name, t.room, t.floor, t.phone, t.contractEnd, fmtEth(t.payEnd), s.label, t.amt3 || "", t.amt6 || ""]
          .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",");
      })
    );
    const csv = "\ufeff" + lines.join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = "bereka-tenants.csv";
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
  }

  async function undoToast() {
    if (!toast?.undoable || !toast.tenantId) return;
    const { error } = await supabase.rpc("revert_last_payment", { p_tenant_id: toast.tenantId });
    if (error) flash(errText(error), false);
    else setToast(null);
  }

  const drawerTenant = drawer?.mode === "view" ? tenants.find((t) => t.id === drawer.tenantId) : null;
  useEffect(() => {
    if (drawer?.mode === "view" && !tenants.find((t) => t.id === drawer.tenantId)) setDrawer(null);
  }, [tenants, drawer]);

  const today = todayEth();

  if (session === undefined) return null;

  if (!session) {
    return <Login onDone={() => window.location.reload()} />;
  }

  if (recovery) {
    return <ResetPassword onDone={() => setRecovery(false)} />;
  }

  if (userRole === null) return null; // role still loading

  if (userRole === "owner") {
    if (aal === null) return null; // checking two-factor status
    if (aal.next === "aal2" && aal.cur !== "aal2") {
      return <MfaChallenge onDone={() => setMfaTick((t) => t + 1)} />;
    }
    if (settingMfa) {
      return <MfaSetup onDone={() => { setSettingMfa(false); setMfaTick((t) => t + 1); }} />;
    }
  }

  if (changingPw) {
    return <ChangePassword email={session.user.email} onDone={() => setChangingPw(false)} />;
  }

  if (userRole === "none") return <NoAccess />;

  if (userRole === "tenant") {
    return <TenantPortal tenants={tenants} loading={loading} onChangePw={() => setChangingPw(true)} />;
  }

  return (
    <div>
      <div className="wrap">
        <header className="top" style={{ borderBottom: "1px solid var(--border)", paddingBottom: 16, marginBottom: 20 }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: "1.5rem" }}>🏢</span>
              <h1>በረካ ህንፃ — የተከራዮች መዝገብ</h1>
            </div>
            <div className="sub" style={{ marginTop: 4 }}>
              ዛሬ <b>{fmtEth(today)} ዓ.ም</b> · አጠቃላይ የህንፃ ንብረት እና ተከራዮች አስተዳደር።
              <span className={`pill ${owner ? "ok" : "none"}`} style={{ marginInlineStart: 6 }}>
                {owner ? "የባለቤት ሁነታ (Owner)" : "የተመልካች ሁነታ (Viewer)"}
              </span>
            </div>
          </div>
          <div className="toolbtns">
            <button className="btn" onClick={exportCsv}>📥 CSV አውርድ</button>
            <button className="btn btn-ghost" onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}>🌓 ገጽታ</button>
            <button className="btn btn-ghost" onClick={() => setChangingPw(true)}>🔑 የይለፍ ቃል ይቀይሩ</button>
            {owner && <button className="btn btn-ghost" onClick={() => setSettingMfa(true)}>🔐 ባለ2 ደረጃ</button>}
            <button className="btn btn-logout" onClick={() => supabase.auth.signOut()}>ውጣ</button>
          </div>
        </header>

        {(!online || savedAt) && (
          <div role="status" style={{ background: "#FEF3C7", color: "#78350F", border: "1px solid #F59E0B", borderRadius: 10, padding: "10px 14px", marginBottom: 16, fontSize: "0.9rem" }}>
            📴 <b>ኦፍላይን ነዎት።</b> ለመጨረሻ ጊዜ የተቀመጠውን መረጃ እያዩ ነው
            {savedAt ? ` (${new Date(savedAt).toLocaleString()})` : ""}።
            {owner ? " ማስተካከል እና ክፍያ መመዝገብ ኢንተርኔት ሲመለስ ብቻ ይቻላል።" : ""}
          </div>
        )}

        {error && <div className="err" role="alert">መረጃ መጫን አልተቻለም፦ {errText(error)}</div>}

        <section className="stats">
          <div className="stat"><b>{stats.count}</b><span>{filters.viewMode === "archive" ? "የቀድሞ ተከራዮች" : "ንቁ ተከራዮች"}</span></div>
          <div className="stat"><b>{stats.late}</b><span>ያልተከፈለ</span></div>
          <div className="stat"><b>{stats.soon}</b><span>በ30 ቀን ውስጥ ያልቃል</span></div>
          <div className="stat"><b>{stats.paid}</b><span>የተከፈለ</span></div>
          <div className="stat accent"><b>{money(stats.expected)}</b><span>በአንድ ዙር የሚጠበቅ</span></div>
        </section>

        <div className="filterbar">
          <div className="filterrow">
            <div className="chips" role="group" aria-label="እይታ">
              <button type="button" className="chip" style={{ "--c": "#1F3864" }}
                aria-pressed={filters.viewMode === "active"}
                onClick={() => setFilters((s) => ({ ...s, viewMode: "active" }))}>
                ንቁ ተከራዮች (Active)
              </button>
              <button type="button" className="chip" style={{ "--c": "#8A5A2B" }}
                aria-pressed={filters.viewMode === "archive"}
                onClick={() => setFilters((s) => ({ ...s, viewMode: "archive" }))}>
                የቀድሞ ተከራዮች (Archive / Moved Out)
              </button>
            </div>

            {owner && filters.viewMode === "active" && (
              <button type="button" className="btn btn-primary btn-add" onClick={() => setDrawer({ mode: "add" })}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
                አዲስ ተከራይ ጨምር
              </button>
            )}
          </div>

          <div className="filterrow">
            <div className="chips" role="group" aria-label="ወለል">
              {floors.map((f) => (
                <button key={f} type="button" className="chip" style={floorStyle(f)}
                  aria-pressed={filters.floor === f}
                  onClick={() => setFilters((s) => ({ ...s, floor: f }))}>
                  {f === "all" ? "ሁሉም ወለል" : f}
                </button>
              ))}
            </div>

            {filters.viewMode === "active" && (
              <div className="chips" role="group" aria-label="ሁኔታ">
                {[["all", "ሁሉም ሁኔታ"], ["late", "ያልተከፈለ"], ["soon", "ሊያልቅ የቀረበ"], ["paid", "የተከፈለ"]].map(([k, label]) => (
                  <button key={k} type="button" className="chip" style={{ "--c": STATUS_STYLES[k] }}
                    aria-pressed={filters.status === k}
                    onClick={() => setFilters((s) => ({ ...s, status: k }))}>
                    {label}
                  </button>
                ))}
              </div>
            )}

            <div className="searchbox">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
              <input className="search" type="search" aria-label="ፈልግ"
                placeholder="በስም፣ በክፍል ቁጥር ወይም በስልክ ፈልግ..."
                value={filters.q} onChange={(e) => setFilters((s) => ({ ...s, q: e.target.value }))} />
            </div>
          </div>
        </div>

        <div className="tablecard" style={{ marginTop: 16 }}>
          <table>
            <thead>
              <tr>
                <th scope="col">ተ.ቁ</th>
                <th scope="col">ስም</th>
                <th scope="col">ክፍል / ሱቅ</th>
                <th scope="col">ወለል</th>
                <th scope="col">ስልክ</th>
                <th scope="col">ክፍያ የሚያበቃበት ቀን</th>
                <th scope="col">ሁኔታ</th>
                <th scope="col">ውል የሚያበቃበት</th>
                {owner && filters.viewMode === "active" && <th scope="col" style={{ textAlign: "left" }}>ክፍያ መዝግብ</th>}
              </tr>
            </thead>
            <tbody>
              {visible.map((t, i) => {
                const s = rentStatus(t);
                return (
                  <tr className="row" key={t.id}>
                    <td data-label="ተ.ቁ">{i + 1}</td>
                    <td className="name" data-label="ስም">
                      <button className="link" onClick={() => setDrawer({ mode: "view", tenantId: t.id })}>{t.name}</button>
                      {t.status === "moved_out" && <span style={{ fontSize: "0.75rem", color: "var(--late)", marginLeft: 6 }}>(ወጥቷል)</span>}
                    </td>
                    <td data-label="ክፍል">{t.room || "—"}</td>
                    <td data-label="ወለል">{t.floor}</td>
                    <td className="money" data-label="ስልክ">
                      {t.phone ? <a className="link" href={`tel:0${t.phone}`}>0{t.phone}</a> : "—"}
                    </td>
                    <td data-label="ክፍያ የሚያበቃበት">{fmtEth(t.payEnd)}</td>
                    <td data-label="ሁኔታ">
                      <span className={`pill ${s.cls}`}>{s.label}</span>
                    </td>
                    <td data-label="ውል የሚያበቃበት">{t.contractEnd || "—"}</td>
                    {owner && filters.viewMode === "active" && (
                      <td>
                        <div className="pay">
                          <PayButton tenant={t} cycle={3} onFlash={flash} onSaved={reload} onPaid={openReceipt} />
                          <PayButton tenant={t} cycle={6} onFlash={flash} onSaved={reload} onPaid={openReceipt} />
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!loading && visible.length === 0 && (
            <div className="empty">በዚህ ማጣሪያ የተከራይ መዝገብ አልተገኘም።</div>
          )}
        </div>

        <footer>ቀኖች በኢትዮጵያ ዘመን አቆጣጠር ናቸው። ወር = 30 ቀን ሆኖ ይሰላል።</footer>
      </div>

      {drawer && (
        <>
          <div className="scrim open" onClick={() => setDrawer(null)} />
          <aside className={`drawer open`} role="dialog" aria-modal="true" aria-labelledby="drawerTitle">
            <button className="btn close" aria-label="ዝጋ" onClick={() => setDrawer(null)}>✕</button>
            <div>
              {drawer.mode === "add" && (
                <Drawer mode="add" owner={owner} floors={floors}
                  defaultFloor={filters.floor !== "all" ? filters.floor : floors[1]}
                  onClose={() => setDrawer(null)} onSaved={reload} onFlash={flash} onPaid={openReceipt} />
              )}
              {drawer.mode === "view" && drawerTenant && (
                <Drawer mode="view" tenant={drawerTenant} owner={owner} floors={floors}
                  onClose={() => setDrawer(null)} onSaved={reload} onFlash={flash} onPaid={openReceipt} />
              )}
            </div>
          </aside>
        </>
      )}

      {toast && (
        <div className="toast show" role="status" aria-live="polite">
          <span>{toast.msg}</span>
          {toast.undoable && <button onClick={undoToast}>መልስ</button>}
        </div>
      )}

      {receipt && (
        <ReceiptModal tenant={receipt.tenant} payment={receipt.payment} onClose={() => setReceipt(null)} />
      )}
    </div>
  );
}

function PayButton({ tenant, cycle, onFlash, onSaved, onPaid }) {
  const [busy, setBusy] = useState(false);
  const amt = cycle === 3 ? tenant.amt3 : tenant.amt6;
  async function click() {
    if (!confirmPayment(tenant, cycle, onFlash)) return; setBusy(true);
    const { data, error } = await supabase.rpc("record_payment", { p_tenant_id: tenant.id, p_cycle: cycle });
    setBusy(false);
    if (error) onFlash(errText(error), false);
    else {
      onFlash(`${tenant.name} · ${cycle} ወር ተመዝግቧል። አዲስ ማብቂያ ${fmtEth({ y: data.pay_end_y, m: data.pay_end_m, d: data.pay_end_d })}`, true, tenant.id);
      onSaved();
      onPaid(tenant);
    }
  }
  return (
    <button className="paybtn" disabled={busy} onClick={click} title={amt != null ? money(amt) : "መጠን አልተመዘገበም"}>
      {cycle} ወር ተከፈለ
    </button>
  );
}