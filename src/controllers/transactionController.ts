import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import Transaction from '../models/Transaction';
import Season from '../models/Season';
import type { TransactionResponse } from '../types/dto';
import { notifyByRoles } from '../services/telegramService';
import { notifyIncomeConfirmed, notifyPendingIncome } from '../services/incomeNotifications';
import {
  EXPR,
  INCOME_LOCKED_MSG,
  LOCKED_INCOME_FIELDS,
  changedLockedFields,
  confirmationSet,
  isAccountant,
} from '../utils/accountantConfirmation';
import { escapeHtml } from '../utils/seoHtml';
import { resolveSeasonForDate } from '../utils/seasonCache';
import { sendResponse } from '../utils/response';

const isPrivileged = (roles: number[]): boolean => roles.some((r) => r === 0 || r === 1 || r === 5);

/** Người không có quyền xem tất cả chỉ được đọc / sửa / xoá giao dịch của chính mình. */
const ownScope = (req: Request): Record<string, unknown> =>
  isPrivileged(req.user!.roles) ? {} : { createdBy: req.user!._id };

/** Field client được gửi khi tạo / sửa giao dịch. Mọi key khác (_id, createdAt, …) bị bỏ qua. */
const BODY_FIELDS = [
  'customer',
  'type',
  'amount',
  'categoryId',
  'description',
  'date',
  'season',
  'createdBy',
  'accountantConfirmed',
] as const;
const ID_FIELDS = new Set(['customer', 'categoryId', 'season', 'createdBy']);

/**
 * Lấy body tạo / sửa theo danh sách field cho phép (không bao giờ chuyển nguyên `req.body` vào
 * Mongo). Key bắt đầu bằng `$` hoặc chứa `.` (toán tử / đường dẫn lồng) → lỗi. Giá trị phải là kiểu
 * đơn giản (id dạng chuỗi; `{ _id }` từ dữ liệu đã populate được đổi về chuỗi). `createdBy` chỉ
 * người xem được tất cả mới gửi; `accountantConfirmed` chỉ Kế toán.
 */
export const pickTransactionBody = (
  req: Request,
): { data: Record<string, unknown> } | { error: string } => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { data: {} };
  const keys = Object.keys(body);
  if (keys.some((k) => k.startsWith('$') || k.includes('.'))) {
    return { error: 'Dữ liệu giao dịch không hợp lệ' };
  }
  const data: Record<string, unknown> = {};
  for (const f of BODY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, f)) continue;
    let v: unknown = (body as Record<string, unknown>)[f];
    if (ID_FIELDS.has(f) && v && typeof v === 'object' && !Array.isArray(v) && '_id' in v) {
      v = String((v as { _id: unknown })._id);
    }
    if (v !== null && typeof v === 'object') return { error: `${f} không hợp lệ` };
    if (ID_FIELDS.has(f) && v !== null && v !== '' && v !== undefined) {
      if (typeof v !== 'string' || !mongoose.isValidObjectId(v))
        return { error: `${f} không hợp lệ` };
    }
    data[f] = v;
  }
  if ('accountantConfirmed' in data && typeof data.accountantConfirmed !== 'boolean') {
    delete data.accountantConfirmed;
  }
  if (!isAccountant(req.user!.roles)) delete data.accountantConfirmed;
  if (!isPrivileged(req.user!.roles)) delete data.createdBy;
  return { data };
};

const CONFLICT_MSG = 'Giao dịch vừa được người khác thay đổi, vui lòng tải lại';

interface TransactionQuery {
  customer?: string;
  type?: string;
  categoryId?: string;
  createdBy?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: string;
  limit?: string;
  season?: string;
  /** Tìm theo mô tả (không phân biệt hoa thường). */
  search?: string;
  /** Trạng thái kế toán hoàn tiền của khoản chi: `done` | `pending`. */
  refund?: string;
  /** Trạng thái kế toán xác nhận khoản thu: `received` (đã nhận) | `pending` (chờ duyệt). */
  incomeStatus?: string;
  sort?: string;
}

