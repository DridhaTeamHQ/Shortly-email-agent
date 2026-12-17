// _shared/send-guard.ts
// Pre-send protection for the SES sending reputation.
//
// WHY THIS EXISTS: the previous SES account was suspended at a 15.51% bounce
// rate (AWS reviews at 5%, suspends at 10%). It built up invisibly because no
// bounce feedback was ever recorded -- 21,572 sends produced 0 delivery
// events, 0 bounce events, and 0 suppressed addresses, while every send
// reported 100% success. Nothing in the send path could tell "SES accepted it"
// from "it reached a human".
//
// Three independent brakes, each of which can stop a send on its own:
//
//   1. VERIFIED-ONLY GATE  -- only addresses that passed verification are
//      emailed. Default ON. If the list has not been verified yet, a send
//      reaches nobody rather than risking the account. That is the intended
//      failure mode: silence is recoverable, a second suspension is not.
//
//   2. DOMAIN HOLD         -- named domains are excluded regardless of their
//      verification verdict. Verification proves a DOMAIN accepts mail (it has
//      MX records); it cannot prove an individual MAILBOX exists. A domain
//      carrying hundreds of addresses can pass verification and still bounce
//      every one of them, so a suspect segment stays held until a small test
//      batch proves it.
//
//   3. BOUNCE CIRCUIT BREAKER -- refuses to start when the recently observed
//      bounce rate is at or above the abort threshold, OR when mail has
//      recently been sent and NO feedback came back at all (which is the exact
//      signature of the broken feedback loop that hid the 15.51%).
//
//      Note the asymmetry: "no events AND no recent sends" is a cold start,
//      not a fault, so it is allowed. Blocking it instead would deadlock --
//      events only exist once mail flows, so requiring events before the first
//      send makes the first send impossible.
//
// All limits are env-tunable so warm-up can be widened without a redeploy:
//   SEND_REQUIRE_VERIFIED   "0" disables the verified-only gate (default on)
//   SEND_HOLD_DOMAINS       comma-separated domains to exclude, e.g. "a.com,b.com"
//   SEND_MAX_PER_RUN        cap recipients per invocation ("0"/unset = no cap)
//   SEND_BOUNCE_ABORT_PCT   abort at/above this HARD-bounce % (default 2 -- the
//                           figure committed to AWS; SES reviews at 5%)
//   SEND_COMPLAINT_ABORT_PCT abort at/above this spam-complaint % (default 0.08;
//                           SES reviews at 0.1%)
//   SEND_COMPLAINT_MIN_DELIVERED  deliveries needed before the complaint rate
//                           is trusted -- one complaint in 50 is noise (default 500)
//   SEND_BOUNCE_WINDOW_DAYS lookback for both rates (default 7)
//   SEND_BLIND_MIN_SENDS    recent sends with zero feedback that count as a
//                           broken loop rather than a cold start (default 50)
//   SEND_ALLOW_BLIND        "1" permits sending with no bounce data recorded
//   SEND_ALWAYS_INCLUDE     emails and/or whole domains (comma/space/newline
//                           separated) that are sent to on top of the cap and
//                           despite the domain hold -- e.g. the team, during
//                           warm-up. Invalid or unverified addresses are
//                           still held.

export type Recipient = {
  email: string;
  verification_status?: string | null;
};

export type ScreenCounts = {
  considered: number;
  sending: number;
  held_unverified: number;
  held_invalid: number;
  held_domain: number;
  held_over_cap: number;
  always_included: number;
};

const flag = (name: string, fallback: string) => (Deno.env.get(name) ?? fallback).trim();
const num = (name: string, fallback: number) => {
  const parsed = Number(flag(name, String(fallback)));
  return Number.isFinite(parsed) ? parsed : fallback;
};

function holdDomains(): Set<string> {
  return new Set(
    flag("SEND_HOLD_DOMAINS", "")
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
  );
}

