const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const { Types } = require('mongoose');
// sift: bộ so khớp query MongoDB (phụ thuộc của mongoose) — dùng để chạy `$match` trên dữ liệu giả
const sift = require('sift').default;
require('ts-node/register');

const controller = require('../src/controllers/transactionController');
const reportController = require('../src/controllers/reportController');
const dashboardController = require('../src/controllers/dashboardController');
const Transaction = require('../src/models/Transaction').default;
const Customer = require('../src/models/Customer').default;
const Schedule = require('../src/models/Schedule').default;
const User = require('../src/models/User').default;
const incomeNotifications = require('../src/services/incomeNotifications');
const telegram = require('../src/services/telegramService');
const seasonCache = require('../src/utils/seasonCache');
const { migrateAccountantConfirmed } = require('../src/utils/migrateAccountantConfirmed');

const accountant = { _id: new Types.ObjectId(), name: 'Kế Toán', username: 'kt', roles: [5] };
const admin = { _id: new Types.ObjectId(), name: 'Admin', username: 'admin', roles: [1] };
const sale = { _id: new Types.ObjectId(), name: 'Sale', username: 'sale', roles: [2] };

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const chain = (result) => {
  const q = {
    populate: () => q,
    select: () => q,
    sort: () => q,
    skip: () => q,
    limit: () => q,
    lean: async () => result,
    then: (ok, fail) => Promise.resolve(result).then(ok, fail),
  };
  return q;
};

// ── Mini evaluator cho biểu thức aggregation dùng trong $group ($cond/$eq/$ne/$and/$sum) ──
const field = (doc, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), doc);
const evalExpr = (expr, doc) => {
  if (typeof expr === 'string' && expr.startsWith('$')) return field(doc, expr.slice(1));
  if (Array.isArray(expr) || expr === null || typeof expr !== 'object') return expr;
  if (expr instanceof Date || expr instanceof Types.ObjectId) return expr;
  if (!Object.keys(expr)[0]?.startsWith('$')) {
    return Object.fromEntries(Object.entries(expr).map(([k, v]) => [k, evalExpr(v, doc)]));
  }
  const [op, arg] = Object.entries(expr)[0];
  switch (op) {
    case '$eq':
      return evalExpr(arg[0], doc) === evalExpr(arg[1], doc);
    case '$ne':
      return evalExpr(arg[0], doc) !== evalExpr(arg[1], doc);
    case '$and':
      return arg.every((a) => evalExpr(a, doc));
    case '$year':
      return evalExpr(arg, doc).getUTCFullYear();
    case '$month':
      return evalExpr(arg, doc).getUTCMonth() + 1;
    case '$dayOfMonth':
      return evalExpr(arg, doc).getUTCDate();
    case '$cond':
      return evalExpr(arg[0], doc) ? evalExpr(arg[1], doc) : evalExpr(arg[2], doc);
    default:
      throw new Error(`Biểu thức chưa hỗ trợ: ${op}`);
  }
};

/** Chạy $match + $group (đơn giản) trên `docs` — đủ cho các pipeline tổng tiền. */
const runPipeline = (pipeline, docs) => {
  let rows = docs;
  for (const stage of pipeline) {
    if (stage.$match) rows = rows.filter(sift(stage.$match));
    else if (stage.$group) {
      const { _id, ...acc } = stage.$group;
      const groups = new Map();
      for (const d of rows) {
        const key = evalExpr(_id, d);
        const k = JSON.stringify(key);
        const g = groups.get(k) ?? {
          _id: key,
          ...Object.fromEntries(Object.keys(acc).map((f) => [f, 0])),
        };
        for (const [f, spec] of Object.entries(acc)) g[f] += evalExpr(spec.$sum, d) ?? 0;
        groups.set(k, g);
      }
      rows = [...groups.values()];
    } else if (stage.$facet) {
      rows = [
        Object.fromEntries(Object.entries(stage.$facet).map(([k, p]) => [k, runPipeline(p, rows)])),
      ];
    } else {
      // $lookup / $project / $sort… không ảnh hưởng tới tổng tiền → bỏ qua trong kiểm thử
    }
  }
  return rows;
};

