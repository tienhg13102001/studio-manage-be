const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
require('ts-node/register');

const scheduleController = require('../src/controllers/scheduleController');
const customerController = require('../src/controllers/customerController');
const Schedule = require('../src/models/Schedule').default;
const Customer = require('../src/models/Customer').default;
const School = require('../src/models/School').default;

const createMockRes = () => {
  const res = {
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
  };
  return res;
};

const createChain = (result) => {
  const chain = {
    populate() {
      return chain;
    },
    sort() {
      return chain;
    },
    skip() {
      return chain;
    },
    limit() {
      return chain;
    },
    lean: async () => result,
    distinct: async () => result,
  };
  return chain;
};

test('scheduleController.create returns 409 when class already has an active schedule', async () => {
  const origExists = Schedule.exists;
  const customerId = new Types.ObjectId().toString();
  let capturedFilter = null;

  Schedule.exists = async (filter) => {
    capturedFilter = filter;
    return { _id: new Types.ObjectId() };
  };

  try {
    const req = {
      user: { _id: new Types.ObjectId(), roles: [0] },
      body: {
        customer: customerId,
        shootDate: '2027-01-02',
      },
    };
    const res = createMockRes();
    await scheduleController.create(req, res);

    assert.deepEqual(capturedFilter, {
      customer: customerId,
      status: { $ne: 'cancelled' },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /Lớp này đã có lịch chụp đang áp dụng/);
  } finally {
    Schedule.exists = origExists;
  }
});

test('scheduleController.update returns 409 when changing customer to one with an active schedule', async () => {
  const origFindById = Schedule.findById;
  const origExists = Schedule.exists;
  const scheduleId = new Types.ObjectId();
  const currentCustomerId = new Types.ObjectId();
  const targetCustomerId = new Types.ObjectId().toString();
  let capturedFilter = null;

  Schedule.findById = () =>
    createChain({
      _id: scheduleId,
      customer: currentCustomerId,
      status: 'active',
      supportPhotographers: [],
      externalCrew: [],
    });
  Schedule.exists = async (filter) => {
    capturedFilter = filter;
    return { _id: new Types.ObjectId() };
  };

  try {
    const req = {
      params: { id: scheduleId.toString() },
      user: { _id: new Types.ObjectId(), roles: [0] },
      body: { customer: targetCustomerId },
    };
    const res = createMockRes();
    await scheduleController.update(req, res);

    assert.deepEqual(capturedFilter, {
      _id: { $ne: scheduleId },
      customer: targetCustomerId,
      status: { $ne: 'cancelled' },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /Không thể gán thêm lịch cho lớp này/);
  } finally {
    Schedule.findById = origFindById;
    Schedule.exists = origExists;
  }
});

test('scheduleController.update returns 409 when restoring cancelled schedule while another active schedule exists', async () => {
  const origFindById = Schedule.findById;
  const origExists = Schedule.exists;
  const scheduleId = new Types.ObjectId();
  const customerId = new Types.ObjectId();

  Schedule.findById = () =>
    createChain({
      _id: scheduleId,
      customer: customerId,
      status: 'cancelled',
      supportPhotographers: [],
      externalCrew: [],
    });
  Schedule.exists = async () => ({ _id: new Types.ObjectId() });

  try {
    const req = {
      params: { id: scheduleId.toString() },
      user: { _id: new Types.ObjectId(), roles: [0] },
      body: { status: 'active' },
    };
    const res = createMockRes();
    await scheduleController.update(req, res);

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /Huỷ lịch đó trước khi khôi phục lịch này/);
  } finally {
    Schedule.findById = origFindById;
    Schedule.exists = origExists;
  }
});

test('customerController.getAll combines status + includeScheduled + search + customerScope without clobbering $or', async () => {
  const origScheduleFind = Schedule.find;
  const origCustomerFind = Customer.find;
  const origCustomerCount = Customer.countDocuments;
  const origSchoolFind = School.find;

  const scheduledCustomerId = new Types.ObjectId();
  const userId = new Types.ObjectId();
  let capturedCustomerQuery = null;

  School.find = () => createChain([]);
  Schedule.find = () => createChain([scheduledCustomerId]);
  Customer.find = (query) => {
    capturedCustomerQuery = query;
    return createChain([]);
  };
  Customer.countDocuments = async () => 0;

  try {
    const req = {
      user: { _id: userId, roles: [4] },
      query: {
        status: 'deposited,scheduled',
        includeScheduled: 'true',
        search: '12C8',
      },
    };
    const res = createMockRes();
    await customerController.getAll(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(Array.isArray(capturedCustomerQuery.$and), true);
    assert.equal(capturedCustomerQuery.$and.length, 3);
    assert.deepEqual(capturedCustomerQuery.$and[0], {
      $or: [{ className: { $regex: '12C8', $options: 'i' } }],
    });
    assert.deepEqual(capturedCustomerQuery.$and[1], {
      $or: [
        { status: { $in: ['deposited', 'scheduled'] } },
        { _id: { $in: [scheduledCustomerId] } },
      ],
    });
    assert.deepEqual(capturedCustomerQuery.$and[2], {
      $or: [{ createdBy: userId }, { assignedSale: userId }],
    });
  } finally {
    School.find = origSchoolFind;
    Schedule.find = origScheduleFind;
    Customer.find = origCustomerFind;
    Customer.countDocuments = origCustomerCount;
  }
});

test('customerController.getAll attaches hasActiveSchedule when includeHasSchedule=true', async () => {
  const origScheduleFind = Schedule.find;
  const origCustomerFind = Customer.find;
  const origCustomerCount = Customer.countDocuments;

  const id1 = new Types.ObjectId();
  const id2 = new Types.ObjectId();
  let capturedScheduleFilter = null;

  Schedule.find = (filter) => {
    capturedScheduleFilter = filter;
    return createChain([id1]);
  };
  Customer.find = () =>
    createChain([
      { _id: id1, className: '12C8' },
      { _id: id2, className: '12C9' },
    ]);
  Customer.countDocuments = async () => 2;

  try {
    const req = {
      user: { _id: new Types.ObjectId(), roles: [0] },
      query: { includeHasSchedule: 'true' },
    };
    const res = createMockRes();
    await customerController.getAll(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(capturedScheduleFilter, {
      customer: { $in: [id1, id2] },
      status: { $ne: 'cancelled' },
    });
    assert.deepEqual(res.body.data, [
      { _id: id1, className: '12C8', hasActiveSchedule: true },
      { _id: id2, className: '12C9', hasActiveSchedule: false },
    ]);
  } finally {
    Schedule.find = origScheduleFind;
    Customer.find = origCustomerFind;
    Customer.countDocuments = origCustomerCount;
  }
});
