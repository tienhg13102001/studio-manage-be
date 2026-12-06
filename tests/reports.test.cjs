const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
require('ts-node/register');

const r = require('../src/utils/reports');

const user = (name, username = name.toLowerCase()) => ({
  _id: new Types.ObjectId(),
  name,
  username,
});
const school = { _id: new Types.ObjectId(), name: 'THPT Lê Hồng Phong' };
const pkg = { _id: new Types.ObjectId(), name: 'Gói Premium' };
const saleA = user('Sale A');
const saleB = user('Sale B');

const customer = (over = {}) => ({
  _id: new Types.ObjectId(),
  className: '12A1',
  status: 'deposited',
  total: 40,
  schoolId: school,
  assignedSale: saleA,
  createdBy: saleB,
  contract: null,
  ...over,
});

test('lớp đã chốt = từ "Đã cọc" trở đi, không gồm "Không chốt"; thiếu status = new', () => {
  assert.deepEqual(
    [...r.CLOSED_STATUSES],
    ['deposited', 'scheduled', 'shot', 'awaiting_print', 'done'],
  );
  assert.equal(r.isClosedStatus('done'), true);
  assert.equal(r.isClosedStatus('contacted'), false);
  assert.equal(r.isClosedStatus('lost'), false);
  assert.equal(r.isClosedStatus(undefined), false);
  assert.equal(r.normalizeStatus(null), 'new');
  assert.equal(r.normalizeStatus('bogus'), 'new');
});

test('giá trị dự kiến: tổng HĐ → giá/HS trên HĐ → giá/HS của gói → thiếu hợp đồng', () => {
  const pkgPriced = { ...pkg, pricePerMember: 400_000 };
  assert.deepEqual(
    r.expectedValueOf(customer({ contract: { total: 30_000_000, pricePerMember: 500_000 } })),
    {
      value: 30_000_000,
      estimated: false,
      estimateSource: null,
      missingContract: false,
      missingReason: null,
    },
  );
  // Giá HĐ thắng giá gói; cộng dịch vụ thêm
  assert.deepEqual(
    r.expectedValueOf(
      customer({
        total: 40,
        contract: {
          total: null,
          pricePerMember: 500_000,
          package: pkgPriced,
          extraServices: [{ amount: 1_000_000 }, { amount: 0 }],
        },
      }),
    ),
    {
      value: 21_000_000,
      estimated: true,
      estimateSource: 'contract_price',
      missingContract: false,
      missingReason: null,
    },
  );
  // Không có giá HĐ → giá/HS hiện tại của gói
  assert.deepEqual(
    r.expectedValueOf(
      customer({
        total: 30,
        contract: { total: 0, package: pkgPriced, extraServices: [{ amount: 500_000 }] },
      }),
    ),
    {
      value: 12_500_000,
      estimated: true,
      estimateSource: 'package_price',
      missingContract: false,
      missingReason: null,
    },
  );
  // Có giá nhưng sĩ số 0 → thiếu (lý do: sĩ số)
  assert.deepEqual(r.expectedValueOf(customer({ total: 0, contract: { package: pkgPriced } })), {
    value: 0,
    estimated: false,
    estimateSource: null,
    missingContract: true,
    missingReason: 'no_members',
  });
  assert.equal(
    r.expectedValueOf(customer({ contract: { total: 0, pricePerMember: 0 } })).missingReason,
    'no_price',
  );
  assert.equal(
    r.expectedValueOf(customer({ contract: { package: pkg } })).missingReason,
    'no_price',
  ); // gói không có giá
  assert.equal(r.expectedValueOf(customer({ contract: null })).missingContract, true);
});

test('sale / trường / gói: fallback và nhóm mặc định', () => {
  assert.equal(r.saleOf(customer()).name, 'Sale A');
  assert.equal(r.saleOf(customer({ assignedSale: null })).name, 'Sale B');
  // Sale phụ trách đã bị xoá → nhóm "Người dùng đã xoá", không rơi xuống người tạo
  assert.deepEqual(r.saleOf(customer({ assignedSale: r.DELETED_USER })), {
    key: 'deleted',
    name: 'Người dùng đã xoá',
  });
  assert.equal(
    r.saleOf(customer({ assignedSale: null, createdBy: r.DELETED_USER })).key,
    'deleted',
  );
  assert.deepEqual(r.saleOf(customer({ assignedSale: null, createdBy: null })), {
    key: 'none',
    name: 'Chưa giao sale',
  });
  // Không có tên → dùng username
  assert.equal(
    r.saleOf(customer({ assignedSale: { _id: new Types.ObjectId(), username: 'u1' } })).name,
    'u1',
  );
  assert.deepEqual(r.schoolOf(customer({ schoolId: null })), {
    key: 'none',
    name: 'Chưa có trường',
  });
  assert.deepEqual(r.packageOf(customer()), { key: 'none', name: 'Chưa có gói' });
  assert.equal(r.packageOf(customer({ contract: { package: pkg } })).name, 'Gói Premium');
});