// Entries are full addresses ("a@b.com") or whole domains ("b.com" / "@b.com").
function alwaysInclude(): { emails: Set<string>; domains: Set<string> } {
  const emails = new Set<string>();
  const domains = new Set<string>();
  for (const raw of flag("SEND_ALWAYS_INCLUDE", "").split(/[\s,;]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith("@")) domains.add(entry.slice(1));
    else if (entry.includes("@")) emails.add(entry);
    else domains.add(entry);
  }
  return { emails, domains };
}

/**
 * Apply the verified-only gate, the domain hold, and the per-run cap.
 * Addresses in SEND_ALWAYS_INCLUDE (and `alsoInclude`, the owner's named domain
 * mails) skip the domain hold and the cap.
 * Pure and synchronous: callers can log the counts before committing to a send.
 */
export function screenRecipients<T extends Recipient>(rows: T[], alsoInclude: Set<string> = new Set()): { send: T[]; counts: ScreenCounts } {
  const requireVerified = flag("SEND_REQUIRE_VERIFIED", "1") !== "0";
  const held = holdDomains();
  const cap = num("SEND_MAX_PER_RUN", 0);
  const always = alwaysInclude();

  const counts: ScreenCounts = {
    considered: rows.length,
    sending: 0,
    held_unverified: 0,
    held_invalid: 0,
    held_domain: 0,
    held_over_cap: 0,
    always_included: 0,
  };

  const included: T[] = [];
  const eligible: T[] = [];
  for (const row of rows) {
    const verdict = String(row.verification_status ?? "unverified");
    // A verified-invalid address is never emailed, gate on or off: it is known
    // to be undeliverable and every attempt is a bounce charged to the domain.
    if (verdict === "invalid") {
      counts.held_invalid++;
      continue;
    }
    if (requireVerified && verdict !== "valid") {
      counts.held_unverified++;
      continue;
    }
    const email = String(row.email ?? "").trim().toLowerCase();
    const domain = email.split("@")[1] ?? "";
    if (always.emails.has(email) || always.domains.has(domain) || alsoInclude.has(email)) {
      included.push(row);
      continue;
    }
    if (held.has(domain)) {
      counts.held_domain++;
      continue;
    }
    eligible.push(row);
  }

  const capped = cap > 0 ? eligible.slice(0, cap) : eligible;
  const send = [...included, ...capped];
  counts.held_over_cap = eligible.length - capped.length;
  counts.always_included = included.length;
  counts.sending = send.length;
  return { send, counts };
}

export type BounceCheck = {
  ok: boolean;
  rate: number | null;      // hard-bounce percent, null when nothing has been measured
  complaintRate?: number;   // complaints as a percent of deliveries
  blockedBySes?: number;    // sends SES stopped itself (Auto Validation / suppression list)
  delivered: number;
  bounced: number;
  complained: number;
  blind: boolean;           // true when no SES events have ever been recorded
  statsSource?: "live" | "snapshot" | "legacy" | "none"; // where the numbers came from
  reason?: string;
};

/**
 * Read the recently observed bounce rate from the SES event log.
 *
 * `blind: true` means the feedback loop is not delivering events, which is the
 * condition that hid the previous 15.51% bounce rate. Treated as unsafe unless
 * SEND_ALLOW_BLIND=1.
 */