const TYPES = ['income', 'expense'];
const REFUNDS = ['done', 'pending'];
const INCOME_STATUSES = ['received', 'pending'];
const SORTS = ['date_asc', 'date_desc'];
const MAX_LIMIT = 500;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isDateStr = (v: string) => !Number.isNaN(new Date(v).getTime());
const isPositiveInt = (v: string) => /^\d+$/.test(v) && Number(v) > 0;

/** Trả về thông báo lỗi nếu query không hợp lệ, ngược lại `null`. */
const validateQuery = (q: Record<string, unknown>): string | null => {
  const str = (k: string) => (typeof q[k] === 'string' ? (q[k] as string) : undefined);
  for (const k of [
    'customer',
    'type',
    'categoryId',
    'createdBy',
    'dateFrom',
    'dateTo',
    'page',
    'limit',
    'season',
    'search',
    'refund',
    'incomeStatus',
    'sort',
  ]) {
    if (q[k] !== undefined && typeof q[k] !== 'string') return `${k} không hợp lệ`;
  }
  for (const k of ['customer', 'categoryId', 'createdBy', 'season']) {
    const v = str(k);
    if (v && !mongoose.isValidObjectId(v)) return `${k} không hợp lệ`;
  }
  for (const k of ['dateFrom', 'dateTo']) {
    const v = str(k);
    if (v && !isDateStr(v)) return `${k} không hợp lệ`;
  }
  const type = str('type');
  if (type && !TYPES.includes(type)) return 'type không hợp lệ';
  const refund = str('refund');
  if (refund && !REFUNDS.includes(refund)) return 'refund không hợp lệ';
  const incomeStatus = str('incomeStatus');
  if (incomeStatus && !INCOME_STATUSES.includes(incomeStatus)) return 'incomeStatus không hợp lệ';
  const sort = str('sort');
  if (sort && !SORTS.includes(sort)) return 'sort không hợp lệ';
  const page = str('page');
  if (page && !isPositiveInt(page)) return 'page không hợp lệ';
  const limit = str('limit');
  if (limit && (!isPositiveInt(limit) || Number(limit) > MAX_LIMIT)) return 'limit không hợp lệ';
  if ((str('search') ?? '').length > 200) return 'search quá dài';
  return null;
};

const oid = (v: string) => new mongoose.Types.ObjectId(v);

/** Bộ lọc dùng được cho cả `find` lẫn `aggregate` (id đã ép kiểu ObjectId). */
const buildFilter = (q: TransactionQuery) => {
  const filter: Record<string, unknown> = {};
  if (q.customer) filter.customer = oid(q.customer);
  if (q.type) filter.type = q.type;
  if (q.categoryId) filter.categoryId = oid(q.categoryId);
  if (q.createdBy) filter.createdBy = oid(q.createdBy);
  if (q.dateFrom || q.dateTo) {
    const dateRange: Record<string, Date> = {};
    if (q.dateFrom) dateRange.$gte = new Date(q.dateFrom);
    if (q.dateTo) dateRange.$lte = new Date(q.dateTo);
    filter.date = dateRange;
  }
  const search = q.search?.trim();
  if (search) filter.description = { $regex: escapeRegex(search), $options: 'i' };
  if (q.refund && q.incomeStatus) {
    // Hoàn tiền (chỉ khoản chi) + trạng thái nhận (chỉ khoản thu) → không có kết quả
    filter.type = { $in: [] };
  } else if (q.refund) {
    // Chỉ khoản chi mới có trạng thái hoàn tiền; lọc kèm Thu → không có kết quả
    filter.type = q.type && q.type !== 'expense' ? { $in: [] } : 'expense';
    filter.accountantConfirmed = q.refund === 'done' ? true : { $ne: true };
  } else if (q.incomeStatus) {
    filter.type = q.type && q.type !== 'income' ? { $in: [] } : 'income';
    filter.accountantConfirmed = q.incomeStatus === 'received' ? true : { $ne: true };
  }
  return filter;
};