const fixture = () => {
  const a = customer({ className: 'A', contract: { total: 30_000_000, package: pkg } }); // chốt, hợp đồng
  const b = customer({
    className: 'B',
    status: 'shot',
    total: 10,
    assignedSale: saleB,
    contract: { pricePerMember: 1_000_000 },
  }); // chốt, ước tính 10tr
  const c = customer({ className: 'C', status: 'scheduled', assignedSale: null, createdBy: null }); // thiếu HĐ
  const d = customer({ className: 'D', status: 'lost' }); // không chốt nhưng đã nộp tiền
  const e = customer({ className: 'E', status: undefined }); // cũ, chưa có status
  const collected = new Map([
    [String(a._id), 10_000_000],
    [String(b._id), 12_000_000], // thu dư 2tr
    [String(c._id), 3_000_000], // thiếu HĐ nhưng đã thu → không thành "thu dư"
    [String(d._id), 1_000_000],
  ]);
  return r.buildClassRows([a, b, c, d, e], collected);
};

test('buildClassRows: lớp chưa chốt không có giá trị dự kiến; còn lại = dự kiến − đã thu', () => {
  const rows = fixture();
  const byName = Object.fromEntries(rows.map((x) => [x.className, x]));
  assert.equal(byName.A.remaining, 20_000_000);
  assert.equal(byName.B.remaining, -2_000_000);
  assert.equal(byName.B.estimated, true);
  assert.equal(byName.C.missingContract, true);
  assert.equal(byName.D.expected, 0);
  assert.equal(byName.D.remaining, 0); // chưa chốt → không có công nợ
  assert.equal(byName.C.remaining, 0); // thiếu hợp đồng → không tính thu dư
  assert.equal(byName.D.closed, false);
  assert.equal(byName.E.status, 'new');
});

test('buildStatusReport: đếm theo trạng thái, công nợ sắp giảm dần, nhóm theo sale', () => {
  const rep = r.buildStatusReport(fixture());
  assert.equal(rep.totalClasses, 5);
  const counts = Object.fromEntries(rep.statusCounts.map((s) => [s.status, s.count]));
  assert.deepEqual(counts, {
    new: 1,
    contacting: 0,
    contacted: 0,
    deposited: 1,
    scheduled: 1,
    shot: 1,
    awaiting_print: 0,
    done: 0,
    lost: 1,
  });
  assert.equal(rep.statusCounts[0].label, 'Chưa làm việc');
  assert.deepEqual(
    rep.debt.rows.map((x) => x.className),
    ['A', 'B', 'C'],
  );
  assert.equal(rep.debt.expected, 40_000_000);
  assert.equal(rep.debt.collected, 22_000_000);
  assert.equal(rep.debt.missingContractCount, 1);
  assert.equal(rep.debt.outstanding, 20_000_000);
  assert.equal(rep.debt.overpaid, 2_000_000);
  const saleAGroup = rep.bySale.find((s) => s.name === 'Sale A');
  assert.equal(saleAGroup.count, 3); // A, D, E
  assert.equal(saleAGroup.counts.lost, 1);
  assert.ok(rep.bySale.some((s) => s.key === 'none' && s.count === 1));
});

test('buildExpectedReport: tổng = hợp đồng + ước tính; thiếu hợp đồng tách riêng', () => {
  const rep = r.buildExpectedReport(fixture());
  assert.equal(rep.total, 40_000_000);
  assert.equal(rep.fromContracts, 30_000_000);
  assert.equal(rep.estimated, 10_000_000);
  assert.equal(rep.closedCount, 3);
  assert.deepEqual(
    rep.missingContract.map((x) => x.className),
    ['C'],
  );
  assert.deepEqual(
    rep.rows.map((x) => x.className),
    ['A', 'B'],
  );
  assert.deepEqual(
    rep.byPackage.map((g) => [g.name, g.value]),
    [
      ['Gói Premium', 30_000_000],
      ['Chưa có gói', 10_000_000],
    ],
  );
  assert.deepEqual(
    rep.bySale.map((g) => [g.name, g.count, g.value]),
    [
      ['Sale A', 1, 30_000_000],
      ['Sale B', 1, 10_000_000],
    ],
  );
});

test('buildActualReport: mọi khoản thu gắn lớp (kể cả lớp không chốt); bảng = lớp chốt + lớp có thu', () => {
  const rep = r.buildActualReport(fixture(), 5_000_000);
  assert.equal(rep.unlinkedIncome, 5_000_000); // chỉ đối chiếu, không cộng vào tổng
  assert.equal(rep.total, 26_000_000);
  assert.equal(rep.payingCount, 4);
  assert.equal(rep.expected, 40_000_000);
  assert.equal(rep.collectedFromClosed, 22_000_000); // không gồm lớp thiếu hợp đồng
  assert.deepEqual(
    rep.rows.map((x) => x.className),
    ['B', 'A', 'C', 'D'],
  );
  assert.deepEqual(
    rep.bySale.map((g) => [g.name, g.value]),
    [
      ['Sale B', 12_000_000],
      ['Sale A', 11_000_000],
      ['Chưa giao sale', 3_000_000],
    ],
  );
  assert.equal(
    rep.bySchool.reduce((s, g) => s + g.value, 0),
    rep.total,
  );
});