// Typed as `any` to match the rest of the shared helpers: the Postgrest builder
// is a thenable chain, not a Promise, and pinning its generics here only
// couples this guard to a supabase-js version.
// deno-lint-ignore no-explicit-any
export async function checkBounceRate(supabase: any): Promise<BounceCheck> {
  const abortPct = num("SEND_BOUNCE_ABORT_PCT", 2);
  const complaintAbortPct = num("SEND_COMPLAINT_ABORT_PCT", 0.08);
  const complaintMinDelivered = num("SEND_COMPLAINT_MIN_DELIVERED", 500);
  const windowDays = num("SEND_BOUNCE_WINDOW_DAYS", 7);
  const allowBlind = flag("SEND_ALLOW_BLIND", "0") === "1";
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();

  // One database call for all five numbers (send_guard_stats). The old path
  // asked four separate count questions; on cold mornings they ran past the
  // API's 8 s statement_timeout, came back as null, were read as 0, and the
  // "sent but silent" rule then blocked the whole 9:00 send. A read failure is
  // now an ERROR (fail closed, honest reason), never a zero.
  let stats: GuardStats;
  try {
    stats = await readGuardStats(supabase, since, windowDays);
  } catch (error) {
    // Never let a telemetry read failure become a silent green light.
    return {
      ok: allowBlind,
      rate: null,
      delivered: 0,
      bounced: 0,
      complained: 0,
      blind: true,
      statsSource: "none",
      reason: `could not read send telemetry: ${String(error).slice(0, 300)}`,
    };
  }
  const { delivered, bounced, complained, blockedBySes, recentSends } = stats;

  const total = delivered + bounced;
  if (total === 0) {
    // Cold start (nothing sent recently) is fine -- allow it, or the first send
    // after wiring could never run. Sent-but-silent is the dangerous case.
    const blindThreshold = num("SEND_BLIND_MIN_SENDS", 50);
    const sentButSilent = recentSends >= blindThreshold;
    return {
      ok: allowBlind || !sentButSilent,
      rate: null,
      delivered,
      bounced,
      complained,
      blind: true,
      statsSource: stats.source,
      reason: sentButSilent && !allowBlind
        ? `${recentSends} messages were sent in the last ${windowDays} days and NOT ONE ` +
          `delivery or bounce event came back. That is the broken-feedback signature that let a ` +
          `15.51% bounce rate build up unseen. Wire the SES event destination to the email-events ` +
          `function (see ses-setup-events), or set SEND_ALLOW_BLIND=1 to override deliberately.`
        : `no SES events recorded yet, and only ${recentSends} recent sends -- treating as a cold ` +
          `start. Watch email_events after this run; if it stays empty, the feedback loop is broken.`,
    };
  }

  const rate = (bounced / total) * 100;
  const complaintRate = delivered > 0 ? (complained / delivered) * 100 : 0;
  const complaintsTrip = delivered >= complaintMinDelivered && complaintRate >= complaintAbortPct;
  const bouncesTrip = rate >= abortPct;
  return {
    ok: !bouncesTrip && !complaintsTrip,
    rate: Number(rate.toFixed(2)),
    complaintRate: Number(complaintRate.toFixed(3)),
    blockedBySes,
    delivered,
    bounced,
    complained,
    blind: false,
    statsSource: stats.source,
    reason: bouncesTrip
      ? `hard-bounce rate ${rate.toFixed(2)}% is at or above the ${abortPct}% abort threshold ` +
        `(SES reviews at 5%). Clean the list before sending again.`
      : complaintsTrip
      ? `spam-complaint rate ${complaintRate.toFixed(3)}% is at or above the ${complaintAbortPct}% ` +
        `abort threshold (SES reviews at 0.1%). Stop and check which batch the complaints came from.`
      : undefined,
  };
}

// ---- guard telemetry reads ------------------------------------------------

export type GuardStats = {
  delivered: number;
  bounced: number;
  complained: number;
  blockedBySes: number;
  recentSends: number;
  source: "live" | "snapshot" | "legacy";
};

