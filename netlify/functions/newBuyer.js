import axios from "axios";
import { randomUUID } from "node:crypto";
import "dotenv/config";

// PRIMARY store: Supabase. Publishable key is committed on purpose — it is
// public by design and row-level security only permits INSERT with it.
const SUPABASE_URL =
  process.env.SUPABASE_URL || "https://ltpiqfgtfdzlgtqdghle.supabase.co";
const SUPABASE_PUBLISHABLE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  "sb_publishable_MIw-hDdAugdp8ZWpw__t-w_-d8wxhK8";

// Best-effort mirrors. The sheet counts toward success; Netlify Forms is
// opportunistic only (the SPA catch-all can fake a 200 for it).
const GOOGLE_SCRIPT_URL = process.env.REACT_APP_GOOGLE_APPS_SCRIPT_URL_BUYER;
const NETLIFY_FORMS_ORIGIN = process.env.URL || "https://hendrixventures.com";

const SINK_TIMEOUT_MS = 3500;
// Time on the page, from navigation: the form sits below the fold, so a person
// takes far longer than this to reach it and fill it in.
const MIN_FILL_TIME_MS = 3000;

const isUpper = (c) => c >= "A" && c <= "Z";

// "tmEPfHRhKlnimUMZ": capitals scattered through a word. "McDonald",
// "DeLaCruz" and caps lock ("sMITH") pass; a full name typed with no spaces
// ("DeAndreMcCoy") can trip it, and is then kept, as below.
function machineMadeWord(w) {
  let innerCaps = 0;
  let flips = 0;
  for (let i = 1; i < w.length; i++) {
    if (isUpper(w[i])) innerCaps++;
    if (isUpper(w[i]) !== isUpper(w[i - 1])) flips++;
  }
  return innerCaps >= 3 && flips >= 4;
}

const machineMadeName = (name) =>
  String(name).split(/[^A-Za-z]+/).some(machineMadeWord);

// Gmail ignores dots, so "co.l.ed.o.07.t.re.yno.ld.s@gmail.com" is a bot
// minting new addresses for one inbox; people rarely type more than two.
function dotStuffedGmail(email) {
  const [local, domain] = String(email).toLowerCase().split("@");
  if (domain !== "gmail.com" && domain !== "googlemail.com") return false;
  return (local.match(/\./g) || []).length >= 4;
}

/**
 * Why a signup looks like a bot, or null. Every bot signup through
 * 2026-12-19 had a random mixed-case name and a dot-stuffed gmail address.
 */
export function screenSignup(b) {
  if (typeof b.fax === "string" && b.fax.trim() !== "") return "honeypot";
  const fillTimeMs = Number(b.fillTimeMs);
  if (!Number.isFinite(fillTimeMs) || fillTimeMs < MIN_FILL_TIME_MS) return "fill time";
  if (machineMadeName(b.firstName) || machineMadeName(b.lastName)) return "machine-made name";
  if (dotStuffedGmail(b.email)) return "dot-stuffed gmail";
  return null;
}

// ⚖ The buyer form's required box, as shown by src/islands/BuyerSignup.tsx
// (tests/consent-sync.test.mjs fails if they differ). Calls and emails only.
export const BUYER_CONSENT_TEXT =
  "I agree to receive calls and emails from Hendrix Ventures Group LLC about investment inventory.";

// ⚖ The two optional texting boxes below it, the investor deal-texts
// campaign: deal alerts (marketing) and deal updates (informational). Same
// rule: copies of src/data/consent.ts, so the record names the exact wording
// and version the buyer saw for each box, ticked or not.
export const BUYER_DEAL_ALERTS_CONSENT_VERSION = "2026-11-11.1";
export const BUYER_DEAL_ALERTS_CONSENT_TEXT =
  "I agree to receive recurring promotional text messages from Hendrix Ventures Group LLC with deal alerts about investment properties we have available, at the number provided. Msg frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help. Deal alerts are optional and not required to join the buyer list.";
export const BUYER_DEAL_UPDATES_CONSENT_VERSION = "2026-11-11.1";
export const BUYER_DEAL_UPDATES_CONSENT_TEXT =
  "I agree to receive text messages from Hendrix Ventures Group LLC with updates on deals I respond to, such as walkthrough times and offer status, at the number provided. Msg frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help. Deal updates are optional and not required to join the buyer list.";