const customerA = new Types.ObjectId();
const season = new Types.ObjectId();
const D = new Date('2026-10-01T00:00:00Z');
const tx = (over) => ({
  _id: new Types.ObjectId(),
  type: 'income',
  amount: 0,
  customer: customerA,
  season,
  date: D,
  accountantConfirmed: false,
  ...over,
});
/** 1tr thu đã nhận + 5tr thu chờ duyệt (lớp A), 2tr thu không lớp đã nhận + 7tr chờ, chi 3tr (chưa hoàn) + 4tr (đã hoàn). */
const fixture = () => [
  tx({ amount: 1_000_000, accountantConfirmed: true }),
  tx({ amount: 5_000_000 }),
  tx({ amount: 2_000_000, customer: null, accountantConfirmed: true }),
  tx({ amount: 7_000_000, customer: null }),
  tx({ type: 'expense', amount: 3_000_000 }),
  tx({ type: 'expense', amount: 4_000_000, accountantConfirmed: true }),
];

let store;
let notified;
const originals = {};
const save = (obj, keys, tag) => keys.forEach((k) => (originals[`${tag}.${k}`] = obj[k]));
const restore = (obj, keys, tag) => keys.forEach((k) => (obj[k] = originals[`${tag}.${k}`]));
const TX_KEYS = [
  'create',
  'findOne',
  'findOneAndUpdate',
  'findOneAndDelete',
  'findById',
  'countDocuments',
  'updateMany',
  'find',
  'aggregate',
];
const NOTIFY_KEYS = ['notifyPendingIncome', 'notifyIncomeConfirmed'];
const TG_KEYS = ['notifyByRoles', 'notifyUser'];

/** Kho giả: findOne/findOneAndUpdate/Delete áp dụng đúng filter (sift) như MongoDB. */
beforeEach(() => {
  store = [];
  notified = { pending: [], confirmed: [], byRoles: [], user: [] };
  save(Transaction, TX_KEYS, 'tx');
  save(incomeNotifications, NOTIFY_KEYS, 'n');
  save(telegram, TG_KEYS, 'tg');
  originals.resolveSeason = seasonCache.resolveSeasonForDate;
  seasonCache.resolveSeasonForDate = async () => season;

  const match = (filter) => store.filter(sift(filter));
  Transaction.create = async (payload) => {
    const doc = { _id: new Types.ObjectId(), accountantConfirmed: false, ...payload };
    store.push(doc);
    return doc;
  };
  Transaction.findOne = (filter) => chain(match(filter)[0] ?? null);
  Transaction.findById = (id) => chain(store.find((d) => String(d._id) === String(id)) ?? null);
  Transaction.findOneAndUpdate = async (filter, update) => {
    const doc = match(filter)[0];
    if (!doc) return null;
    Object.assign(doc, update.$set ?? update);
    return doc;
  };
  Transaction.findOneAndDelete = async (filter) => {
    const doc = match(filter)[0];
    if (doc) store = store.filter((d) => d !== doc);
    return doc ?? null;
  };
  Transaction.countDocuments = async (filter) => match(filter).length;
  Transaction.updateMany = async (filter, update) => {
    const docs = match(filter);
    docs.forEach((d) => Object.assign(d, update.$set));
    return { modifiedCount: docs.length };
  };
  Transaction.find = (filter) => chain(match(filter));
  Transaction.aggregate = (pipeline) => chain(runPipeline(pipeline, store));
  incomeNotifications.notifyPendingIncome = (t, user) => notified.pending.push({ t, user });
  incomeNotifications.notifyIncomeConfirmed = (ids, user) => notified.confirmed.push({ ids, user });
  telegram.notifyByRoles = async (roles, text, exclude) =>
    notified.byRoles.push({ roles, text, exclude });
  telegram.notifyUser = async (id, text) => notified.user.push({ id, text });
});

afterEach(() => {
  restore(Transaction, TX_KEYS, 'tx');
  restore(incomeNotifications, NOTIFY_KEYS, 'n');
  restore(telegram, TG_KEYS, 'tg');
  seasonCache.resolveSeasonForDate = originals.resolveSeason;
});

const call = async (fn, { user = sale, body = {}, id, query = {} } = {}) => {
  const res = createMockRes();
  await fn({ user, body, params: { id: id && String(id) }, query }, res);
  return res;
};
const income = (over = {}) => ({
  type: 'income',
  amount: 1_500_000,
  categoryId: new Types.ObjectId(),
  date: '2026-10-02',
  description: 'Tiền cọc 12A1',
  ...over,
});