const PREVENTED_SUBS = ["EmailValidationSuppressed", "OnAccountSuppressionList", "Suppressed"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// deno-lint-ignore no-explicit-any
function statsFromJson(j: any, source: GuardStats["source"]): GuardStats {
  const n = (v: unknown) => {
    const x = Number(v);
    if (!Number.isFinite(x)) throw new Error(`bad guard stat value: ${String(v)}`);
    return x;
  };
  return {
    delivered: n(j?.delivered),
    bounced: n(j?.bounced),
    complained: n(j?.complained),
    blockedBySes: n(j?.blocked_by_ses),
    recentSends: n(j?.recent_sends),
    source,
  };
}

/**
 * Read the guard's numbers, in this order:
 *   1. live   -- RPC send_guard_stats (one call, indexed), retried with backoff
 *   2. snapshot -- send_guard_snapshot, refreshed every 15 min by pg_cron
 *                 (08:45 IST run = the "check before 9"); used only if fresh
 *                 and for the same lookback window
 *   3. legacy -- the old separate counts, used only if the RPC is not deployed
 * Throws if none of them gives real numbers. Never returns made-up zeros.
 */
// deno-lint-ignore no-explicit-any
export async function readGuardStats(supabase: any, since: string, windowDays: number): Promise<GuardStats> {
  const tries = Math.max(1, num("SEND_GUARD_RETRIES", 3));
  const waitMs = Math.max(0, num("SEND_GUARD_RETRY_WAIT_MS", 3000));
  const maxAgeMin = num("SEND_GUARD_SNAPSHOT_MAX_AGE_MIN", 60);
  const problems: string[] = [];
  let rpcMissing = false;
  let liveFailures = 0;
  let lastLiveError = "";

  // 1) live
  for (let i = 0; i < tries; i++) {
    const { data, error } = await supabase.rpc("send_guard_stats", { p_since: since });
    if (!error && data) {
      try {
        return statsFromJson(data, "live");
      } catch (e) {
        problems.push(String(e));
        break;
      }
    }
    lastLiveError = error?.message ?? "empty reply";
    liveFailures++;
    // PGRST202 = function not found (migration not applied yet): no point retrying.
    if (error?.code === "PGRST202") {
      rpcMissing = true;
      break;
    }
    if (i < tries - 1) await sleep(waitMs * (i + 1));
  }
  if (liveFailures > 0) {
    problems.push(`live: ${liveFailures} tries failed (${lastLiveError.slice(0, 80)})`);
  }

  // 2) snapshot
  const { data: snap, error: snapErr } = await supabase
    .from("send_guard_snapshot")
    .select("window_days,stats,computed_at")
    .eq("id", 1)
    .maybeSingle();
  if (snapErr) {
    problems.push(`snapshot: ${snapErr.message}`);
  } else if (!snap) {
    problems.push("snapshot: none stored");
  } else {
    const ageMin = (Date.now() - Date.parse(snap.computed_at)) / 60000;
    if (snap.window_days !== windowDays) {
      problems.push(`snapshot: window ${snap.window_days}d != ${windowDays}d`);
    } else if (!(ageMin <= maxAgeMin)) {
      problems.push(`snapshot: ${Math.round(ageMin)} min old (max ${maxAgeMin})`);
    } else {
      return statsFromJson(snap.stats, "snapshot");
    }
  }

  // 3) legacy separate counts -- only while the RPC is not deployed.
  if (rpcMissing) {
    const PREVENTED = `(${PREVENTED_SUBS.join(",")})`;
    const countOf = async (kind: "delivery" | "bounce" | "complaint" | "prevented"): Promise<number> => {
      let q = supabase.from("email_events").select("id", { count: "exact", head: true }).gte("received_at", since);
      if (kind === "bounce") {
        q = q.eq("event_type", "bounce").eq("bounce_type", "Permanent")
          .or(`bounce_sub.is.null,bounce_sub.not.in.${PREVENTED}`);
      } else if (kind === "prevented") {
        q = q.eq("event_type", "bounce").in("bounce_sub", PREVENTED_SUBS);
      } else {
        q = q.eq("event_type", kind);
      }
      const { count, error } = await q;
      if (error || count == null) throw new Error(`${kind} count failed: ${error?.message ?? "no count"}`);
      return count;
    };
    const { count: sends, error: sendErr } = await supabase
      .from("article_deliveries").select("id", { count: "exact", head: true }).gte("created_at", since);
    if (sendErr || sends == null) throw new Error(`send count failed: ${sendErr?.message ?? "no count"}`);
    const [delivered, bounced, complained, blockedBySes] = await Promise.all([
      countOf("delivery"), countOf("bounce"), countOf("complaint"), countOf("prevented"),
    ]);
    return { delivered, bounced, complained, blockedBySes, recentSends: sends, source: "legacy" };
  }

  throw new Error(problems.join("; ").slice(0, 400));
}