/** Khoảng ngày [đầu ngày bắt đầu, cuối ngày kết thúc] của mùa; null nếu không có mùa. */
const seasonDateRange = async (season: string): Promise<{ $gte: Date; $lte: Date } | null> => {
  if (!mongoose.isValidObjectId(season)) return null;
  const seasonDoc = await Season.findById(season).select('startDate endDate').lean();
  if (!seasonDoc) return null;
  const start = new Date(seasonDoc.startDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(seasonDoc.endDate);
  end.setHours(23, 59, 59, 999);
  return { $gte: start, $lte: end };
};

/**
 * Tổng của toàn bộ tập đã lọc. `income` / `incomeCount` chỉ gồm khoản thu Kế toán đã xác nhận;
 * khoản thu chờ duyệt tách riêng (`pendingIncome`). `pendingRefund` chỉ gồm khoản chi chưa hoàn.
 */
export const filteredTotals = async (match: Record<string, unknown>) => {
  const rows = await Transaction.aggregate<{
    _id: 'income' | 'expense';
    amount: number;
    count: number;
    confirmedAmount: number;
    confirmedCount: number;
  }>([
    { $match: match },
    {
      $group: {
        _id: '$type',
        amount: { $sum: '$amount' },
        count: { $sum: 1 },
        confirmedAmount: {
          $sum: { $cond: [{ $eq: ['$accountantConfirmed', true] }, '$amount', 0] },
        },
        confirmedCount: { $sum: { $cond: [{ $eq: ['$accountantConfirmed', true] }, 1, 0] } },
      },
    },
  ]);
  const inc = rows.find((r) => r._id === 'income');
  const exp = rows.find((r) => r._id === 'expense');
  return {
    income: inc?.confirmedAmount ?? 0,
    incomeCount: inc?.confirmedCount ?? 0,
    pendingIncome: (inc?.amount ?? 0) - (inc?.confirmedAmount ?? 0),
    pendingIncomeCount: (inc?.count ?? 0) - (inc?.confirmedCount ?? 0),
    expense: exp?.amount ?? 0,
    expenseCount: exp?.count ?? 0,
    pendingRefund: (exp?.amount ?? 0) - (exp?.confirmedAmount ?? 0),
  };
};

export const getAll = async (req: Request, res: Response): Promise<void> => {
  const invalid = validateQuery(req.query);
  if (invalid) {
    sendResponse(res, 400, false, invalid);
    return;
  }
  const { page = '1', limit = '20', season, sort, ...rest } = req.query as TransactionQuery;
  const filter = buildFilter(rest);
  if (!isPrivileged(req.user!.roles)) {
    filter.createdBy = req.user!._id;
  }
  // When a season is selected and the user hasn't specified an explicit date range,
  // use the season's date range so overhead transactions (without a customer) are included.
  if (season && !rest.dateFrom && !rest.dateTo) {
    const range = await seasonDateRange(season);
    if (range) filter.date = range;
  }
  const skip = (Number(page) - 1) * Number(limit);
  const dir = sort === 'date_asc' ? 1 : -1;
  const USER_FIELDS = '_id username name roles isActive createdAt';
  const CUSTOMER_FIELDS =
    '_id className schoolId contactName contactPhone contactAddress total totalMale totalFemale notes createdAt';
  const [data, total, totals] = await Promise.all([
    Transaction.find(filter)
      .populate({
        path: 'customer',
        select: CUSTOMER_FIELDS,
        populate: { path: 'schoolId', select: 'name address' },
      })
      .populate('categoryId')
      .populate('createdBy', USER_FIELDS)
      .populate('accountantConfirmedBy', '_id username name')
      .sort({ date: dir, _id: dir })
      .skip(skip)
      .limit(Number(limit))
      .lean<TransactionResponse[]>(),
    Transaction.countDocuments(filter),
    filteredTotals(filter),
  ]);
  sendResponse(res, 200, true, 'OK', data, {
    total,
    page: Number(page),
    limit: Number(limit),
    totals,
  });
};

export const getOne = async (req: Request, res: Response): Promise<void> => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  const tx = await Transaction.findOne({ _id: req.params.id, ...ownScope(req) })
    .populate({ path: 'customer', populate: { path: 'schoolId', select: 'name address' } })
    .populate('categoryId')
    .populate('createdBy')
    .populate('accountantConfirmedBy', '_id username name')
    .lean<TransactionResponse | null>();
  if (!tx) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  sendResponse(res, 200, true, 'OK', tx);
};

