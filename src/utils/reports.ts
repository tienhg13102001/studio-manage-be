import {
  CUSTOMER_STATUS_LABELS,
  CUSTOMER_STATUS_ORDER,
  CUSTOMER_STATUSES,
  type CustomerStatus,
} from '../models/Customer';

/**
 * Tính toán thuần cho trang Báo cáo (không đụng DB) — controller nạp lớp + tổng thu rồi gọi các hàm
 * ở đây. Tách riêng để kiểm thử (backend/tests/reports.test.cjs).
 */

/** Lớp đã chốt: từ "Đã cọc" trở đi trong quy trình (không tính "Không chốt"). */
export const CLOSED_STATUSES: readonly CustomerStatus[] = CUSTOMER_STATUS_ORDER.slice(
  CUSTOMER_STATUS_ORDER.indexOf('deposited'),
);

/** Dữ liệu cũ chưa có `status` được tính là `new` (giống danh sách / đếm trạng thái lớp). */
export const normalizeStatus = (status: string | null | undefined): CustomerStatus =>
  (CUSTOMER_STATUSES as readonly string[]).includes(status ?? '')
    ? (status as CustomerStatus)
    : 'new';

export const isClosedStatus = (status: string | null | undefined): boolean =>
  CLOSED_STATUSES.includes(normalizeStatus(status));

export const NO_SALE = { key: 'none', name: 'Chưa giao sale' } as const;
export const NO_SCHOOL = { key: 'none', name: 'Chưa có trường' } as const;
export const NO_PACKAGE = { key: 'none', name: 'Chưa có gói' } as const;
export const DELETED_USER_GROUP = { key: 'deleted', name: 'Người dùng đã xoá' } as const;

/** Lớp có trỏ tới một user nhưng user đó không còn trong DB (đã xoá). */
export const DELETED_USER = 'deleted' as const;

type Ref = { _id: unknown; name?: string | null; username?: string | null } | null | undefined;
type UserRef = Ref | typeof DELETED_USER;

/**
 * Lớp đã nạp (lean + populate schoolId, contract.package). `assignedSale` / `createdBy`: user đã tra,
 * `DELETED_USER` nếu id trỏ tới user không còn, null/undefined nếu trống.
 */
export interface ReportCustomer {
  _id: unknown;
  className: string;
  status?: string | null;
  total?: number | null;
  schoolId?: Ref;
  assignedSale?: UserRef;
  createdBy?: UserRef;
  contract?: {
    total?: number | null;
    pricePerMember?: number | null;
    package?: (Ref & { pricePerMember?: number | null }) | null;
    extraServices?: { amount?: number | null }[] | null;
  } | null;
}

export interface GroupRef {
  key: string;
  name: string;
}

const refOf = (ref: Ref, fallback: GroupRef): GroupRef => {
  // populate trả null khi tài liệu tham chiếu đã bị xoá → rơi về nhóm mặc định
  if (!ref || typeof ref !== 'object' || !ref._id) return { ...fallback };
  const name = (ref.name ?? '').trim() || (ref.username ?? '').trim();
  return { key: String(ref._id), name: name || fallback.name };
};

const userRefOf = (ref: UserRef): GroupRef =>
  ref === DELETED_USER ? { ...DELETED_USER_GROUP } : refOf(ref, NO_SALE);

/**
 * Sale của lớp: sale phụ trách → người tạo → "Chưa giao sale". Lớp đã giao sale mà user đó bị xoá thì
 * vào nhóm "Người dùng đã xoá" (không rơi xuống người tạo — người tạo không phải sale của lớp).
 */
export const saleOf = (c: ReportCustomer): GroupRef =>
  c.assignedSale ? userRefOf(c.assignedSale) : userRefOf(c.createdBy);

export const schoolOf = (c: ReportCustomer): GroupRef => refOf(c.schoolId, NO_SCHOOL);

export const packageOf = (c: ReportCustomer): GroupRef => refOf(c.contract?.package, NO_PACKAGE);

const positive = (n: unknown): number => (typeof n === 'number' && n > 0 ? n : 0);

/** Nguồn giá của giá trị ước tính: giá/HS trên hợp đồng, hay giá/HS hiện tại của gói. */
export type EstimateSource = 'contract_price' | 'package_price';
/** Vì sao lớp đã chốt chưa có giá trị: không có giá nào, hoặc có giá nhưng sĩ số = 0. */
export type MissingReason = 'no_price' | 'no_members';

export interface ExpectedValue {
  value: number;
  /** Ước tính = giá/HS × sĩ số (+ dịch vụ thêm) vì hợp đồng chưa có tổng tiền. */
  estimated: boolean;
  estimateSource: EstimateSource | null;
  /** Không tính được giá trị → 0, vào danh sách "Thiếu hợp đồng". */
  missingContract: boolean;
  missingReason: MissingReason | null;
}

