const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const { Types } = require('mongoose');
require('ts-node/register');

const controller = require('../src/controllers/equipmentController');
const Equipment = require('../src/models/Equipment').default;
const EquipmentLog = require('../src/models/EquipmentLog').default;
const User = require('../src/models/User').default;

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
    lean: async () => result,
  };
  return q;
};

const admin = { _id: new Types.ObjectId(), name: 'Admin', roles: [1] };
const photographer = { _id: new Types.ObjectId(), name: 'Thợ', roles: [3] };

/**
 * Kho giả cho một thiết bị: findOneAndUpdate áp dụng đúng filter (status $in / $ne, holder $ne)
 * để kiểm tra logic giao/nhận mà không cần MongoDB.
 */
let doc;
let logs;
let notified;
const originals = {};

const matches = (filter) => {
  if (String(filter._id) !== String(doc._id)) return false;
  const { status, holder } = filter;
  if (status?.$in && !status.$in.includes(doc.status)) return false;
  if (status?.$ne !== undefined && doc.status === status.$ne) return false;
  if (holder && '$ne' in holder) {
    const cur = doc.holder ? String(doc.holder) : null;
    const ne = holder.$ne === null ? null : String(holder.$ne);
    if (cur === ne) return false;
  }
  return true;
};

beforeEach(() => {
  doc = {
    _id: new Types.ObjectId(),
    name: 'Canon R6',
    serial: 'C-01',
    status: 'available',
    holder: null,
  };
  logs = [];
  notified = [];
  originals.findOneAndUpdate = Equipment.findOneAndUpdate;
  originals.findById = Equipment.findById;
  originals.exists = Equipment.exists;
  originals.logCreate = EquipmentLog.create;
  originals.userFindById = User.findById;

  Equipment.findOneAndUpdate = (filter, update) => {
    if (!matches(filter)) return chain(null);
    const prev = { ...doc };
    Object.assign(doc, update.$set);
    return chain(prev);
  };
  Equipment.findById = (id) => chain(String(id) === String(doc._id) ? { ...doc } : null);
  Equipment.exists = async (filter) =>
    String(filter._id) === String(doc._id) ? { _id: doc._id } : null;
  EquipmentLog.create = async (entry) => {
    logs.push(entry);
    return entry;
  };
  // Người nhận hợp lệ, chưa liên kết Telegram → notifyUser không gửi gì
  User.findById = (id) => {
    notified.push(String(id));
    return chain({ _id: id, name: 'Người nhận', isActive: true, telegramId: null });
  };
});

afterEach(() => {
  Equipment.findOneAndUpdate = originals.findOneAndUpdate;
  Equipment.findById = originals.findById;
  Equipment.exists = originals.exists;
  EquipmentLog.create = originals.logCreate;
  User.findById = originals.userFindById;
});

const call = async (fn, { user = admin, body = {}, id = doc._id } = {}) => {
  const res = createMockRes();
  await fn({ user, body, params: { id: String(id) }, query: {} }, res);
  return res;
};

test('assign from storage sets holder, status in_use and logs "assign"', async () => {
  const userA = new Types.ObjectId().toString();
  const res = await call(controller.assign, { body: { userId: userA, note: 'Show cưới' } });

  assert.equal(res.statusCode, 200);
  assert.equal(String(doc.holder), userA);
  assert.equal(doc.status, 'in_use');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'assign');
  assert.equal(logs[0].fromUser, null);
  assert.equal(String(logs[0].toUser), userA);
  assert.equal(logs[0].fromStatus, 'available');
  assert.equal(logs[0].toStatus, 'in_use');
  assert.equal(logs[0].note, 'Show cưới');
  assert.equal(String(logs[0].performedBy), String(admin._id));
  // notifyUser (fire-and-forget) tra telegramId của người nhận: 1 lần kiểm tra + 1 lần thông báo
  await new Promise((r) => setImmediate(r));
  assert.equal(notified.filter((u) => u === userA).length, 2);
});

test('assigning a held device to someone else transfers directly (A → B) in one log', async () => {
  const userA = new Types.ObjectId();
  const userB = new Types.ObjectId().toString();
  doc.status = 'in_use';
  doc.holder = userA;

  const res = await call(controller.assign, { body: { userId: userB } });

  assert.equal(res.statusCode, 200);
  assert.equal(String(doc.holder), userB);
  assert.equal(doc.status, 'in_use');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'transfer');
  assert.equal(String(logs[0].fromUser), String(userA));
  assert.equal(String(logs[0].toUser), userB);
});