/** Thông báo "Giao dịch mới" cho Superadmin / Admin / Kế toán (chạy nền). */
const notifyNewTransaction = (
  tx: { type: string; amount: number; description?: string | null },
  creator: NonNullable<Request['user']>,
  pendingIncome: boolean,
) => {
  const typeLabel = tx.type === 'income' ? '💰 Thu' : '💸 Chi';
  const amount = tx.amount?.toLocaleString('vi-VN') ?? '0';
  const creatorName = escapeHtml(creator.name ?? creator.username);
  const text =
    `🔔 <b>Giao dịch mới</b>\n` +
    `${typeLabel}: <b>${amount} đ</b>${pendingIncome ? ' (chờ Kế toán duyệt)' : ''}\n` +
    `Người tạo: ${creatorName}${tx.description ? `\nMô tả: ${escapeHtml(tx.description)}` : ''}`;
  // Khoản thu chờ duyệt: Kế toán nhận tin "chờ duyệt" riêng → không gửi trùng tin này cho họ
  void notifyByRoles([0, 1, 5], text, pendingIncome ? [5] : []).catch((e: unknown) =>
    console.error('[Telegram] transaction notification failed:', e),
  );
};

export const create = async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  const picked = pickTransactionBody(req);
  if ('error' in picked) {
    sendResponse(res, 400, false, picked.error);
    return;
  }
  const payload: Record<string, unknown> = {
    ...picked.data,
    createdBy: picked.data.createdBy || user._id,
  };
  if (payload.type === 'income') {
    // Khoản thu mới chờ Kế toán duyệt; Kế toán tự nhập thì coi như đã nhận
    Object.assign(payload, confirmationSet(isAccountant(user.roles), user._id as Types.ObjectId));
  }
  if (!payload.season) {
    payload.season = await resolveSeasonForDate(payload.date as string);
  }
  const tx = await Transaction.create(payload);
  sendResponse(res, 201, true, 'Tạo giao dịch thành công', tx);

  const pendingIncome = tx.type === 'income' && !tx.accountantConfirmed;
  notifyNewTransaction(tx, user, pendingIncome);
  if (pendingIncome) notifyPendingIncome(tx, user);
};

type StoredTx = {
  _id: Types.ObjectId;
  type: 'income' | 'expense';
  accountantConfirmed?: boolean;
} & Record<string, unknown>;

/** Khoản thu đã xác nhận + người sửa không phải Kế toán → khoá các field tiền. */
const isLockedFor = (tx: StoredTx, roles: number[]) =>
  tx.type === 'income' && tx.accountantConfirmed === true && !isAccountant(roles);

/** Điều kiện "trạng thái vẫn như lúc đọc" để ghi nguyên tử. */
const sameStateFilter = (tx: StoredTx) => ({
  type: tx.type,
  accountantConfirmed: tx.accountantConfirmed === true ? true : { $ne: true },
});