test('khoản thu mới mặc định "chờ duyệt", bỏ qua accountantConfirmed client gửi; báo Kế toán', async () => {
  const res = await call(controller.create, {
    user: sale,
    body: income({ accountantConfirmed: true, accountantConfirmedBy: sale._id }),
  });
  assert.equal(res.statusCode, 201);
  assert.equal(store[0].accountantConfirmed, false);
  assert.equal(store[0].accountantConfirmedBy, null);
  assert.equal(notified.pending.length, 1);
  // Tin "Giao dịch mới" không gửi trùng cho Kế toán (đã có tin chờ duyệt riêng)
  assert.deepEqual(notified.byRoles[0].exclude, [5]);
  // Admin tạo cũng chờ duyệt
  await call(controller.create, { user: admin, body: income() });
  assert.equal(store[1].accountantConfirmed, false);
});

test('Kế toán tạo khoản thu → tự xác nhận đã nhận, không báo chờ duyệt', async () => {
  const res = await call(controller.create, { user: accountant, body: income() });
  assert.equal(res.statusCode, 201);
  assert.equal(store[0].accountantConfirmed, true);
  assert.equal(String(store[0].accountantConfirmedBy), String(accountant._id));
  assert.ok(store[0].accountantConfirmedAt instanceof Date);
  assert.equal(notified.pending.length, 0);
});

test('khoản chi: người khác Kế toán không đặt được "đã hoàn" (giữ hành vi cũ)', async () => {
  await call(controller.create, {
    user: admin,
    body: income({ type: 'expense', accountantConfirmed: true }),
  });
  assert.equal(store[0].accountantConfirmed, false);
  await call(controller.create, {
    user: accountant,
    body: income({ type: 'expense', accountantConfirmed: true }),
  });
  assert.equal(store[1].accountantConfirmed, true);
});