test('assigning to the current holder is rejected with 409', async () => {
  const userA = new Types.ObjectId();
  doc.status = 'in_use';
  doc.holder = userA;

  const res = await call(controller.assign, { body: { userId: String(userA) } });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /đang cầm/);
  assert.equal(logs.length, 0);
});

for (const blocked of ['repair', 'broken', 'lost', 'retired']) {
  test(`cannot assign a device whose status is ${blocked}`, async () => {
    doc.status = blocked;
    const res = await call(controller.assign, {
      body: { userId: new Types.ObjectId().toString() },
    });

    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /Trong kho/);
    assert.equal(doc.status, blocked);
    assert.equal(doc.holder, null);
    assert.equal(logs.length, 0);
  });
}

test('return clears holder, sets available and logs the previous holder', async () => {
  const userA = new Types.ObjectId();
  doc.status = 'in_use';
  doc.holder = userA;

  const res = await call(controller.returnToStorage, { body: { note: 'Đủ phụ kiện' } });

  assert.equal(res.statusCode, 200);
  assert.equal(doc.holder, null);
  assert.equal(doc.status, 'available');
  assert.equal(logs[0].action, 'return');
  assert.equal(String(logs[0].fromUser), String(userA));
  assert.equal(logs[0].toStatus, 'available');
});

test('return on a device nobody holds is rejected with 409', async () => {
  const res = await call(controller.returnToStorage);
  assert.equal(res.statusCode, 409);
  assert.equal(logs.length, 0);
});

test('setting status broken clears the holder; history keeps the last holder', async () => {
  const userA = new Types.ObjectId();
  doc.status = 'in_use';
  doc.holder = userA;

  const res = await call(controller.changeStatus, { body: { status: 'broken', note: 'Rơi vỡ' } });

  assert.equal(res.statusCode, 200);
  assert.equal(doc.status, 'broken');
  assert.equal(doc.holder, null);
  assert.equal(logs[0].action, 'status');
  assert.equal(String(logs[0].fromUser), String(userA));
  assert.equal(logs[0].fromStatus, 'in_use');
  assert.equal(logs[0].toStatus, 'broken');
});

test('status in_use cannot be set directly, and invalid statuses are rejected', async () => {
  let res = await call(controller.changeStatus, { body: { status: 'in_use' } });
  assert.equal(res.statusCode, 400);
  res = await call(controller.changeStatus, { body: { status: 'stolen' } });
  assert.equal(res.statusCode, 400);
  assert.equal(logs.length, 0);
});

test('setting the same status again is a 409, not a duplicate log', async () => {
  doc.status = 'repair';
  const res = await call(controller.changeStatus, { body: { status: 'repair' } });
  assert.equal(res.statusCode, 409);
  assert.equal(logs.length, 0);
});

test('non-admin roles get 403 on every write action and nothing changes', async () => {
  const userA = new Types.ObjectId().toString();
  const writes = [
    [controller.assign, { userId: userA }],
    [controller.returnToStorage, {}],
    [controller.changeStatus, { status: 'broken' }],
    [controller.create, { name: 'Lens' }],
    [controller.update, { name: 'Lens' }],
    [controller.remove, {}],
  ];
  for (const [fn, body] of writes) {
    const res = await call(fn, { user: photographer, body });
    assert.equal(res.statusCode, 403, fn.name);
    assert.equal(res.body.success, false);
  }
  assert.equal(doc.status, 'available');
  assert.equal(doc.holder, null);
  assert.equal(logs.length, 0);
});

