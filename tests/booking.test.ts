import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { handleInbound } from "../src/agents/orchestrator.ts";
import { timesIn } from "../src/agents/rules.ts";
import { ConsoleChannel, type Channel } from "../src/channels/types.ts";
import { openDb } from "../src/db.ts";
import { addSlot, confirmBooking, markEnteredElsewhere, notifyBookingConfirmed } from "../src/staff/operations.ts";
import { createStaffHandler } from "../src/staff/server.ts";
import { NOW, profile, ScriptedLLM } from "./helpers.ts";

const ROOT = "root_colour";
const bookingAnswer = (slot_id: unknown) => ({
  router: { intent: "booking", language: "en", confidence: 0.95 },
  booking: { reply: "The team will confirm shortly.", action: "request_new", service_id: null, preferred_time: null, needs_human: false, slot_id },
  guard: { pass: true, issues: [] },
});

function slotWorld() {
  const db = openDb();
  addSlot(db, profile, ROOT, "2026-11-08T15:00", "2026-11-08T17:00"); // id 1, tomorrow in Dubai
  addSlot(db, profile, ROOT, "2026-11-06T15:00", "2026-11-06T17:00"); // id 2, already past
  addSlot(db, profile, ROOT, "2026-12-30T15:00", "2026-12-30T17:00"); // id 3, too far ahead
  return db;
}

test("agents see real open slots, and a picked slot is saved for staff", async () => {
  const db = slotWorld();
  const llm = new ScriptedLLM(bookingAnswer("1"));
  await handleInbound({ db, profile, llm, channel: new ConsoleChannel(true), now: () => NOW }, { from: "+971500000001", text: "Tomorrow 3pm for roots please" });
  const prompt = llm.calls.find((c) => c.agent === "booking")!.system;
  assert.match(prompt, /2026-11-08T15:00/);
  assert.match(prompt, /Sunday 8 November at 15:00/, "code supplies the weekday");
  assert.doesNotMatch(prompt, /2026-11-06T15:00|2026-12-30T15:00/, "past and far-off slots aren't offered");
  const row = db.prepare("SELECT slot_id, service_id FROM booking_requests").get() as { slot_id: number; service_id: string };
  assert.equal(row.slot_id, 1);
  assert.equal(row.service_id, ROOT, "the slot's service fills in a missing one");
});

test("a slot the model invents isn't saved, and a held slot isn't offered again", async () => {
  const db = slotWorld();
  const run = (llm: ScriptedLLM, from: string) =>
    handleInbound({ db, profile, llm, channel: new ConsoleChannel(true), now: () => NOW }, { from, text: "Book me" });
  await run(new ScriptedLLM(bookingAnswer(99)), "+971500000001");
  assert.equal((db.prepare("SELECT slot_id FROM booking_requests").get() as { slot_id: number | null }).slot_id, null);
  await run(new ScriptedLLM(bookingAnswer(1)), "+971500000002");
  const third = new ScriptedLLM(bookingAnswer(1));
  await run(third, "+971500000003");
  assert.doesNotMatch(third.calls.find((c) => c.agent === "booking")!.system, /2026-11-08T15:00/);
  const last = db.prepare("SELECT slot_id FROM booking_requests ORDER BY id DESC LIMIT 1").get() as { slot_id: number | null };
  assert.equal(last.slot_id, null, "the second person can't grab the held slot");
});

function confirmedWorld(language = "en") {
  const db = openDb();
  db.prepare("INSERT INTO clients (id, first_name, phone, language, created_at) VALUES ('c', 'Mona', '+971500000001', ?, '2026-11-07')").run(language);
  db.prepare("INSERT INTO messages (client_id, direction, body, kind, at) VALUES ('c', 'in', 'hi', 'text', ?)").run(NOW.toISOString());
  db.prepare("INSERT INTO booking_requests (client_id, type, service_id, created_at) VALUES ('c', 'new', ?, '2026-11-07')").run(ROOT);
  addSlot(db, profile, ROOT, "2026-11-12T17:00", "2026-11-12T19:00");
  return { db, appointment: confirmBooking(db, 1, 1, NOW) };
}