test('chỉ role 5 xác nhận được (đơn lẻ + hàng loạt); chỉ khoản thu; dữ liệu đầu vào hợp lệ', async () => {
  const t = (await call(controller.create, { user: sale, body: income() })).body.data;
  for (const user of [sale, admin, { ...admin, roles: [0, 1] }]) {
    assert.equal(
      (await call(controller.confirmIncome, { user, id: t._id, body: { confirmed: true } }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await call(controller.confirmIncomeBulk, {
          user,
          body: { ids: [String(t._id)], confirmed: true },
        })
      ).statusCode,
      403,
    );
  }
  assert.equal(store[0].accountantConfirmed, false);

  assert.equal(
    (
      await call(controller.confirmIncome, {
        user: accountant,
        id: t._id,
        body: { confirmed: 'yes' },
      })
    ).statusCode,
    400,
  );
  const ok = await call(controller.confirmIncome, {
    user: accountant,
    id: t._id,
    body: { confirmed: true },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(store[0].accountantConfirmed, true);
  assert.equal(notified.confirmed.length, 1);
  // Bấm lại: idempotent, không báo lần nữa
  const again = await call(controller.confirmIncome, {
    user: accountant,
    id: t._id,
    body: { confirmed: true },
  });
  assert.equal(again.statusCode, 200);
  assert.equal(notified.confirmed.length, 1);
  // Bỏ xác nhận → chờ duyệt
  await call(controller.confirmIncome, { user: accountant, id: t._id, body: { confirmed: false } });
  assert.equal(store[0].accountantConfirmed, false);
  assert.equal(store[0].accountantConfirmedBy, null);

  // Khoản chi → 400
  const e = (await call(controller.create, { user: sale, body: income({ type: 'expense' }) })).body
    .data;
  assert.equal(
    (
      await call(controller.confirmIncome, {
        user: accountant,
        id: e._id,
        body: { confirmed: true },
      })
    ).statusCode,
    400,
  );
  // Hàng loạt: danh sách rỗng / không phải mảng chuỗi → 400
  for (const ids of [[], 'x', [1], undefined]) {
    assert.equal(
      (
        await call(controller.confirmIncomeBulk, {
          user: accountant,
          body: { ids, confirmed: true },
        })
      ).statusCode,
      400,
    );
  }
});

test('duyệt hàng loạt: chỉ đổi khoản đang chờ, đếm đúng, một lần báo', async () => {
  const a = (await call(controller.create, { user: sale, body: income({ amount: 100 }) })).body
    .data;
  const b = (await call(controller.create, { user: admin, body: income({ amount: 200 }) })).body
    .data;
  const c = (await call(controller.create, { user: accountant, body: income({ amount: 300 }) }))
    .body.data;
  store[2].accountantConfirmedAt = new Date('2026-01-01'); // đã duyệt từ trước
  const res = await call(controller.confirmIncomeBulk, {
    user: accountant,
    body: { ids: [a, b, c, a].map((t) => String(t._id)), confirmed: true },
  });
  assert.equal(res.statusCode, 200);
  // c đã duyệt từ trước → bỏ qua; trùng id gộp lại
  assert.deepEqual(res.body.data, { requested: 3, updated: 2, skipped: [String(c._id)] });
  assert.ok(store.every((t) => t.accountantConfirmed));
  await new Promise((r) => setImmediate(r));
  assert.equal(notified.confirmed.length, 1);
  assert.deepEqual(
    notified.confirmed[0].ids.map(String).sort(),
    [a, b].map((t) => String(t._id)).sort(),
  );
});

test('khoá sau xác nhận: người khác KT không sửa tiền / ngày / lớp / loại / danh mục, không xoá; mô tả vẫn sửa được', async () => {
  const t = (await call(controller.create, { user: sale, body: income() })).body.data;
  // Còn chờ duyệt: người tạo sửa số tiền được
  assert.equal(
    (await call(controller.update, { user: sale, id: t._id, body: { amount: 1_600_000 } }))
      .statusCode,
    200,
  );
  await call(controller.confirmIncome, { user: accountant, id: t._id, body: { confirmed: true } });

  const changes = [
    { amount: 1 },
    { date: '2026-09-30' },
    { customer: String(new Types.ObjectId()) },
    { type: 'expense' },
    { categoryId: String(new Types.ObjectId()) },
    { season: String(new Types.ObjectId()) },
  ];
  for (const body of changes) {
    for (const user of [sale, admin]) {
      const res = await call(controller.update, { user, id: t._id, body });
      assert.equal(res.statusCode, 403, JSON.stringify(body));
      assert.match(res.body.message, /Kế toán xác nhận/);
    }
  }
  for (const user of [sale, admin]) {
    assert.equal((await call(controller.remove, { user, id: t._id })).statusCode, 403);
  }
  assert.equal(store.length, 1);
  assert.equal(store[0].amount, 1_600_000);

  // Form gửi lại nguyên giá trị (ngày dạng YYYY-MM-DD) + mô tả mới → được, không ghi đè field khoá
  const res = await call(controller.update, {
    user: sale,
    id: t._id,
    body: {
      ...income({ amount: 1_600_000, description: 'Đã sửa mô tả' }),
      categoryId: store[0].categoryId,
      customer: null,
      date: '2026-10-02',
      season: String(season),
      accountantConfirmed: false,
    },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(store[0].description, 'Đã sửa mô tả');
  assert.equal(store[0].accountantConfirmed, true);

  // Kế toán vẫn sửa / xoá được
  assert.equal(
    (await call(controller.update, { user: accountant, id: t._id, body: { amount: 2 } }))
      .statusCode,
    200,
  );
  assert.equal(store[0].amount, 2);
  assert.equal((await call(controller.remove, { user: accountant, id: t._id })).statusCode, 200);
  assert.equal(store.length, 0);
});

test('đổi Chi → Thu bởi người khác KT: thành khoản thu chờ duyệt', async () => {
  const e = (await call(controller.create, { user: admin, body: income({ type: 'expense' }) })).body
    .data;
  store[0].accountantConfirmed = true; // chi đã hoàn
  const res = await call(controller.update, { user: admin, id: e._id, body: { type: 'income' } });
  assert.equal(res.statusCode, 200);
  assert.equal(store[0].type, 'income');
  assert.equal(store[0].accountantConfirmed, false);
  assert.equal(notified.pending.length, 1);
});

test('Tổng hợp / Theo bộ lọc: khoản thu chờ duyệt không vào Tổng thu, Lợi nhuận; Chưa hoàn chỉ là khoản chi', async () => {
  store = fixture();
  const totals = await controller.filteredTotals({});
  assert.deepEqual(totals, {
    income: 3_000_000,
    incomeCount: 2,
    pendingIncome: 12_000_000,
    pendingIncomeCount: 2,
    expense: 7_000_000,
    expenseCount: 2,
    pendingRefund: 3_000_000,
  });

  const res = await call(controller.getSummary, { user: admin });
  assert.equal(res.statusCode, 200);
  const sum = (k) => res.body.data.reduce((s, r) => s + r[k], 0);
  assert.equal(sum('income'), 3_000_000);
  assert.equal(sum('pendingIncome'), 12_000_000);
  assert.equal(sum('pendingIncomeCount'), 2);
  assert.equal(sum('expense'), 7_000_000);
  assert.equal(sum('pendingRefund'), 3_000_000);
  assert.equal(sum('pendingRefundCount'), 1);
  const rowA = res.body.data.find((r) => String(r._id) === String(customerA));
  assert.equal(rowA.income, 1_000_000);
  assert.equal(rowA.pendingIncome, 5_000_000);

  // Lọc: thu chờ duyệt / đã nhận; "chưa hoàn" chỉ khoản chi
  const list = async (query) => {
    Transaction.find = (filter) => chain(store.filter(sift(filter)));
    const r = await call(controller.getAll, { user: admin, query });
    return r.body.data;
  };
  assert.deepEqual(
    (await list({ incomeStatus: 'pending' })).map((t) => t.amount).sort(),
    [5_000_000, 7_000_000],
  );
  assert.deepEqual(
    (await list({ incomeStatus: 'received' })).map((t) => t.amount).sort(),
    [1_000_000, 2_000_000],
  );
  assert.deepEqual(
    (await list({ refund: 'pending' })).map((t) => t.amount),
    [3_000_000],
  );
  assert.deepEqual(await list({ refund: 'pending', incomeStatus: 'pending' }), []);
  assert.deepEqual(await list({ type: 'expense', incomeStatus: 'pending' }), []);
  assert.equal(
    (await call(controller.getAll, { user: admin, query: { incomeStatus: 'x' } })).statusCode,
    400,
  );
});

test('Tổng quan & Báo cáo (đã thu, công nợ, doanh thu thực tế, thu không gắn lớp) bỏ khoản thu chờ duyệt', async () => {
  store = fixture();
  const origCustomerFind = Customer.find;
  const origCustomerCount = Customer.countDocuments;
  const origUserFind = User.find;
  const origSchedule = { count: Schedule.countDocuments, find: Schedule.find };
  Schedule.countDocuments = async () => 0;
  Schedule.find = () => chain([]);
  Customer.find = () =>
    chain([
      {
        _id: customerA,
        className: '12A1',
        status: 'deposited',
        total: 10,
        contract: { total: 20_000_000 },
      },
    ]);
  Customer.countDocuments = async () => 1;
  User.find = () => chain([]);
  try {
    const actual = await call(reportController.getActualRevenueReport, { user: admin, query: {} });
    assert.equal(actual.body.data.total, 1_000_000);
    assert.equal(actual.body.data.unlinkedIncome, 2_000_000);
    const status = await call(reportController.getStatusReport, { user: admin, query: {} });
    assert.equal(status.body.data.debt.collected, 1_000_000);
    assert.equal(status.body.data.debt.outstanding, 19_000_000);

    const dash = await call(dashboardController.getStats, { user: admin, query: { months: '24' } });
    // Lọc ngày của tổng quan tính theo "bây giờ" — đặt ngày giao dịch vào trong cửa sổ
    assert.equal(dash.statusCode, 200);
    store.forEach((t) => (t.date = new Date()));
    const dash2 = await call(dashboardController.getStats, {
      user: { ...admin, roles: [1] },
      query: {},
    });
    assert.deepEqual(dash2.body.data.totals, {
      income: 3_000_000,
      expense: 7_000_000,
      profit: -4_000_000,
    });
    assert.equal(
      dash2.body.data.daily.reduce((s, d) => s + d.income, 0),
      3_000_000,
    );
  } finally {
    Customer.find = origCustomerFind;
    Customer.countDocuments = origCustomerCount;
    User.find = origUserFind;
    Schedule.countDocuments = origSchedule.count;
    Schedule.find = origSchedule.find;
  }
});

test('Telegram: duyệt hàng loạt gửi MỘT tin gộp cho mỗi người tạo, bỏ người tạo là Kế toán', async () => {
  incomeNotifications.notifyIncomeConfirmed = originals['n.notifyIncomeConfirmed'];
  const ids = [
    new Types.ObjectId(),
    new Types.ObjectId(),
    new Types.ObjectId(),
    new Types.ObjectId(),
  ];
  Transaction.find = () =>
    chain([
      {
        _id: ids[0],
        amount: 100_000,
        createdBy: sale._id,
        customer: { className: '12A1' },
        description: 'Cọc <b>',
      },
      { _id: ids[1], amount: 200_000, createdBy: sale._id, customer: null },
      { _id: ids[2], amount: 300_000, createdBy: admin._id, customer: null },
      { _id: ids[3], amount: 400_000, createdBy: accountant._id, customer: null },
    ]);
  incomeNotifications.notifyIncomeConfirmed(ids, accountant);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(notified.user.length, 2);
  const toSale = notified.user.find((m) => m.id === String(sale._id));
  assert.match(toSale.text, /2 khoản thu/);
  assert.match(toSale.text, /300\.000 đ/);
  assert.match(toSale.text, /Cọc &lt;b&gt;/);
  assert.ok(!notified.user.some((m) => m.id === String(accountant._id)));
});

// ── Script đổi tên accountantRefunded → accountantConfirmed ──
const fakeCollection = (docs) => {
  const match = (f) => docs.filter(sift(f));
  return {
    docs,
    countDocuments: async (f) => match(f).length,
    aggregate: (p) => ({ toArray: async () => runPipeline(p, docs) }),
    updateMany: async (f, u) => {
      const hit = match(f);
      for (const d of hit) {
        if (Array.isArray(u)) {
          for (const [k, expr] of Object.entries(u[0].$set)) d[k] = evalExpr(expr, d);
        } else {
          Object.assign(d, u.$set ?? {});
          for (const k of Object.keys(u.$unset ?? {})) delete d[k];
        }
      }
      return { modifiedCount: hit.length };
    },
  };
};

test('script migrate: copy → đánh dấu thu cũ đã nhận → drop-old; idempotent, không đụng khoản thu mới', async () => {
  const old = new Date('2026-01-01');
  const cutoff = new Date('2026-06-01');
  const col = fakeCollection([
    { _id: 1, type: 'expense', amount: 10, accountantRefunded: true, createdAt: old },
    { _id: 2, type: 'expense', amount: 20, accountantRefunded: false, createdAt: old },
    { _id: 3, type: 'income', amount: 30, accountantRefunded: false, createdAt: old },
    { _id: 4, type: 'income', amount: 40, accountantRefunded: true, createdAt: old },
    // Code cũ tạo SAU mốc → chưa đánh dấu (chờ duyệt)
    {
      _id: 5,
      type: 'income',
      amount: 50,
      accountantRefunded: false,
      createdAt: new Date('2026-07-01'),
    },
    // Code mới tạo (luôn có accountantConfirmedAt, null khi chờ duyệt) → không bao giờ bị đổi
    {
      _id: 6,
      type: 'income',
      amount: 60,
      accountantConfirmed: false,
      accountantConfirmedAt: null,
      createdAt: old,
    },
    // Khoản thu rất cũ: trước khi có field accountantRefunded, thiếu cả createdAt
    { _id: 7, type: 'income', amount: 70 },
  ]);
  const logs = [];
  const quiet = { log: (m) => logs.push(m) };
  const snapshot = () => JSON.stringify(col.docs);
  const by = (id) => col.docs.find((d) => d._id === id);
  const run = (over) =>
    migrateAccountantConfirmed(col, {
      apply: true,
      dropOld: false,
      before: cutoff,
      ...quiet,
      ...over,
    });

  const before = snapshot();
  const dry = await run({ apply: false, dropOld: true });
  assert.deepEqual(dry, { copied: 0, synced: 0, markedReceived: 0, dropped: 0 });
  assert.equal(snapshot(), before, 'dry-run không được ghi');
  assert.ok(
    logs.some((l) => /không có field accountantRefunded.*: 1$/.test(l)),
    logs.join('\n'),
  );

  const r1 = await run();
  assert.deepEqual(r1, { copied: 6, synced: 0, markedReceived: 2, dropped: 0 });
  assert.deepEqual(
    col.docs.map((d) => [d._id, d.accountantConfirmed]),
    [
      [1, true],
      [2, false],
      [3, true],
      [4, true],
      [5, false],
      [6, false],
      [7, true],
    ],
  );
  assert.equal(by(1).accountantRefunded, true, 'bước 1-2 không xoá field cũ');

  // Trong lúc chuyển giao: code cũ đánh dấu chi #2 đã hoàn; code mới (KT) bỏ hoàn chi #1 và bỏ
  // xác nhận thu #4 → chạy lại chỉ đồng bộ #2, không ghi đè thao tác ở code mới
  by(2).accountantRefunded = true;
  Object.assign(by(1), { accountantConfirmed: false, accountantConfirmedAt: null });
  Object.assign(by(4), { accountantConfirmed: false, accountantConfirmedAt: null });
  const r2 = await run({ before: new Date() });
  assert.deepEqual(
    r2,
    { copied: 0, synced: 1, markedReceived: 1, dropped: 0 },
    'thu #5 (trước mốc mới)',
  );
  assert.equal(by(2).accountantConfirmed, true);
  assert.equal(by(1).accountantConfirmed, false);
  assert.equal(by(4).accountantConfirmed, false, 'KT đã bỏ xác nhận ở code mới → giữ nguyên');
  assert.equal(by(6).accountantConfirmed, false, 'khoản thu do code mới tạo vẫn chờ duyệt');
  const settled = snapshot();
  const r3 = await run({ before: new Date() });
  assert.deepEqual(r3, { copied: 0, synced: 0, markedReceived: 0, dropped: 0 });
  assert.equal(snapshot(), settled);

  const r4 = await run({ before: new Date(), dropOld: true });
  assert.equal(r4.dropped, 5);
  assert.ok(col.docs.every((d) => !('accountantRefunded' in d)));
  const final = snapshot();
  await run({ before: new Date(), dropOld: true });
  assert.equal(snapshot(), final, 'chạy lại sau drop-old không đổi gì');
});

test('duyệt hàng loạt: id sai / không tồn tại / khoản chi bị bỏ qua, phần hợp lệ vẫn được duyệt', async () => {
  const a = (await call(controller.create, { user: sale, body: income({ amount: 100 }) })).body
    .data;
  const e = (await call(controller.create, { user: sale, body: income({ type: 'expense' }) })).body
    .data;
  const missing = String(new Types.ObjectId());
  const res = await call(controller.confirmIncomeBulk, {
    user: accountant,
    body: { ids: [String(a._id), 'abc', missing, String(e._id)], confirmed: true },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.updated, 1);
  assert.deepEqual(res.body.data.skipped, ['abc', missing, String(e._id)]);
  assert.equal(store.find((t) => String(t._id) === String(a._id)).accountantConfirmed, true);
  assert.equal(store.find((t) => String(t._id) === String(e._id)).accountantConfirmed, false);
});

test('body có toán tử Mongo ($set, key có dấu chấm, giá trị object) → 400, không đổi gì', async () => {
  const t = (await call(controller.create, { user: sale, body: income() })).body.data;
  const snapshot = JSON.stringify(store);
  const evil = [
    { $set: { accountantConfirmed: true } },
    { $set: { amount: 1 } },
    { $set: { createdBy: String(admin._id) } },
    { description: 'x', $unset: { customer: '' } },
    { 'amount.x': 1 },
    { amount: { $gt: 0 } },
    { customer: { $ne: null } },
    { categoryId: ['a'] },
  ];
  for (const body of evil) {
    const res = await call(controller.update, { user: sale, id: t._id, body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    const created = await call(controller.create, { user: sale, body: { ...income(), ...body } });
    assert.equal(created.statusCode, 400, `create ${JSON.stringify(body)}`);
  }
  assert.equal(JSON.stringify(store), snapshot);

  // Sau khi KT duyệt: $set không vượt được khoá
  await call(controller.confirmIncome, { user: accountant, id: t._id, body: { confirmed: true } });
  const locked = await call(controller.update, {
    user: sale,
    id: t._id,
    body: { $set: { amount: 1 } },
  });
  assert.equal(locked.statusCode, 400);
  assert.equal(store[0].amount, 1_500_000);

  // Field ngoài danh sách bị bỏ qua (không ghi vào DB); người thường không đổi được createdBy
  await call(controller.update, {
    user: sale,
    id: t._id,
    body: { description: 'ok', createdBy: String(admin._id), accountantConfirmedAt: null, foo: 1 },
  });
  assert.equal(store[0].description, 'ok');
  assert.equal(String(store[0].createdBy), String(sale._id));
  assert.ok(store[0].accountantConfirmedAt instanceof Date);
  assert.equal(store[0].foo, undefined);
  const c2 = await call(controller.create, {
    user: sale,
    body: income({ createdBy: String(admin._id), accountantConfirmedBy: String(sale._id) }),
  });
  assert.equal(String(c2.body.data.createdBy), String(sale._id));
  assert.equal(c2.body.data.accountantConfirmedBy, null);
});
