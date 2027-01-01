const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
require('ts-node/register');

const { removeBulk } = require('../src/controllers/studentController');
const Student = require('../src/models/Student').default;
const Customer = require('../src/models/Customer').default;
const SizeChangeRequest = require('../src/models/SizeChangeRequest').default;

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

/** Chạy removeBulk với DB giả; `found` = học sinh khớp truy vấn. */
const run = async (t, { body, roles = [0], found = [], ownIds = [] }) => {
  const calls = { query: null, students: null, sizes: null };
  t.mock.method(Student, 'find', (query) => {
    calls.query = query;
    return { select: () => ({ lean: async () => found.map((_id) => ({ _id })) }) };
  });
  t.mock.method(Student, 'deleteMany', async (q) => {
    calls.students = q;
    return { deletedCount: found.length };
  });
  t.mock.method(SizeChangeRequest, 'deleteMany', async (q) => {
    calls.sizes = q;
  });
  t.mock.method(Customer, 'find', () => ({ distinct: async () => ownIds }));
  const res = createMockRes();
  await removeBulk({ user: { _id: new Types.ObjectId(), roles }, body }, res);
  return { res, calls };
};

test('removeBulk xoá học sinh kèm yêu cầu đổi size, báo số bỏ qua', async (t) => {
  const a = new Types.ObjectId();
  const gone = new Types.ObjectId();
  const { res, calls } = await run(t, {
    body: { ids: [String(a), String(a), String(gone)] },
    found: [a],
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data, { requested: 2, deleted: 1 });
  assert.deepEqual(calls.students, { _id: { $in: [a] } });
  assert.deepEqual(calls.sizes, { student: { $in: [a] } });
  assert.equal('customer' in calls.query, false);
});

test('removeBulk giới hạn CTV sale trong lớp của mình', async (t) => {
  const own = new Types.ObjectId();
  const { res, calls } = await run(t, {
    body: { ids: [String(new Types.ObjectId())] },
    roles: [4],
    ownIds: [own],
  });
  assert.deepEqual(calls.query.customer, { $in: [own] });
  assert.equal(calls.students, null);
  assert.equal(res.body.data.deleted, 0);
});

test('removeBulk từ chối ids không hợp lệ', async (t) => {
  for (const body of [undefined, {}, { ids: [] }, { ids: ['x'] }, { ids: [{ $ne: null }] }]) {
    const { res, calls } = await run(t, { body });
    assert.equal(res.statusCode, 400);
    assert.equal(calls.students, null);
    t.mock.restoreAll();
  }
});