export const update = async (req: Request, res: Response): Promise<void> => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  const user = req.user!;
  const accountant = isAccountant(user.roles);
  const current = await Transaction.findOne({
    _id: req.params.id,
    ...ownScope(req),
  }).lean<StoredTx | null>();
  if (!current) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  const picked = pickTransactionBody(req);
  if ('error' in picked) {
    sendResponse(res, 400, false, picked.error);
    return;
  }
  const updateData = picked.data;

  // ── Khoá sau khi Kế toán xác nhận đã nhận: chỉ còn sửa được mô tả / người thực hiện ──
  if (isLockedFor(current, user.roles)) {
    if (changedLockedFields(current, updateData).length) {
      sendResponse(res, 403, false, INCOME_LOCKED_MSG);
      return;
    }
    // Không đổi gì → không ghi lại (tránh làm lệch giờ trong `date`, mùa…)
    for (const f of LOCKED_INCOME_FIELDS) delete updateData[f];
  }

  // Nếu đổi ngày mà client không gửi season, tự tính lại
  if (updateData.date && !updateData.season) {
    updateData.season = await resolveSeasonForDate(updateData.date as string);
  }

  // ── Trạng thái xác nhận theo loại sau khi sửa ──
  const nextType = (updateData.type as string | undefined) ?? current.type;
  let becamePendingIncome = false;
  let confirmedNow = false;
  if (nextType === 'income' && current.type !== 'income') {
    // Chi → Thu: như tạo khoản thu mới
    Object.assign(updateData, confirmationSet(accountant, user._id as Types.ObjectId));
    becamePendingIncome = !accountant;
    confirmedNow = accountant;
  } else if (nextType === 'income') {
    const wanted = updateData.accountantConfirmed;
    if (
      accountant &&
      typeof wanted === 'boolean' &&
      wanted !== (current.accountantConfirmed === true)
    ) {
      Object.assign(updateData, confirmationSet(wanted, user._id as Types.ObjectId));
      confirmedNow = wanted;
    } else {
      delete updateData.accountantConfirmed;
    }
  } else if (current.type === 'income') {
    // Thu → Chi: trạng thái "đã nhận" không còn ý nghĩa → chưa hoàn (trừ khi KT gửi kèm)
    updateData.accountantConfirmed =
      accountant && typeof updateData.accountantConfirmed === 'boolean'
        ? updateData.accountantConfirmed
        : false;
    updateData.accountantConfirmedBy = null;
    updateData.accountantConfirmedAt = null;
  } else if (
    typeof updateData.accountantConfirmed === 'boolean' &&
    updateData.accountantConfirmed !== (current.accountantConfirmed === true)
  ) {
    // Khoản chi: Kế toán đổi "đã hoàn" → ghi người / thời điểm (script migrate dựa vào field này)
    Object.assign(
      updateData,
      confirmationSet(updateData.accountantConfirmed, user._id as Types.ObjectId),
    );
  } else {
    delete updateData.accountantConfirmed;
  }

  const tx = await Transaction.findOneAndUpdate(
    { _id: req.params.id, ...ownScope(req), ...sameStateFilter(current) },
    { $set: updateData },
    {
      new: true,
      runValidators: true,
    },
  );
  if (!tx) {
    sendResponse(res, 409, false, CONFLICT_MSG);
    return;
  }
  sendResponse(res, 200, true, 'Cập nhật thành công', tx);

  if (becamePendingIncome) notifyPendingIncome(tx, user);
  if (confirmedNow) notifyIncomeConfirmed([tx._id as Types.ObjectId], user);
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  const current = await Transaction.findOne({ _id: req.params.id, ...ownScope(req) })
    .select('type accountantConfirmed')
    .lean<StoredTx | null>();
  if (!current) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  if (isLockedFor(current, req.user!.roles)) {
    sendResponse(res, 403, false, INCOME_LOCKED_MSG);
    return;
  }
  const tx = await Transaction.findOneAndDelete({
    _id: req.params.id,
    ...ownScope(req),
    ...sameStateFilter(current),
  });
  if (!tx) {
    sendResponse(res, 409, false, CONFLICT_MSG);
    return;
  }
  sendResponse(res, 200, true, 'Đã xóa giao dịch');
};

const ONLY_ACCOUNTANT_MSG = 'Chỉ Kế toán mới được xác nhận khoản thu';
const NOT_INCOME_MSG = 'Chỉ khoản thu mới cần Kế toán xác nhận đã nhận';
const MAX_BULK = 500;

