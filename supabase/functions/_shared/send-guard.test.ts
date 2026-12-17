// Run: npx -y deno test --allow-env supabase/functions/_shared/send-guard.test.ts
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { checkBounceRate } from "./send-guard.ts";

Deno.env.set("SEND_GUARD_RETRY_WAIT_MS", "0"); // no real waiting in tests

type RpcReply = { data: unknown; error: { message: string; code?: string } | null };

// Minimal fake of the bits of supabase-js the guard touches.
function fakeDb(opts: {
  rpc: RpcReply[];                          // replies for each send_guard_stats call, in order
  snapshot?: { window_days: number; stats: unknown; computed_at: string } | null;
  snapshotError?: string;
  legacyCounts?: Record<string, number | null>;
}) {
  let rpcCalls = 0;
  const db = {
    get rpcCalls() { return rpcCalls; },
    rpc(name: string) {
      assertEquals(name, "send_guard_stats");
      const r = opts.rpc[Math.min(rpcCalls, opts.rpc.length - 1)];
      rpcCalls++;
      return Promise.resolve(r);
    },
    from(table: string) {
      // chainable builder; resolves differently per table
      const filters: string[] = [];
      const b: any = {
        select: () => b, eq: (_c: string, v: string) => { filters.push(String(v)); return b; },
        gte: () => b, or: () => b, in: () => { filters.push("prevented"); return b; },
        maybeSingle: () => Promise.resolve(
          opts.snapshotError
            ? { data: null, error: { message: opts.snapshotError } }
            : { data: opts.snapshot ?? null, error: null },
        ),
        then: (res: (v: unknown) => void) => {
          const key = table === "article_deliveries" ? "sends"
            : filters.includes("prevented") ? "prevented"
            : filters.includes("Permanent") ? "bounce"
            : filters[0];
          const c = opts.legacyCounts?.[key];
          res(c == null
            ? { count: null, error: { message: "canceling statement due to statement timeout" } }
            : { count: c, error: null });
        },
      };
      return b;
    },
  };
  return db;
}

const REAL = { delivered: 17730, bounced: 0, complained: 0, blocked_by_ses: 0, recent_sends: 17807 };
const TIMEOUT = { data: null, error: { message: "canceling statement due to statement timeout", code: "57014" } };

Deno.test("normal day: one live call, send allowed", async () => {
  const db = fakeDb({ rpc: [{ data: REAL, error: null }] });
  const r = await checkBounceRate(db);
  assert(r.ok);
  assertEquals(r.statsSource, "live");
  assertEquals(r.delivered, 17730);
  assertEquals(db.rpcCalls, 1);
});

Deno.test("slow 9 AM: first try times out, second try works", async () => {
  const db = fakeDb({ rpc: [TIMEOUT, { data: REAL, error: null }] });
  const r = await checkBounceRate(db);
  assert(r.ok);
  assertEquals(r.statsSource, "live");
  assertEquals(db.rpcCalls, 2);
});

Deno.test("17 Dec case: live keeps timing out -> uses fresh 8:45 snapshot, send allowed", async () => {
  const db = fakeDb({
    rpc: [TIMEOUT],
    snapshot: { window_days: 7, stats: REAL, computed_at: new Date(Date.now() - 15 * 60000).toISOString() },
  });
  const r = await checkBounceRate(db);
  assert(r.ok, r.reason);
  assertEquals(r.statsSource, "snapshot");
  assertEquals(db.rpcCalls, 3);
});

Deno.test("everything fails -> still BLOCKS (safe), honest reason, not fake zeros", async () => {
  const db = fakeDb({
    rpc: [TIMEOUT],
    snapshot: { window_days: 7, stats: REAL, computed_at: new Date(Date.now() - 5 * 3600000).toISOString() },
  });
  const r = await checkBounceRate(db);
  assert(!r.ok);
  assertEquals(r.statsSource, "none");
  assertStringIncludes(r.reason ?? "", "could not read send telemetry");
  assertStringIncludes(r.reason ?? "", "min old");
});

Deno.test("snapshot for a different window is not used", async () => {
  const db = fakeDb({
    rpc: [TIMEOUT],
    snapshot: { window_days: 14, stats: REAL, computed_at: new Date().toISOString() },
  });
  const r = await checkBounceRate(db);
  assert(!r.ok);
  assertStringIncludes(r.reason ?? "", "window 14d");
});

Deno.test("safety rules unchanged: 2% hard bounces still blocks", async () => {
  const bad = { ...REAL, delivered: 980, bounced: 20 };
  const r = await checkBounceRate(fakeDb({ rpc: [{ data: bad, error: null }] }));
  assert(!r.ok);
  assertStringIncludes(r.reason ?? "", "hard-bounce rate 2.00%");
});

Deno.test("safety rules unchanged: complaints 0.08% still blocks", async () => {
  const bad = { ...REAL, delivered: 10000, complained: 8 };
  const r = await checkBounceRate(fakeDb({ rpc: [{ data: bad, error: null }] }));
  assert(!r.ok);
  assertStringIncludes(r.reason ?? "", "spam-complaint");
});

Deno.test("safety rules unchanged: real 'sent but no feedback' still blocks", async () => {
  const silent = { delivered: 0, bounced: 0, complained: 0, blocked_by_ses: 0, recent_sends: 5000 };
  const r = await checkBounceRate(fakeDb({ rpc: [{ data: silent, error: null }] }));
  assert(!r.ok);
  assert(r.blind);
  assertStringIncludes(r.reason ?? "", "NOT ONE");
});

Deno.test("before migration is applied: falls back to old counts (now error-checked)", async () => {
  const missing = { data: null, error: { message: "Could not find the function", code: "PGRST202" } };
  const ok = await checkBounceRate(fakeDb({
    rpc: [missing], snapshotError: "relation does not exist",
    legacyCounts: { delivery: 17730, bounce: 0, complaint: 0, prevented: 0, sends: 17807 },
  }));
  assert(ok.ok, ok.reason);
  assertEquals(ok.statsSource, "legacy");

  // OLD BUG: a timed-out count used to become 0 and block as "no feedback".
  // Now it is reported as a read failure instead of a fake zero.
  const timedOut = await checkBounceRate(fakeDb({
    rpc: [missing], snapshotError: "relation does not exist",
    legacyCounts: { delivery: null, bounce: 0, complaint: 0, prevented: 0, sends: 17807 },
  }));
  assert(!timedOut.ok);
  assertStringIncludes(timedOut.reason ?? "", "could not read send telemetry");
});