export const handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      body: "Method Not Allowed",
    };
  }

  try {
    const buyerData = JSON.parse(event.body);
    if (!buyerData || typeof buyerData !== "object") {
      return {
        statusCode: 400,
        body: JSON.stringify({ message: "Invalid buyer data" }),
      };
    }

    // BuyerForm sends the phone as `number` (legacy CRM naming); accept
    // `contact` too so nothing breaks if the client is ever cleaned up.
    const contact = buyerData.number || buyerData.contact;
    const requiredString = (v) => typeof v === "string" && v.trim() !== "";
    const missing = [];
    if (!requiredString(buyerData.firstName)) missing.push("firstName");
    if (!requiredString(buyerData.lastName)) missing.push("lastName");
    if (!requiredString(contact)) missing.push("number");
    if (!requiredString(buyerData.email)) missing.push("email");
    if (buyerData.consentMarketing !== true) missing.push("consent");
    if (missing.length > 0) {
      return {
        statusCode: 400,
        body: JSON.stringify({ message: "Invalid buyer data", missing }),
      };
    }

    // Shared by the website's record and dotato's, so the two can be matched;
    // dotato also uses it to recognise a redelivery.
    const submissionId = randomUUID();
    // Read per call so a deploy can switch it on without a code change.
    const dotatoUrl = process.env.DOTATO_BUYERS_WEBHOOK_URL;
    const screened = screenSignup(buyerData);
    // Only a literal true is a yes, box by box. The same fields go to both
    // records, so the website's row and dotato's card can be compared.
    const textConsents = {
      consentDealAlerts: buyerData.consentDealAlerts === true,
      dealAlertsConsentVersion: BUYER_DEAL_ALERTS_CONSENT_VERSION,
      dealAlertsConsentText: BUYER_DEAL_ALERTS_CONSENT_TEXT,
      consentDealUpdates: buyerData.consentDealUpdates === true,
      dealUpdatesConsentVersion: BUYER_DEAL_UPDATES_CONSENT_VERSION,
      dealUpdatesConsentText: BUYER_DEAL_UPDATES_CONSENT_TEXT,
    };

    const postSupabase = () =>
      axios.post(
        `${SUPABASE_URL}/rest/v1/investor_signups`,
        {
          first_name: buyerData.firstName,
          last_name: buyerData.lastName,
          contact,
          email: buyerData.email,
          market: buyerData.market || null,
          buyer_type: buyerData.buyerType || null,
          user_agent: event.headers["user-agent"] || null,
          ip: event.headers["x-nf-client-connection-ip"] || null,
          raw: {
            ...buyerData,
            submissionId,
            consentText: BUYER_CONSENT_TEXT,
            ...textConsents,
            ...(screened ? { screened } : {}),
          },
        },
        {
          headers: {
            apikey: SUPABASE_PUBLISHABLE_KEY,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          timeout: SINK_TIMEOUT_MS,
        }
      );

    const postSheet = () =>
      axios.post(
        GOOGLE_SCRIPT_URL,
        {
          ...buyerData,
          consentDealAlerts: textConsents.consentDealAlerts,
          consentDealUpdates: textConsents.consentDealUpdates,
        },
        {
          headers: { "Content-Type": "application/json" },
          timeout: SINK_TIMEOUT_MS,
        }
      );

    const postNetlifyForm = () =>
      axios.post(
        `${NETLIFY_FORMS_ORIGIN}/`,
        new URLSearchParams({
          "form-name": "investor-signup",
          firstName: buyerData.firstName,
          lastName: buyerData.lastName,
          contact,
          email: buyerData.email,
          market: buyerData.market || "",
          buyerType: buyerData.buyerType || "",
        }).toString(),
        {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          timeout: SINK_TIMEOUT_MS,
        }
      );

    // Opportunistic like the Netlify form: never part of the success decision,
    // because the website's own store is the source of truth.
    const postDotato = () =>
      axios.post(
        dotatoUrl,
        {
          submissionId,
          firstName: buyerData.firstName,
          lastName: buyerData.lastName,
          phone: contact,
          email: buyerData.email,
          buyerType: buyerData.buyerType || null,
          consentCallsEmail: true,
          consentText: BUYER_CONSENT_TEXT,
          ...textConsents,
          // dotato's ingest (lib/hvg-buyers/ingest.ts) reads one
          // texting box from these three fields and records a tick as a yes.
          // They carry the deal-alerts box only, so a deal-updates yes is never
          // filed as a yes to marketing. Drop them once dotato reads both boxes.
          consentTexts: textConsents.consentDealAlerts,
          textConsentVersion: BUYER_DEAL_ALERTS_CONSENT_VERSION,
          textConsentText: BUYER_DEAL_ALERTS_CONSENT_TEXT,
          receivedAt: new Date().toISOString(),
        },
        {
          headers: { "Content-Type": "application/json" },
          timeout: SINK_TIMEOUT_MS,
        }
      );

    // Kept in the website's own record, marked, so a real buyer screened by
    // mistake can be found (raw->>'screened' is not null) and added by hand;
    // sent nowhere else. A bot learns nothing.
    if (screened) {
      console.warn("Buyer signup screened as a bot:", screened, submissionId);
      try {
        await postSupabase();
      } catch (err) {
        console.error("Supabase insert of a screened signup failed:", err && err.message);
      }
      return { statusCode: 200, body: JSON.stringify({ message: "Success" }) };
    }

    const [storeResult, sheetResult, , dotatoResult] = await Promise.allSettled([
      postSupabase(),
      GOOGLE_SCRIPT_URL ? postSheet() : Promise.resolve("skipped"),
      postNetlifyForm(),
      dotatoUrl ? postDotato() : Promise.resolve("skipped"),
    ]);
    if (dotatoResult.status === "rejected") {
      console.warn(
        "dotato buyer mirror failed:",
        dotatoResult.reason && dotatoResult.reason.message
      );
    }

    const stored = storeResult.status === "fulfilled";
    if (!stored) {
      const r = storeResult.reason;
      console.error(
        "Supabase insert failed:",
        r && r.response
          ? `${r.response.status} ${JSON.stringify(r.response.data)}`
          : r && r.message
      );
    }
    const sheetMirrored =
      Boolean(GOOGLE_SCRIPT_URL) && sheetResult.status === "fulfilled";
    if (GOOGLE_SCRIPT_URL && !sheetMirrored) {
      console.warn(
        "Buyer sheet mirror failed:",
        sheetResult.reason && sheetResult.reason.message
      );
    }

    if (stored || sheetMirrored) {
      return {
        statusCode: 200,
        body: JSON.stringify({ message: "Success" }),
      };
    }
    console.error("All verifiable buyer destinations failed");
    return {
      statusCode: 500,
      body: JSON.stringify({ message: "Error" }),
    };
  } catch (error) {
    console.error("Error handling buyer signup:", error);
    return {
      statusCode: 500,
      body: JSON.stringify({ message: "Error" }),
    };
  }
};