/** PATCH /transactions/:id/confirm-income { confirmed } — Kế toán xác nhận / bỏ xác nhận đã nhận. */
export const confirmIncome = async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  if (!isAccountant(user.roles)) {
    sendResponse(res, 403, false, ONLY_ACCOUNTANT_MSG);
    return;
  }
  if (!mongoose.isValidObjectId(req.params.id)) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  const confirmed = req.body?.confirmed;
  if (typeof confirmed !== 'boolean') {
    sendResponse(res, 400, false, 'confirmed phải là true / false');
    return;
  }
  // Chỉ ghi khi đổi trạng thái (nguyên tử) → biết chắc ai là người xác nhận để báo
  const tx = await Transaction.findOneAndUpdate(
    {
      _id: req.params.id,
      type: 'income',
      accountantConfirmed: confirmed ? { $ne: true } : true,
    },
    { $set: confirmationSet(confirmed, user._id as Types.ObjectId) },
    { new: true },
  );
  if (tx) {
    sendResponse(res, 200, true, confirmed ? 'Đã xác nhận đã nhận' : 'Đã chuyển về chờ duyệt', tx);
    if (confirmed) notifyIncomeConfirmed([tx._id as Types.ObjectId], user);
    return;
  }
  const existing = await Transaction.findById(req.params.id);
  if (!existing) {
    sendResponse(res, 404, false, 'Not found');
  } else if (existing.type !== 'income') {
    sendResponse(res, 400, false, NOT_INCOME_MSG);
  } else {
    // Đã ở đúng trạng thái (bấm trùng / người khác vừa làm) → idempotent
    sendResponse(res, 200, true, 'Không có thay đổi', existing);
  }
};

/** POST /transactions/confirm-income { ids, confirmed } — duyệt / bỏ duyệt nhiều khoản thu. */
export const confirmIncomeBulk = async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  if (!isAccountant(user.roles)) {
    sendResponse(res, 403, false, ONLY_ACCOUNTANT_MSG);
    return;
  }
  const { ids, confirmed } = (req.body ?? {}) as { ids?: unknown; confirmed?: unknown };
  if (typeof confirmed !== 'boolean') {
    sendResponse(res, 400, false, 'confirmed phải là true / false');
    return;
  }
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > MAX_BULK ||
    !ids.every((id) => typeof id === 'string')
  ) {
    sendResponse(res, 400, false, `ids phải là danh sách 1–${MAX_BULK} mã giao dịch`);
    return;
  }
  const requested = [...new Set(ids as string[])];
  const valid = requested.filter((id) => mongoose.isValidObjectId(id));
  const state = { type: 'income', accountantConfirmed: confirmed ? { $ne: true } : true };
  // Chỉ đổi khoản thu đang ở trạng thái ngược lại; id sai / không tồn tại / khoản chi / đã ở đúng
  // trạng thái → bỏ qua (không làm hỏng cả lô)
  const candidates = valid.length
    ? await Transaction.find({ _id: { $in: valid }, ...state })
        .select('_id')
        .lean<{ _id: Types.ObjectId }[]>()
    : [];
  const at = new Date();
  let changed: Types.ObjectId[] = [];
  if (candidates.length) {
    const candidateIds = candidates.map((t) => t._id);
    await Transaction.updateMany(
      { _id: { $in: candidateIds }, ...state },
      { $set: confirmationSet(confirmed, user._id as Types.ObjectId, at) },
    );
    // Đúng các khoản do lần này đổi (người khác có thể vừa đổi trước): duyệt → cùng người + thời
    // điểm; bỏ duyệt → nay đang chờ, không còn người xác nhận
    const mine = await Transaction.find(
      confirmed
        ? { _id: { $in: candidateIds }, accountantConfirmedBy: user._id, accountantConfirmedAt: at }
        : { _id: { $in: candidateIds }, accountantConfirmed: { $ne: true } },
    )
      .select('_id')
      .lean<{ _id: Types.ObjectId }[]>();
    changed = mine.map((t) => t._id);
  }
  const changedSet = new Set(changed.map(String));
  const skipped = requested.filter((id) => !changedSet.has(id));
  sendResponse(res, 200, true, confirmed ? 'Đã xác nhận đã nhận' : 'Đã chuyển về chờ duyệt', {
    requested: requested.length,
    updated: changed.length,
    skipped,
  });
  if (confirmed && changed.length) notifyIncomeConfirmed(changed, user);
};