/**
 * Giá trị dự kiến của một lớp:
 *  1. `contract.total` > 0 → dùng luôn (tổng in trên hợp đồng = gói + dịch vụ thêm);
 *  2. `contract.pricePerMember` > 0 → giá/HS × sĩ số + dịch vụ thêm (cùng công thức với form hợp
 *     đồng), ước tính theo giá hợp đồng;
 *  3. giá/HS hiện tại của gói trên hợp đồng > 0 → như trên, ước tính theo giá gói;
 *  4. không có giá nào, hoặc có giá mà sĩ số = 0 → 0, thiếu hợp đồng (kèm lý do).
 */
export const expectedValueOf = (c: ReportCustomer): ExpectedValue => {
  const contractTotal = positive(c.contract?.total);
  if (contractTotal) {
    return {
      value: contractTotal,
      estimated: false,
      estimateSource: null,
      missingContract: false,
      missingReason: null,
    };
  }
  const contractPrice = positive(c.contract?.pricePerMember);
  const packagePrice = positive(c.contract?.package?.pricePerMember);
  const price = contractPrice || packagePrice;
  const members = positive(c.total);
  if (!price || !members) {
    return {
      value: 0,
      estimated: false,
      estimateSource: null,
      missingContract: true,
      missingReason: price ? 'no_members' : 'no_price',
    };
  }
  const extras = (c.contract?.extraServices ?? []).reduce((s, e) => s + positive(e?.amount), 0);
  return {
    value: price * members + extras,
    estimated: true,
    estimateSource: contractPrice ? 'contract_price' : 'package_price',
    missingContract: false,
    missingReason: null,
  };
};

export interface ClassRow {
  _id: string;
  className: string;
  status: CustomerStatus;
  closed: boolean;
  school: GroupRef;
  sale: GroupRef;
  package: GroupRef;
  /** Sĩ số */
  members: number;
  /** Giá trị dự kiến — 0 với lớp chưa chốt (không tính vào doanh thu dự kiến). */
  expected: number;
  estimated: boolean;
  estimateSource: EstimateSource | null;
  missingContract: boolean;
  missingReason: MissingReason | null;
  /** Tổng các khoản thu gắn với lớp. */
  collected: number;
  /** expected − collected (âm = thu dư). 0 với lớp chưa chốt / thiếu hợp đồng (chưa có giá trị để so). */
  remaining: number;
}

/** Ghép lớp với tổng thu (map customerId → tổng tiền thu) thành dòng báo cáo. */
export const buildClassRows = (
  customers: ReportCustomer[],
  collectedById: Map<string, number>,
): ClassRow[] =>
  customers.map((c) => {
    const status = normalizeStatus(c.status);
    const closed = isClosedStatus(status);
    const ev: ExpectedValue = closed
      ? expectedValueOf(c)
      : {
          value: 0,
          estimated: false,
          estimateSource: null,
          missingContract: false,
          missingReason: null,
        };
    const collected = collectedById.get(String(c._id)) ?? 0;
    return {
      _id: String(c._id),
      className: c.className,
      status,
      closed,
      school: schoolOf(c),
      sale: saleOf(c),
      package: packageOf(c),
      members: positive(c.total),
      expected: ev.value,
      estimated: ev.estimated,
      estimateSource: ev.estimateSource,
      missingContract: ev.missingContract,
      missingReason: ev.missingReason,
      collected,
      remaining: closed && !ev.missingContract ? ev.value - collected : 0,
    };
  });

export interface GroupTotal extends GroupRef {
  /** Số lớp trong nhóm */
  count: number;
  value: number;
}

/** Gộp dòng theo nhóm (sale / trường / gói), cộng `valueOf`; sắp giảm dần theo giá trị rồi tên. */
export const groupRows = (
  rows: ClassRow[],
  keyOf: (r: ClassRow) => GroupRef,
  valueOf: (r: ClassRow) => number,
): GroupTotal[] => {
  const map = new Map<string, GroupTotal>();
  for (const r of rows) {
    const ref = keyOf(r);
    const g = map.get(ref.key) ?? { ...ref, count: 0, value: 0 };
    g.count += 1;
    g.value += valueOf(r);
    map.set(ref.key, g);
  }
  return [...map.values()].sort((a, b) => b.value - a.value || a.name.localeCompare(b.name, 'vi'));
};

const sum = (rows: ClassRow[], f: (r: ClassRow) => number) => rows.reduce((s, r) => s + f(r), 0);