test("confirming a booking messages the customer in their language", async () => {
  const en = confirmedWorld();
  const channel = new ConsoleChannel(true);
  assert.match(await notifyBookingConfirmed(en.db, channel, profile, en.appointment, NOW), /sent a confirmation/);
  assert.match(channel.sent[0]!.body, /Root colour at .* is confirmed for Thursday 12 November.* 17:00/);
  assert.equal((en.db.prepare("SELECT agent FROM messages ORDER BY id DESC LIMIT 1").get() as { agent: string }).agent, "booking_confirmation");
  assert.equal(en.db.prepare("SELECT 1 FROM handoffs").get(), undefined, "a confirmation doesn't take the chat away from the assistant");
  const ar = confirmedWorld("ar");
  const arChannel = new ConsoleChannel(true);
  await notifyBookingConfirmed(ar.db, arChannel, profile, ar.appointment, NOW);
  assert.match(arChannel.sent[0]!.body, /تم تأكيد موعد صبغة الجذور/);
});

test("the booking stands when the confirmation can't be sent", async () => {
  const whatsapp = (fail: boolean): Channel & { sent: number } => ({
    mode: "whatsapp",
    sent: 0,
    async sendText() {
      if (fail) throw new Error("Meta said no");
      this.sent++;
      return "wamid";
    },
    async sendTemplate() {
      return "wamid";
    },
  });
  const late = confirmedWorld();
  const closed = whatsapp(false);
  const dayLater = new Date(NOW.getTime() + 25 * 3_600_000);
  assert.match(await notifyBookingConfirmed(late.db, closed, profile, late.appointment, dayLater), /window is closed/);
  assert.equal(closed.sent, 0);
  const failing = confirmedWorld();
  assert.match(await notifyBookingConfirmed(failing.db, whatsapp(true), profile, failing.appointment, NOW), /couldn't be sent/);
  for (const { db } of [late, failing]) {
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM appointments").get() as { n: number }).n, 1);
  }
});

test("an appointment can be marked as entered in the booking system once", () => {
  const { db, appointment } = confirmedWorld();
  markEnteredElsewhere(db, appointment, NOW);
  const row = db.prepare("SELECT external_entered_at FROM appointments").get() as { external_entered_at: string };
  assert.equal(row.external_entered_at, NOW.toISOString());
  assert.throws(() => markEnteredElsewhere(db, appointment, NOW), /already marked/);
  assert.throws(() => markEnteredElsewhere(db, "x", NOW), /Invalid ID/);
});

test("existing database files get the new columns", () => {
  const dir = mkdtempSync(join(tmpdir(), "rebook-migrate-"));
  const path = join(dir, "old.db");
  try {
    openDb(path).close();
    const db = openDb(path); // a second open must not try to add the columns again
    const columns = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    assert.ok(columns("booking_requests").includes("slot_id"));
    assert.ok(columns("appointments").includes("external_entered_at"));
    db.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

async function dashboard(t: TestContext, password?: string) {
  const handler = createStaffHandler({ db: openDb(), profile, channel: new ConsoleChannel(true), ...(password ? { password } : {}) });
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  return (headers: Record<string, string> = {}) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/state", headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
}

const basic = (password: string) => ({ Authorization: "Basic " + Buffer.from("staff:" + password).toString("base64") });

test("without a password the dashboard stays local-only", async (t) => {
  const get = await dashboard(t);
  assert.equal(await get(), 200);
  assert.equal(await get({ Host: "salon.example.com" }), 403);
});

test("with a password, staff can sign in through a tunnel and others can't", async (t) => {
  const password = "correct horse battery";
  const get = await dashboard(t, password);
  assert.equal(await get({ Host: "salon.example.com" }), 401);
  assert.equal(await get({ Host: "salon.example.com", ...basic("wrong password here") }), 401);
  assert.equal(await get({ Host: "salon.example.com", Authorization: "Basic !!!" }), 401);
  assert.equal(await get({ Host: "salon.example.com", ...basic(password) }), 200);
});

test("a new contact who writes in Arabic gets the booking confirmation in Arabic", async () => {
  const db = openDb();
  const channel = new ConsoleChannel(true);
  const llm = new ScriptedLLM({
    router: { intent: "booking", language: "ar", confidence: 0.95 },
    booking: { reply: "سيؤكد الفريق موعدك قريباً.", action: "request_new", service_id: ROOT, preferred_time: null, needs_human: false },
    guard: { pass: true, issues: [] },
  });
  await handleInbound({ db, profile, llm, channel, now: () => NOW }, { from: "+971500000009", text: "أبغى أحجز صبغة جذور" });
  addSlot(db, profile, ROOT, "2026-11-12T17:00", "2026-11-12T19:00");
  const appointment = confirmBooking(db, 1, 1, NOW);
  await notifyBookingConfirmed(db, channel, profile, appointment, NOW);
  assert.match(channel.sent.at(-1)!.body, /تم تأكيد موعد/);
});

test("a customer's slot pick is released after 24 hours if staff don't act", async () => {
  const db = slotWorld();
  const run = (llm: ScriptedLLM, from: string, at: Date) =>
    handleInbound({ db, profile, llm, channel: new ConsoleChannel(true), now: () => at }, { from, text: "Book me" });
  await run(new ScriptedLLM(bookingAnswer(1)), "+971500000001", new Date("2026-11-06T07:00:00Z")); // 25 hours earlier
  const later = new ScriptedLLM(bookingAnswer(null));
  await run(later, "+971500000002", NOW);
  assert.match(later.calls.find((c) => c.agent === "booking")!.system, /2026-11-08T15:00/);
});

test("one busy service can't hide another service's slots", async () => {
  const db = openDb();
  for (let h = 0; h < 25; h++) {
    const day = String(8 + Math.floor(h / 10)).padStart(2, "0");
    const hour = String(10 + (h % 10)).padStart(2, "0");
    addSlot(db, profile, "gel_nails", `2026-11-${day}T${hour}:00`, `2026-11-${day}T${hour}:45`);
  }
  addSlot(db, profile, ROOT, "2026-11-15T15:00", "2026-11-15T17:00");
  const llm = new ScriptedLLM(bookingAnswer(null));
  await handleInbound({ db, profile, llm, channel: new ConsoleChannel(true), now: () => NOW }, { from: "+971500000001", text: "Book roots" });
  const prompt = llm.calls.find((c) => c.agent === "booking")!.system;
  assert.match(prompt, /2026-11-15T15:00/);
  assert.equal((prompt.match(/"service_id":"gel_nails"/g) ?? []).length, 5, "at most 5 slots per service");
});

test("clock times are read in English and Arabic, and prices and dates aren't", () => {
  assert.deepEqual(timesIn("17:00, 5pm, 5:30 p.m., 10am, 12am, 12pm"), [1020, 1020, 1050, 600, 0, 720]);
  assert.deepEqual(timesIn("الخميس 11:00 ص و ٠٦:٠٠ م"), [660, 1080]);
  assert.deepEqual(timesIn("150 AED, 12 November, at 5, 90 minutes, 11:00 من يوم الخميس"), [660]);
});

test("an invented time is blocked, while real slots, hours and the customer's own time pass", async () => {
  const offer = (reply: string, text = "What times do you have?") => {
    const db = slotWorld();
    const llm = new ScriptedLLM({
      router: { intent: "booking", language: "en", confidence: 0.95 },
      booking: { reply, action: "none", service_id: null, preferred_time: null, needs_human: false },
      guard: { pass: true, issues: [] },
    });
    return handleInbound({ db, profile, llm, channel: new ConsoleChannel(true), now: () => NOW }, { from: "+971500000001", text });
  };
  const invented = await offer("We have Sunday 8 November at 12:30.");
  assert.equal(invented.reason, "guard_rules:unknown_time_12:30");
  assert.equal((await offer("We have Sunday 8 November at 15:00.")).outcome, "replied");
  assert.equal((await offer("We have Sunday at 3pm.")).outcome, "replied", "same slot written as 3pm");
  assert.equal((await offer("الأحد 8 نوفمبر الساعة 03:00 م")).outcome, "replied", "same slot in Arabic");
  assert.equal((await offer("We're open until 21:00 on weekdays.")).outcome, "replied", "opening hours");
  assert.equal((await offer("The team will check 18:30 for you.", "Can I come at 18:30?")).outcome, "replied", "customer's own time");
});

test("repeated wrong passwords lock sign-in, but a first visit doesn't count", async (t) => {
  const password = "correct horse battery";
  const get = await dashboard(t, password);
  await Promise.all(Array.from({ length: 12 }, async () => assert.equal(await get(), 401, "visits without a password never lock")));
  assert.equal(await get(basic(password)), 200);
  await Promise.all(Array.from({ length: 10 }, () => get(basic("wrong password here"))));
  assert.equal(await get(basic(password)), 429, "locked even for the right password");
});

test("a short dashboard password is refused at startup", () => {
  assert.throws(() => createStaffHandler({ db: openDb(), profile, channel: new ConsoleChannel(true), password: "short" }), /at least 12/);
});