test('parseEquipmentBody validates name, price and image data URLs', async () => {
  assert.match((await controller.parseEquipmentBody({ name: '  ' })).error, /Tên thiết bị/);
  assert.match(
    (await controller.parseEquipmentBody({ name: 'Lens', purchasePrice: -1 })).error,
    /Giá mua/,
  );
  assert.match(
    (await controller.parseEquipmentBody({ name: 'Lens', image: 'http://x', thumbnail: 'y' }))
      .error,
    /Ảnh/,
  );
  const ok = await controller.parseEquipmentBody({
    name: ' Lens 50mm ',
    serial: ' L-50 ',
    purchasePrice: 2_000_000,
    purchaseDate: '2026-01-15',
    image: 'data:image/jpeg;base64,AAAA',
    thumbnail: 'data:image/jpeg;base64,BBBB',
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.value.name, 'Lens 50mm');
  assert.equal(ok.value.serial, 'L-50');
  assert.equal(ok.value.purchasePrice, 2_000_000);
  assert.equal(ok.value.image, 'data:image/jpeg;base64,AAAA');
  const keep = await controller.parseEquipmentBody({ name: 'Lens' });
  assert.equal('image' in keep.value, false, 'omitting image keeps the stored one');
  const cleared = await controller.parseEquipmentBody({ name: 'Lens', image: null });
  assert.equal(cleared.value.image, null);
  assert.equal(cleared.value.thumbnail, null);
});

test('a failing history write does not fail an assign that already committed', async () => {
  const origError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  EquipmentLog.create = async () => {
    throw new Error('disk full');
  };
  try {
    const userA = new Types.ObjectId().toString();
    const res = await call(controller.assign, { body: { userId: userA } });
    assert.equal(res.statusCode, 200);
    assert.equal(String(doc.holder), userA);
    assert.ok(errors.some((e) => String(e[0]).includes('lịch sử')));
  } finally {
    console.error = origError;
  }
});

test('parseEquipmentBody caps name, serial and note length', async () => {
  const long = (n) => 'x'.repeat(n);
  assert.match((await controller.parseEquipmentBody({ name: long(201) })).error, /Tên thiết bị/);
  assert.match(
    (await controller.parseEquipmentBody({ name: 'Lens', serial: long(201) })).error,
    /serial/,
  );
  assert.match(
    (await controller.parseEquipmentBody({ name: 'Lens', note: long(1001) })).error,
    /Ghi chú/,
  );
  assert.equal((await controller.parseEquipmentBody({ name: long(200) })).error, undefined);
});

test('deleting a user who still holds equipment is blocked with 409 listing devices', async () => {
  const userController = require('../src/controllers/userController');
  const origFind = Equipment.find;
  const origDelete = User.findByIdAndDelete;
  let deleted = false;
  Equipment.find = () => {
    const q = {
      select: () => q,
      sort: () => q,
      lean: async () => [{ name: 'Canon R6' }, { name: 'Sigma 24-70' }],
    };
    return q;
  };
  User.findByIdAndDelete = async () => {
    deleted = true;
    return {};
  };
  try {
    const res = createMockRes();
    await userController.remove({ params: { id: new Types.ObjectId().toString() } }, res);
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /Canon R6, Sigma 24-70/);
    assert.equal(deleted, false);
  } finally {
    Equipment.find = origFind;
    User.findByIdAndDelete = origDelete;
  }
});

test('purchasePrice is stripped server-side for non-admins (list incl. holder=me, and detail)', async () => {
  const stored = {
    _id: doc._id,
    name: 'Canon R6',
    status: 'in_use',
    holder: photographer._id,
    purchasePrice: 45_000_000,
    image: 'data:image/jpeg;base64,AAAA',
    thumbnail: 'data:image/jpeg;base64,BBBB',
  };
  /** Query giả áp dụng projection loại trừ ("-a -b") giống Mongoose */
  const projected = () => {
    const excluded = [];
    const q = {
      select(spec) {
        String(spec || '')
          .split(/\s+/)
          .filter((f) => f.startsWith('-'))
          .forEach((f) => excluded.push(f.slice(1)));
        return q;
      },
      populate: () => q,
      collation: () => q,
      sort: () => q,
      lean: async () => {
        const out = { ...stored };
        excluded.forEach((f) => delete out[f]);
        return out;
      },
    };
    return q;
  };
  const origFind = Equipment.find;
  Equipment.find = () => {
    const q = projected();
    const lean = q.lean;
    q.lean = async () => [await lean()];
    return q;
  };
  Equipment.findById = () => projected();

  const read = async (fn, user, query = {}) => {
    const res = createMockRes();
    await fn({ user, params: { id: String(doc._id) }, query, body: {} }, res);
    assert.equal(res.statusCode, 200);
    return res.body.data;
  };
  try {
    const nonAdminList = await read(controller.getAll, photographer);
    const nonAdminMine = await read(controller.getAll, photographer, { holder: 'me' });
    const nonAdminDetail = await read(controller.getOne, photographer);
    assert.equal('purchasePrice' in nonAdminList[0], false);
    assert.equal('purchasePrice' in nonAdminMine[0], false);
    assert.equal('purchasePrice' in nonAdminDetail, false);
    assert.equal('image' in nonAdminList[0], false, 'list never carries the large image');
    assert.equal(nonAdminDetail.image, stored.image, 'detail still has the image');

    const adminList = await read(controller.getAll, admin);
    const adminDetail = await read(controller.getOne, admin);
    assert.equal(adminList[0].purchasePrice, 45_000_000);
    assert.equal(adminDetail.purchasePrice, 45_000_000);
    assert.equal('image' in adminList[0], false);
  } finally {
    Equipment.find = origFind;
  }
});
