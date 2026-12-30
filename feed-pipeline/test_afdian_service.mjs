import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  afdianSign,
  deriveActivationCode,
  extractBuyerEmail,
  md5Hex,
  processAfdianOrder,
  reconcileAfdianOrders,
  verifyAfdianWebhookSignature,
} from "./afdian-service.js";
import { emailHash, normalizeActivationCode, signAccessToken } from "./auth-service.js";
import { signedDownloadUrl, verifyDownloadToken } from "./download-service.js";
import worker from "./api-worker.js";

const schema = readFileSync(new URL("./auth-schema.sql", import.meta.url), "utf8");
const JWT_SECRET = "test-jwt-secret";
const EMAIL_SECRET = "test-email-secret";
const CODE_SECRET = "test-code-secret";
const AFDIAN_USER_ID = "creator-user-1";
const AFDIAN_TOKEN = "afdian-api-token-xyz";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC_KEY_PEM = publicKey.export({ type: "spki", format: "pem" });

class D1Mock {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(schema);
  }

  prepare(sql) {
    const statement = this.db.prepare(sql);
    return {
      values: [],
      bind(...values) {
        this.values = values;
        return this;
      },
      async first() {
        return statement.get(...this.values) ?? null;
      },
      async run() {
        const info = statement.run(...this.values);
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      async all() {
        return { results: statement.all(...this.values) };
      },
    };
  }

  exec(sql, ...params) {
    return this.db.prepare(sql).run(...params);
  }
}

function baseOrder(overrides = {}) {
  return {
    out_trade_no: "2026122800012345",
    user_id: "buyer-user-1",
    user_private_id: "private-1",
    plan_id: "",
    month: 1,
    total_amount: "1.00",
    show_amount: "1.00",
    status: 2,
    remark: "邮箱：Buyer@Example.com",
    redeem_id: "",
    product_type: 1,
    discount: "0.00",
    sku_detail: [{ sku_id: "sku-pro-1", count: 1, name: "SynopticWallpaper Pro 3D 激活码", album_id: "", pic: "" }],
    address_person: "",
    address_phone: "",
    address_address: "",
    ...overrides,
  };
}