export const getSummary = async (req: Request, res: Response): Promise<void> => {
  const invalid = validateQuery(req.query);
  if (invalid) {
    sendResponse(res, 400, false, invalid);
    return;
  }
  const { dateFrom, dateTo, season } = req.query as {
    dateFrom?: string;
    dateTo?: string;
    season?: string;
  };
  const matchDate: Record<string, Date> = {};
  if (dateFrom) matchDate.$gte = new Date(dateFrom);
  if (dateTo) matchDate.$lte = new Date(dateTo);
  // Giống getAll: chọn mùa mà không nhập khoảng ngày → dùng khoảng ngày của mùa
  if (season && !dateFrom && !dateTo) {
    const range = await seasonDateRange(season);
    if (range) Object.assign(matchDate, range);
  }

  const dateFilter = Object.keys(matchDate).length ? { date: matchDate } : {};
  const createdByFilter = isPrivileged(req.user!.roles) ? {} : { createdBy: req.user!._id };
  const { isExpense, receivedIncome, pendingIncome, pendingRefund } = EXPR;

  // Một dòng / lớp (kể cả `_id: null` = giao dịch không gắn lớp) để tổng các dòng khớp KPI
  const rows = await Transaction.aggregate([
    { $match: { ...dateFilter, ...createdByFilter } },
    {
      $group: {
        _id: '$customer',
        // Tổng thu chỉ gồm khoản thu Kế toán đã xác nhận; khoản chờ duyệt tách riêng
        income: { $sum: { $cond: [receivedIncome, '$amount', 0] } },
        expense: { $sum: { $cond: [isExpense, '$amount', 0] } },
        incomeCount: { $sum: { $cond: [receivedIncome, 1, 0] } },
        expenseCount: { $sum: { $cond: [isExpense, 1, 0] } },
        pendingIncome: { $sum: { $cond: [pendingIncome, '$amount', 0] } },
        pendingIncomeCount: { $sum: { $cond: [pendingIncome, 1, 0] } },
        pendingRefund: { $sum: { $cond: [pendingRefund, '$amount', 0] } },
        pendingRefundCount: { $sum: { $cond: [pendingRefund, 1, 0] } },
      },
    },
    {
      $lookup: {
        from: 'customers',
        localField: '_id',
        foreignField: '_id',
        as: 'customer',
      },
    },
    {
      $project: {
        customer: { $arrayElemAt: ['$customer', 0] },
        income: 1,
        expense: 1,
        profit: { $subtract: ['$income', '$expense'] },
        count: { $add: ['$incomeCount', '$pendingIncomeCount', '$expenseCount'] },
        incomeCount: 1,
        expenseCount: 1,
        pendingIncome: 1,
        pendingIncomeCount: 1,
        pendingRefund: 1,
        pendingRefundCount: 1,
      },
    },
    // Gắn trường (schoolId → { _id, name, address }) như các API populate khác
    {
      $lookup: {
        from: 'schools',
        // `let` + `$expr` (không dùng localField kèm pipeline) để chạy được cả MongoDB < 5.0
        let: { schoolId: '$customer.schoolId' },
        pipeline: [
          { $match: { $expr: { $eq: ['$_id', '$$schoolId'] } } },
          { $project: { name: 1, address: 1 } },
        ],
        as: 'school',
      },
    },
    {
      $set: {
        customer: {
          $cond: [
            { $ifNull: ['$customer', false] },
            {
              $mergeObjects: [
                '$customer',
                { schoolId: { $ifNull: [{ $arrayElemAt: ['$school', 0] }, null] } },
              ],
            },
            '$$REMOVE',
          ],
        },
      },
    },
    { $unset: ['school', 'customer.legacySchool'] },
    { $sort: { 'customer.className': 1 } },
  ]);

  sendResponse(res, 200, true, 'OK', rows);
};