/** Trang "Hiện trạng": số lớp theo trạng thái, công nợ lớp đã chốt, số lớp theo sale. */
export const buildStatusReport = (rows: ClassRow[]) => {
  const statusCounts = CUSTOMER_STATUSES.map((status) => ({
    status,
    label: CUSTOMER_STATUS_LABELS[status],
    count: rows.filter((r) => r.status === status).length,
  }));

  const closed = rows.filter((r) => r.closed);
  // Lớp có giá trị dự kiến mới so được với số đã thu; lớp thiếu hợp đồng xếp cuối bảng công nợ.
  const valued = closed.filter((r) => !r.missingContract);
  const debtRows = [...closed].sort(
    (a, b) =>
      Number(a.missingContract) - Number(b.missingContract) ||
      b.remaining - a.remaining ||
      a.className.localeCompare(b.className, 'vi'),
  );

  const saleMap = new Map<
    string,
    GroupRef & { count: number; counts: Record<CustomerStatus, number> }
  >();
  for (const r of rows) {
    const g = saleMap.get(r.sale.key) ?? {
      ...r.sale,
      count: 0,
      counts: Object.fromEntries(CUSTOMER_STATUSES.map((s) => [s, 0])) as Record<
        CustomerStatus,
        number
      >,
    };
    g.count += 1;
    g.counts[r.status] += 1;
    saleMap.set(r.sale.key, g);
  }
  const bySale = [...saleMap.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'vi'),
  );

  return {
    totalClasses: rows.length,
    statusCounts,
    debt: {
      closedCount: closed.length,
      /** Lớp đã chốt chưa có giá trị dự kiến — không tính vào các tổng công nợ bên dưới. */
      missingContractCount: closed.length - valued.length,
      expected: sum(valued, (r) => r.expected),
      collected: sum(valued, (r) => r.collected),
      /** Công nợ = tổng phần còn phải thu (không trừ các lớp thu dư). */
      outstanding: sum(valued, (r) => Math.max(0, r.remaining)),
      overpaid: sum(valued, (r) => Math.max(0, -r.remaining)),
      rows: debtRows,
    },
    bySale,
  };
};

/** Trang "Doanh thu dự kiến": chỉ lớp đã chốt. */
export const buildExpectedReport = (rows: ClassRow[]) => {
  const closed = rows.filter((r) => r.closed);
  const valued = closed.filter((r) => !r.missingContract);
  const expected = (r: ClassRow) => r.expected;
  return {
    total: sum(valued, expected),
    fromContracts: sum(
      valued.filter((r) => !r.estimated),
      expected,
    ),
    estimated: sum(
      valued.filter((r) => r.estimated),
      expected,
    ),
    closedCount: closed.length,
    estimatedCount: valued.filter((r) => r.estimated).length,
    /** Trong số lớp ước tính: số lớp lấy giá/HS hiện tại của gói (hợp đồng không có giá/HS). */
    packagePriceCount: valued.filter((r) => r.estimateSource === 'package_price').length,
    bySale: groupRows(valued, (r) => r.sale, expected),
    bySchool: groupRows(valued, (r) => r.school, expected),
    byPackage: groupRows(valued, (r) => r.package, expected),
    rows: [...valued].sort(
      (a, b) => b.expected - a.expected || a.className.localeCompare(b.className, 'vi'),
    ),
    missingContract: closed
      .filter((r) => r.missingContract)
      .sort((a, b) => a.className.localeCompare(b.className, 'vi')),
  };
};

/**
 * Trang "Doanh thu thực tế": mọi khoản thu gắn với lớp của mùa (kể cả lớp chưa chốt / không chốt
 * đã nộp tiền). Bảng: lớp đã chốt + lớp có thu.
 */
export const buildActualReport = (rows: ClassRow[], unlinkedIncome = 0) => {
  const listed = rows.filter((r) => r.closed || r.collected > 0);
  const collected = (r: ClassRow) => r.collected;
  const paying = rows.filter((r) => r.collected > 0);
  // Tỉ lệ thu chỉ so trên lớp đã chốt có giá trị dự kiến (thiếu hợp đồng thì không có mẫu số).
  const valued = rows.filter((r) => r.closed && !r.missingContract);
  return {
    total: sum(rows, collected),
    /** Khoản thu không gắn lớp trong mùa — chỉ để đối chiếu, không cộng vào `total`. */
    unlinkedIncome,
    payingCount: paying.length,
    expected: sum(valued, (r) => r.expected),
    collectedFromClosed: sum(valued, collected),
    bySale: groupRows(paying, (r) => r.sale, collected),
    bySchool: groupRows(paying, (r) => r.school, collected),
    byPackage: groupRows(paying, (r) => r.package, collected),
    rows: listed.sort(
      (a, b) => b.collected - a.collected || a.className.localeCompare(b.className, 'vi'),
    ),
  };
};