function signWebhook(order, key = privateKey) {
  const signString = `${order.out_trade_no || ""}${order.user_id || ""}${order.plan_id || ""}${order.total_amount || ""}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signString);
  return {
    ec: 200,
    em: "ok",
    data: { type: "order", order, sign: signer.sign(key, "base64") },
  };
}

function makeEnv(db = new D1Mock(), overrides = {}) {
  return {
    AUTH_DB: db,
    AUTH_JWT_SECRET: JWT_SECRET,
    AUTH_EMAIL_SECRET: EMAIL_SECRET,
    AUTH_CODE_SECRET: CODE_SECRET,
    FEED_API_TOKEN: "legacy-token",
    AFDIAN_USER_ID,
    AFDIAN_TOKEN,
    AFDIAN_WEBHOOK_PUBLIC_KEY: PUBLIC_KEY_PEM,
    AFDIAN_REDEEM_DAYS: "14",
    ...overrides,
  };
}

function mockAfdianFetch({ sendStatus = "ok", orderPages = [], lookupOrders = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body || "{}");
    const params = JSON.parse(body.params || "{}");
    calls.push({ url: String(url), body, params });
    if (String(url).endsWith("/send-msg")) {
      if (sendStatus === "fail") {
        return new Response(JSON.stringify({ ec: 500001, em: "send failed" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ec: 200, em: "", data: {} }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (String(url).endsWith("/query-order")) {
      let list;
      let totalPage = 1;
      if (params.out_trade_no) {
        const order = lookupOrders[String(params.out_trade_no)];
        list = order ? [order] : [];
      } else {
        const page = Number(params.page || 1);
        list = orderPages[page - 1] || [];
        totalPage = Math.max(1, orderPages.length);
      }
      return new Response(JSON.stringify({
        ec: 200,
        em: "",
        data: { list, total_count: list.length, total_page: totalPage },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ ec: 404, em: "unexpected endpoint" }), {
      status: 404, headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

async function postWebhook(env, payload) {
  return worker.fetch(
    new Request("https://api.example/afdian/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
    env
  );
}

async function withGlobalFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test("md5 and Afdian OpenAPI signatures match reference vectors", () => {
  assert.equal(md5Hex(""), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(md5Hex("abc"), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(md5Hex("hello"), "5d41402abc4b2a76b9719d911017c592");
  assert.equal(md5Hex("中文激活码"), createHash("md5").update("中文激活码").digest("hex"));

  const params = JSON.stringify({ a: 333 });
  const expected = createHash("md5").update(`123params${params}ts1624339905user_idabc`).digest("hex");
  assert.equal(afdianSign("123", "abc", params, 1624339905), expected);
  assert.equal(afdianSign("123", "abc", params, 1624339905), "a4acc28b81598b7e5d84ebdc3e91710c");
});

test("activation codes derive deterministically per email and order", async () => {
  const env = makeEnv();
  const code = await deriveActivationCode(env, " Buyer@Example.com ", "order-1");
  assert.match(code, /^SW-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(await deriveActivationCode(env, "buyer@example.com", "order-1"), code);
  assert.notEqual(await deriveActivationCode(env, "buyer@example.com", "order-2"), code);
  assert.notEqual(await deriveActivationCode(env, "other@example.com", "order-1"), code);
  assert.equal(await deriveActivationCode(env, "buyer@example.com", "order-1"), code);
  assert.equal(normalizeActivationCode(code), code.replace(/-/g, ""));

  await assert.rejects(
    () => deriveActivationCode({}, "buyer@example.com", "order-1"),
    /code_secret_not_configured/
  );
});

test("buyer email is extracted from custom info, remark, and nested custom fields", () => {
  assert.equal(extractBuyerEmail({ remark: "购买 Pro，邮箱 Buyer@Example.COM 谢谢" }), "buyer@example.com");
  assert.equal(extractBuyerEmail({ custom_info: { 邮箱: "user+tag@example.co.uk" } }), "user+tag@example.co.uk");
  assert.equal(extractBuyerEmail({ custom_order_info: "email: a.b@example.org" }), "a.b@example.org");
  assert.equal(extractBuyerEmail({ custom_fields: [{ name: "邮箱", value: "nested@example.com" }] }), "nested@example.com");
  assert.equal(extractBuyerEmail({ remark: "没填邮箱", sku_detail: [{ name: "not-an-email" }] }), null);
  assert.equal(extractBuyerEmail({}), null);
});

test("webhook signature verification accepts signed payloads and rejects tampering", async () => {
  const env = makeEnv();
  const order = baseOrder();
  const payload = signWebhook(order);
  assert.equal(await verifyAfdianWebhookSignature(env, payload), true);
  const tampered = {
    ...payload,
    data: { ...payload.data, order: { ...order, total_amount: "9.00", out_trade_no: "2026122800099999" } },
  };
  assert.equal(await verifyAfdianWebhookSignature(env, tampered), false);
  assert.equal(await verifyAfdianWebhookSignature(env, { data: { order } }), false);
  const wrongKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  assert.equal(await verifyAfdianWebhookSignature(env, signWebhook(order, wrongKey)), false);
});

test("signed Afdian webhook issues pre-bound code, sends private message, and is idempotent", async () => {
  const env = makeEnv();
  const order = baseOrder();
  const payload = signWebhook(order);
  const mock = mockAfdianFetch({ lookupOrders: { [order.out_trade_no]: order } });

  const first = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, payload));
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ec: 200, em: "" });
  const sendCalls = mock.calls.filter((call) => call.url.endsWith("/send-msg"));
  assert.equal(sendCalls.length, 1);
  assert.ok(mock.calls.some((call) => call.url.endsWith("/query-order") && call.params.out_trade_no === order.out_trade_no));
  const sendCall = sendCalls[0];
  assert.equal(sendCall.url, "https://afdian.com/api/open/send-msg");
  assert.equal(sendCall.body.user_id, AFDIAN_USER_ID);
  assert.equal(
    sendCall.body.sign,
    createHash("md5").update(`${AFDIAN_TOKEN}params${sendCall.body.params}ts${sendCall.body.ts}user_id${AFDIAN_USER_ID}`).digest("hex")
  );
  assert.equal(sendCall.params.recipient, "buyer-user-1");
  const code = await deriveActivationCode(env, "buyer@example.com", order.out_trade_no);
  assert.match(sendCall.params.content, new RegExp(code.replace(/-/g, "\\-")));
  assert.match(sendCall.params.content, /2026122800012345/);
  assert.match(sendCall.params.content, /安卓版下载：https:\/\/api\.synoptic\.pathos\.page\/download\/planet\?o=2026122800012345&t=[0-9a-f]{32}/);

  const expectedEmailHash = await emailHash(env, "buyer@example.com");
  const codeRow = env.AUTH_DB.db.prepare(
    "SELECT * FROM activation_codes WHERE order_id = ?"
  ).get(order.out_trade_no);
  assert.ok(codeRow);
  assert.equal(codeRow.plan, "pro");
  assert.equal(codeRow.max_devices, 1);
  assert.equal(codeRow.email_hash, expectedEmailHash);
  assert.equal(codeRow.note, `afdian:${order.out_trade_no}`);
  assert.equal(codeRow.code_hash, createHash("sha256").update(normalizeActivationCode(code)).digest("hex"));
  assert.equal(codeRow.license_days, null);
  assert.equal(codeRow.expires_at, null);
  assert.ok(codeRow.redeem_by >= Date.now() + 14 * 86_400_000 - 10_000);
  assert.ok(codeRow.redeem_by <= Date.now() + 14 * 86_400_000 + 10_000);
  assert.match(sendCall.params.content, /激活后长期有效/);
  assert.match(sendCall.params.content, /发码起 14 天内完成首次激活/);
  const orderRow = env.AUTH_DB.db.prepare("SELECT * FROM afdian_orders WHERE out_trade_no = ?").get(order.out_trade_no);
  assert.equal(orderRow.status, "fulfilled");
  assert.ok(orderRow.message_sent_at);
  // No plaintext email or code is persisted in D1.
  const rowDump = JSON.stringify({ codeRow, orderRow });
  assert.ok(!rowDump.includes("buyer@example.com"));
  assert.ok(!rowDump.includes(code));

  // Replayed webhook (Afdian retries) does not create a second code or send a second message.
  const replay = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, payload));
  assert.equal(replay.status, 200);
  assert.equal(mock.calls.filter((call) => call.url.endsWith("/send-msg")).length, 1);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 1);

  // The emailed/derived code activates only with the bound email.
  const activate = (body) => worker.fetch(new Request("https://api.example/auth/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), env);
  const wrong = await activate({ code, email: "someone@example.com", deviceId: "device-wrong-0001" });
  assert.equal(wrong.status, 403);
  assert.equal((await wrong.json()).error, "email_mismatch");
  const before = Date.now();
  const ok = await activate({ code, email: " BUYER@example.com ", deviceId: "device-right-0001" });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.plan, "pro");
  assert.equal(okBody.licenseExpiresAt, null);
  const activatedRow = env.AUTH_DB.db.prepare("SELECT expires_at, redeem_by FROM activation_codes WHERE order_id = ?").get(order.out_trade_no);
  assert.equal(activatedRow.expires_at, null);
  assert.equal(activatedRow.redeem_by, codeRow.redeem_by);
});

test("invalid webhook signature and non-applicable orders have no side effects", async () => {
  const env = makeEnv();
  const mock = mockAfdianFetch();
  const signed = signWebhook(baseOrder());
  const tampered = { ...signed, data: { ...signed.data, order: { ...signed.data.order, total_amount: "0.00" } } };
  const bad = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, tampered));
  assert.equal(bad.status, 401);
  assert.equal(mock.calls.filter((call) => call.url.endsWith("/send-msg")).length, 0);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 0);

  const unsigned = baseOrder({ out_trade_no: "order-unsigned-1" });
  const unsignedRes = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, {
    ec: 200, em: "ok", data: { type: "order", order: unsigned },
  }));
  assert.equal(unsignedRes.status, 401);
  assert.equal(mock.calls.filter((call) => call.url.endsWith("/send-msg")).length, 0);

  // Unpaid order is ignored with ec 200 so Afdian does not keep retrying.
  const unpaid = baseOrder({ out_trade_no: "order-unpaid-1", status: 0 });
  const unpaidRes = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, signWebhook(unpaid)));
  assert.equal(unpaidRes.status, 200);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 0);

  // Subscription-style product is ignored (only sale products product_type=1 are fulfilled).
  const subscription = baseOrder({ out_trade_no: "order-plan-1", product_type: 0, plan_id: "plan-1" });
  const subRes = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, signWebhook(subscription)));
  assert.equal(subRes.status, 200);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 0);
});

async function activateOnWorker(env, code, email, deviceId) {
  const res = await worker.fetch(
    new Request("https://api.example/auth/activate", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, email, deviceId }),
    }),
    env
  );
  return { status: res.status, body: await res.json() };
}

test("order without buyer email still gets a code, bound to the email of the first activation", async () => {
  const env = makeEnv();
  const mock = mockAfdianFetch();
  const order = baseOrder({ out_trade_no: "order-no-email-1", remark: "请尽快发货", custom_info: "", custom_order_id: "" });
  const res = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, signWebhook(order)));
  assert.equal(res.status, 200);
  const sent = mock.calls.filter((call) => call.url.endsWith("/send-msg"));
  assert.equal(sent.length, 1);
  assert.match(sent[0].params.content, /填写你常用的邮箱/);
  assert.doesNotMatch(sent[0].params.content, /下单时填写的邮箱/);
  const row = env.AUTH_DB.db.prepare("SELECT * FROM afdian_orders WHERE out_trade_no = ?").get(order.out_trade_no);
  assert.equal(row.status, "fulfilled");
  assert.equal(row.error, "email_missing_bound_on_activation");
  assert.equal(env.AUTH_DB.db.prepare("SELECT email_hash FROM activation_codes").get().email_hash, null);

  const code = sent[0].params.content.match(/SW(?:-[A-Z0-9]{4}){4}/)[0];
  assert.equal((await activateOnWorker(env, code, "first@example.com", "device-aaaa")).status, 200);
  const other = await activateOnWorker(env, code, "second@example.com", "device-bbbb");
  assert.equal(other.status, 403);
  assert.equal(other.body.error, "email_mismatch");

  // Neither a repeated webhook nor one that now carries an email sends or changes anything
  for (const again of [order, { ...order, remark: "late@example.com" }]) {
    assert.equal((await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, signWebhook(again)))).status, 200);
  }
  assert.equal(mock.calls.filter((call) => call.url.endsWith("/send-msg")).length, 1);
  assert.equal(env.AUTH_DB.db.prepare("SELECT status FROM afdian_orders").get().status, "fulfilled");
});

test("orders set aside earlier for want of an email are delivered by reconciliation, conflicts are not", async () => {
  const db = new D1Mock();
  const env = makeEnv(db);
  const waiting = baseOrder({ out_trade_no: "order-waiting-1", remark: "" });
  const conflict = baseOrder({ out_trade_no: "order-conflict-1", remark: "x@example.com" });
  for (const [o, error] of [[waiting, "email_missing"], [conflict, "order_code_conflict"]]) {
    db.exec(
      "INSERT INTO afdian_orders (out_trade_no, user_id, status, error, created_at, updated_at) VALUES (?, ?, 'needs_review', ?, ?, ?)",
      o.out_trade_no, o.user_id, error, Date.now(), Date.now()
    );
  }
  const mock = mockAfdianFetch({ orderPages: [[waiting, conflict]] });
  assert.deepEqual(await reconcileAfdianOrders(env, { fetchImpl: mock.fetchImpl }), { processed: 1, failed: 0 });
  assert.equal(mock.calls.filter((call) => call.url.endsWith("/send-msg")).length, 1);
});

test("a code stored without an email is sent again after a failure, even if the email has come to light", async () => {
  const env = makeEnv();
  const order = baseOrder({ out_trade_no: "order-late-email-1", remark: "" });
  const failing = mockAfdianFetch({ sendStatus: "fail" });
  assert.equal((await processAfdianOrder(order, env, { fetchImpl: failing.fetchImpl })).status, "send_failed");
  const ok = mockAfdianFetch();
  const done = await processAfdianOrder({ ...order, remark: "late@example.com" }, env, { fetchImpl: ok.fetchImpl });
  assert.equal(done.status, "fulfilled");
  assert.equal(done.code, await deriveActivationCode(env, null, order.out_trade_no));
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 1);
});

test("send-msg failure is stored and retried by reconciliation without duplicating the code", async () => {
  const env = makeEnv();
  const order = baseOrder({ out_trade_no: "order-retry-1" });
  const payload = signWebhook(order);
  const failing = mockAfdianFetch({ sendStatus: "fail" });
  const first = await withGlobalFetch(failing.fetchImpl, () => postWebhook(env, payload));
  assert.equal(first.status, 500);
  let orderRow = env.AUTH_DB.db.prepare("SELECT * FROM afdian_orders WHERE out_trade_no = ?").get(order.out_trade_no);
  assert.equal(orderRow.status, "send_failed");
  assert.doesNotMatch(orderRow.error, new RegExp(AFDIAN_TOKEN));
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 1);

  const succeeding = mockAfdianFetch({ sendStatus: "ok", orderPages: [[order]] });
  const result = await reconcileAfdianOrders(env, { fetchImpl: succeeding.fetchImpl });
  assert.equal(result.processed, 1);
  assert.equal(result.failed, 0);
  orderRow = env.AUTH_DB.db.prepare("SELECT * FROM afdian_orders WHERE out_trade_no = ?").get(order.out_trade_no);
  assert.equal(orderRow.status, "fulfilled");
  assert.ok(orderRow.message_sent_at);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 1);
  assert.equal(succeeding.calls.filter((call) => call.url.endsWith("/send-msg")).length, 1);
});

test("reconciliation fetches missing webhook orders and skips already fulfilled ones", async () => {
  const db = new D1Mock();
  const env = makeEnv(db);
  const missed = baseOrder({ out_trade_no: "order-missed-1", remark: "missed@example.com" });
  const fulfilled = baseOrder({ out_trade_no: "order-done-1", remark: "done@example.com" });
  db.exec(
    `INSERT INTO afdian_orders (out_trade_no, user_id, status, created_at, updated_at, message_sent_at)
     VALUES (?, ?, 'fulfilled', ?, ?, ?)`,
    fulfilled.out_trade_no, fulfilled.user_id, Date.now(), Date.now(), Date.now()
  );
  const mock = mockAfdianFetch({ orderPages: [[missed, fulfilled]] });
  const result = await reconcileAfdianOrders(env, { fetchImpl: mock.fetchImpl });
  assert.equal(result.processed, 1);
  assert.equal(result.failed, 0);
  const queryCalls = mock.calls.filter((call) => call.url.endsWith("/query-order"));
  assert.equal(queryCalls.length, 1);
  assert.equal(queryCalls[0].params.page, 1);
  assert.equal(queryCalls[0].params.per_page, 100);
  assert.equal(queryCalls[0].body.sign, afdianSign(AFDIAN_TOKEN, AFDIAN_USER_ID, queryCalls[0].body.params, queryCalls[0].body.ts));
  const sendCalls = mock.calls.filter((call) => call.url.endsWith("/send-msg"));
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].params.recipient, missed.user_id);
  const row = db.db.prepare("SELECT * FROM afdian_orders WHERE out_trade_no = ?").get(missed.out_trade_no);
  assert.equal(row.status, "fulfilled");
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM activation_codes WHERE order_id = ?").get(missed.out_trade_no).n, 1);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM activation_codes WHERE order_id = ?").get(fulfilled.out_trade_no).n, 0);
});

test("unsigned webhook is verified through the authoritative query-order API before issuing", async () => {
  const env = makeEnv();
  const order = baseOrder({
    out_trade_no: "order-unsigned-real-1",
    remark: "canonical@example.com",
  });
  const forgedPayloadOrder = {
    ...order,
    remark: "attacker@example.com",
  };
  const mock = mockAfdianFetch({ lookupOrders: { [order.out_trade_no]: order } });
  const res = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, {
    ec: 200, em: "ok", data: { type: "order", order: forgedPayloadOrder },
  }));
  assert.equal(res.status, 200);
  const code = await deriveActivationCode(env, "canonical@example.com", order.out_trade_no);
  const sendCall = mock.calls.find((call) => call.url.endsWith("/send-msg"));
  assert.ok(sendCall);
  assert.match(sendCall.params.content, new RegExp(code.replace(/-/g, "\\-")));
  const row = env.AUTH_DB.db.prepare("SELECT * FROM activation_codes WHERE order_id = ?").get(order.out_trade_no);
  assert.ok(row);
  assert.equal(row.email_hash, await emailHash(env, "canonical@example.com"));
  assert.notEqual(row.email_hash, await emailHash(env, "attacker@example.com"));
});

test("signed webhook tampering of remark is overridden by API order when available", async () => {
  const env = makeEnv();
  const order = baseOrder({ out_trade_no: "order-canonical-1", remark: "real@example.com" });
  const payload = signWebhook(order);
  payload.data.order = { ...payload.data.order, remark: "attacker@example.com" };
  // The signature covers only out_trade_no/user_id/plan_id/total_amount, so remark tampering
  // still verifies; the API lookup supplies the canonical order fields.
  const mock = mockAfdianFetch({ lookupOrders: { [order.out_trade_no]: order } });
  const res = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, payload));
  assert.equal(res.status, 200);
  const row = env.AUTH_DB.db.prepare("SELECT * FROM activation_codes WHERE order_id = ?").get(order.out_trade_no);
  assert.equal(row.email_hash, await emailHash(env, "real@example.com"));
});

test("Afdian dashboard test payload is acknowledged without issuing a code", async () => {
  const env = makeEnv();
  const mock = mockAfdianFetch({ lookupOrders: {} });
  const testsample = {
    out_trade_no: "202106232138371083454010626",
    user_id: "adf397fe8374811eaacee52540025c377",
    plan_id: "a45353328af911eb973052540025c377",
    total_amount: "5.00",
    status: 2,
    remark: "",
    product_type: 0,
  };
  const res = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, {
    ec: 200, em: "ok", data: { type: "order", order: testsample },
  }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ec: 200, em: "" });
  assert.equal(mock.calls.length, 0);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 0);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM afdian_orders").get().n, 0);
});

test("signed download link serves the direct APK only for issued, non-revoked orders", async () => {
  const env = makeEnv();
  const order = baseOrder({ out_trade_no: "order-download-1" });
  const mock = mockAfdianFetch({ lookupOrders: { [order.out_trade_no]: order } });
  const res = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, signWebhook(order)));
  assert.equal(res.status, 200);

  const apkBytes = new TextEncoder().encode("fake-apk-bytes");
  const downloadBucket = {
    async get(key) {
      assert.ok(["planet/synoptic-planet.apk", "planet/synoptic-planet.dmg"].includes(key), key);
      return {
        size: apkBytes.length,
        body: new ReadableStream({ start(c) { c.enqueue(apkBytes); c.close(); } }),
      };
    },
    async head(key) {
      assert.equal(key, "planet/synoptic-planet.apk");
      return { size: apkBytes.length };
    },
  };
  const dlEnv = { ...env, DOWNLOAD_BUCKET: downloadBucket };
  const url = await signedDownloadUrl(dlEnv, order.out_trade_no);
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, "https://api.synoptic.pathos.page/download/planet");
  const token = parsed.searchParams.get("t");
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(await verifyDownloadToken(dlEnv, order.out_trade_no, token), true);
  assert.equal(await verifyDownloadToken(dlEnv, "other-order", token), false);
  assert.equal(await verifyDownloadToken(dlEnv, order.out_trade_no, token.replace(/.$/, (c) => (c === "0" ? "1" : "0"))), false);

  const getRes = await worker.fetch(new Request(url), dlEnv);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("Content-Type"), "application/vnd.android.package-archive");
  assert.match(getRes.headers.get("Content-Disposition") || "", /SynopticPlanet\.apk/);
  assert.equal(getRes.headers.get("Cache-Control"), "private, no-store");
  assert.equal(await getRes.text(), "fake-apk-bytes");

  // The address of the former app's orders gives the new one; the same order has the image for a Mac
  assert.match((await worker.fetch(new Request(url.replace("/planet?", "/direct?")), dlEnv)).headers.get("Content-Disposition"), /SynopticPlanet\.apk/);
  const mac = await worker.fetch(new Request(await signedDownloadUrl(dlEnv, order.out_trade_no, "mac")), dlEnv);
  assert.deepEqual([mac.status, mac.headers.get("Content-Type")], [200, "application/x-apple-diskimage"]);
  assert.match(mac.headers.get("Content-Disposition"), /SynopticPlanet\.dmg/);

  const headRes = await worker.fetch(new Request(url, { method: "HEAD" }), dlEnv);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("Content-Length"), String(apkBytes.length));

  const bad = new URL(url); bad.searchParams.set("t", "0".repeat(32));
  assert.equal((await worker.fetch(new Request(bad), dlEnv)).status, 403);
  const unknownOrderUrl = await signedDownloadUrl(dlEnv, "no-such-order");
  assert.equal((await worker.fetch(new Request(unknownOrderUrl), dlEnv)).status, 404);
  assert.equal((await worker.fetch(new Request(url), { ...dlEnv, DOWNLOAD_BUCKET: null })).status, 503);

  // A revoked/refunded order cannot be downloaded anymore.
  env.AUTH_DB.exec("UPDATE activation_codes SET revoked_at = ? WHERE order_id = ?", Date.now(), order.out_trade_no);
  assert.equal((await worker.fetch(new Request(url), dlEnv)).status, 403);
});

test("Afdian redemption deadline blocks unactivated codes but keeps activated licenses permanent", async () => {
  const env = makeEnv();
  const expiredCode = {
    id: "code_afdian_expired_redeem",
    code_hash: createHash("sha256").update(normalizeActivationCode("SW-REEM-2345-6789")).digest("hex"),
    plan: "pro", max_devices: 1, expires_at: null, license_days: null,
    redeem_by: Date.now() - 1000, revoked_at: null, email_hash: null,
    note: "afdian:order-expired", created_at: Date.now(), order_id: "order-expired",
  };
  env.AUTH_DB.exec(
    `INSERT INTO activation_codes (id, code_hash, plan, max_devices, expires_at, license_days, redeem_by, revoked_at, email_hash, note, created_at, order_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    expiredCode.id, expiredCode.code_hash, expiredCode.plan, expiredCode.max_devices,
    null, null, expiredCode.redeem_by, null, null, expiredCode.note, expiredCode.created_at, expiredCode.order_id
  );
  const activate = (body) => worker.fetch(new Request("https://api.example/auth/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), env);
  const denied = await activate({ code: "SW-REEM-2345-6789", email: "late@example.com", deviceId: "device-late-0001" });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, "invalid_code");

  // An activated code can still rebind after the redemption window (permanent license).
  const live = {
    id: "code_afdian_live_perm",
    code_hash: createHash("sha256").update(normalizeActivationCode("SW-PERM-2345-6789")).digest("hex"),
    plan: "pro", max_devices: 1, expires_at: null, license_days: null,
    redeem_by: Date.now() + 14 * 86_400_000, revoked_at: null, email_hash: await emailHash(env, "buyer@example.com"),
    note: "afdian:order-live", created_at: Date.now(), order_id: "order-live",
  };
  env.AUTH_DB.exec(
    `INSERT INTO activation_codes (id, code_hash, plan, max_devices, expires_at, license_days, redeem_by, revoked_at, email_hash, note, created_at, order_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    live.id, live.code_hash, live.plan, live.max_devices, null, null, live.redeem_by, null,
    live.email_hash, live.note, live.created_at, live.order_id
  );
  const first = await activate({ code: "SW-PERM-2345-6789", email: "buyer@example.com", deviceId: "device-perm-0001" });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).licenseExpiresAt, null);
  env.AUTH_DB.exec("UPDATE activation_codes SET redeem_by = ? WHERE id = ?", Date.now() - 1000, live.id);
  const rebind = await activate({ code: "SW-PERM-2345-6789", email: "buyer@example.com", deviceId: "device-perm-0002" });
  assert.equal(rebind.status, 200);
  assert.equal((await rebind.json()).licenseExpiresAt, null);
  const wrongEmail = await activate({ code: "SW-PERM-2345-6789", email: "other@example.com", deviceId: "device-perm-0003" });
  assert.equal(wrongEmail.status, 403);
});

test("in-app update manifest and APK require a valid app JWT", async () => {
  const env = makeEnv();
  const apkBytes = new TextEncoder().encode("latest-apk-bytes");
  const manifestText = JSON.stringify({
    versionCode: 999,
    versionName: "9.9.9",
    sha256: "a".repeat(64),
    size: apkBytes.length,
    notes: "test update",
    publishedAt: "2026-12-28T00:00:00.000Z",
  });
  const bucket = {
    async get(key) {
      if (key === "latest.json") {
        return { size: manifestText.length, async text() { return manifestText; } };
      }
      if (key === "synopticwallpaper-direct.apk") {
        return {
          size: apkBytes.length,
          body: new ReadableStream({ start(c) { c.enqueue(apkBytes); c.close(); } }),
        };
      }
      return null;
    },
    async head(key) {
      if (key === "synopticwallpaper-direct.apk") return { size: apkBytes.length };
      return null;
    },
  };
  const dlEnv = { ...env, DOWNLOAD_BUCKET: bucket };
  const now = Math.floor(Date.now() / 1000);
  const proJwt = await signAccessToken(
    { iss: "synoptic-auth", sub: "dev_1", plan: "pro", iat: now, exp: now + 1800 },
    JWT_SECRET
  );
  const guestJwt = await signAccessToken(
    { iss: "synoptic-auth", sub: "guest_1", plan: "free", iat: now, exp: now + 1800 },
    JWT_SECRET
  );
  const manifestUrl = "https://api.synoptic.pathos.page/download/direct/latest.json";
  assert.equal((await worker.fetch(new Request(manifestUrl), dlEnv)).status, 401);
  const proRes = await worker.fetch(new Request(manifestUrl, { headers: { Authorization: `Bearer ${proJwt}` } }), dlEnv);
  assert.equal(proRes.status, 200);
  const proBody = await proRes.json();
  assert.equal(proBody.versionCode, 999);
  assert.equal(proBody.apkUrl, "https://api.synoptic.pathos.page/download/direct/latest");
  const guestRes = await worker.fetch(new Request(manifestUrl, { headers: { Authorization: `Bearer ${guestJwt}` } }), dlEnv);
  assert.equal(guestRes.status, 200);

  const apkUrl = "https://api.synoptic.pathos.page/download/direct/latest";
  assert.equal((await worker.fetch(new Request(apkUrl), dlEnv)).status, 401);
  const apkRes = await worker.fetch(new Request(apkUrl, { headers: { Authorization: `Bearer ${proJwt}` } }), dlEnv);
  assert.equal(apkRes.status, 200);
  assert.equal(apkRes.headers.get("Content-Type"), "application/vnd.android.package-archive");
  assert.equal(await apkRes.text(), "latest-apk-bytes");
  const headRes = await worker.fetch(new Request(apkUrl, { method: "HEAD", headers: { Authorization: `Bearer ${proJwt}` } }), dlEnv);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("Content-Length"), String(apkBytes.length));
});

test("reconciliation and webhook no-op gracefully before Afdian secrets are configured", async () => {
  const db = new D1Mock();
  const env = makeEnv(db, { AFDIAN_USER_ID: "", AFDIAN_TOKEN: "" });
  const result = await reconcileAfdianOrders(env);
  assert.equal(result.skipped, "afdian_not_configured");
  const health = await worker.fetch(new Request("https://api.example/afdian/health"), env);
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.ok, true);
  assert.equal(body.configured, false);
});

test("only the product on the list of wrangler.toml gets a code", async () => {
  const config = readFileSync(new URL("./wrangler.toml", import.meta.url), "utf8");
  const [plan, sku] = ["PLAN", "SKU"].map((kind) => new RegExp(`^AFDIAN_ALLOWED_${kind}_IDS = "([0-9a-f]{32})"$`, "m").exec(config)?.[1]);
  assert.ok(plan && sku);
  const env = { ...makeEnv(), AFDIAN_ALLOWED_PLAN_IDS: plan, AFDIAN_ALLOWED_SKU_IDS: sku };
  const codes = () => env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n;
  const buy = async (out_trade_no, plan_id, sku_id) => {
    const order = baseOrder({ out_trade_no, plan_id, sku_detail: sku_id ? [{ sku_id, count: 1 }] : [] });
    const mock = mockAfdianFetch({ lookupOrders: { [out_trade_no]: order } });
    const res = await withGlobalFetch(mock.fetchImpl, () => postWebhook(env, signWebhook(order)));
    assert.equal(res.status, 200);
  };
  await buy("order-other", "00000000000000000000000000000000", "11111111111111111111111111111111");
  await buy("order-tip", "");
  assert.equal(codes(), 0);
  await buy("order-pro", plan, sku);
  await buy("order-pro-product-only", plan);
  await buy("order-pro-variant-only", "", sku);
  assert.equal(codes(), 3);
});

test("reconciliation does not let orders for other products starve the Pro order", async () => {
  const db = new D1Mock();
  const env = makeEnv(db, { AFDIAN_ALLOWED_PLAN_IDS: "PLAN_PRO", AFDIAN_ALLOWED_SKU_IDS: "" });
  const other = Array.from({ length: 25 }, (_, n) => baseOrder({
    out_trade_no: `order-other-${n}`,
    plan_id: "PLAN_OTHER",
    sku_detail: [],
    remark: `buyer${n}@example.com`,
  }));
  const pro = baseOrder({ out_trade_no: "order-pro-late", plan_id: "PLAN_PRO", remark: "pro@example.com" });
  const mock = mockAfdianFetch({ orderPages: [[...other, pro]] });
  const result = await reconcileAfdianOrders(env, { fetchImpl: mock.fetchImpl });
  assert.deepEqual(result, { processed: 1, failed: 0 });
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 1);
  assert.equal(db.db.prepare("SELECT status FROM afdian_orders WHERE out_trade_no = ?").get("order-pro-late").status, "fulfilled");
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM afdian_orders WHERE status = 'ignored' AND error = 'not_allowed'").get().n, 25);
});
