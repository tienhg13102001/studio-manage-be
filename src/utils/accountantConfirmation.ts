import { Types } from 'mongoose';

/**
 * Xác nhận của Kế toán trên giao dịch (`Transaction.accountantConfirmed`):
 *  - khoản chi: KT đã hoàn tiền ("Đã hoàn" / "Chưa hoàn") — chỉ là trạng thái, không đổi tổng chi;
 *  - khoản thu: KT đã xác nhận đã nhận tiền ("Đã nhận" / "Chờ duyệt") — khoản thu CHƯA xác nhận
 *    không được tính vào bất kỳ tổng thu nào (tài chính, tổng quan, báo cáo, lớp).
 * Chỉ Kế toán (role 5) được đổi cờ này. Giữ đồng bộ với frontend/src/utils/permissions.ts.
 */

export const ACCOUNTANT_ROLE = 5;

export const isAccountant = (roles: readonly number[] | null | undefined): boolean =>
  !!roles?.includes(ACCOUNTANT_ROLE);

/** Khoản thu đã được Kế toán xác nhận đã nhận — dùng trong `$match` khi cộng tổng thu. */
export const RECEIVED_INCOME_MATCH: { type: 'income'; accountantConfirmed: true } = {
  type: 'income',
  accountantConfirmed: true,
};

/** Giao dịch được tính tiền: mọi khoản chi + khoản thu đã nhận (bỏ khoản thu chờ duyệt). */
export const COUNTED_MATCH: { $or: Record<string, unknown>[] } = {
  $or: [{ type: { $ne: 'income' } }, { accountantConfirmed: true }],
};

const confirmed = { $eq: ['$accountantConfirmed', true] };
const notConfirmed = { $ne: ['$accountantConfirmed', true] };
const isIncome = { $eq: ['$type', 'income'] };
const isExpense = { $eq: ['$type', 'expense'] };

/** Biểu thức aggregation (dùng trong `$cond`). */
export const EXPR = {
  isIncome,
  isExpense,
  receivedIncome: { $and: [isIncome, confirmed] },
  pendingIncome: { $and: [isIncome, notConfirmed] },
  /** Khoản chi KT chưa hoàn tiền. */
  pendingRefund: { $and: [isExpense, notConfirmed] },
};

/** Field "tiền" của khoản thu bị khoá sau khi KT xác nhận (người khác KT không đổi được). */
export const LOCKED_INCOME_FIELDS = [
  'amount',
  'date',
  'customer',
  'type',
  'categoryId',
  'season',
] as const;
export type LockedIncomeField = (typeof LOCKED_INCOME_FIELDS)[number];

export const INCOME_LOCKED_MSG =
  'Khoản thu đã được Kế toán xác nhận — chỉ Kế toán mới được sửa số tiền, ngày, lớp, loại, danh mục, mùa hoặc xoá';

const idStr = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'object' && v !== null && '_id' in v) return String((v as { _id: unknown })._id);
  return String(v);
};

/** Ngày theo `YYYY-MM-DD` (UTC) — form gửi đúng phần ngày của ISO đang lưu. */
const dayStr = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '';
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString().slice(0, 10);
};

/** Giá trị body có đổi field khoá so với giao dịch đang lưu không. */
export const lockedFieldChanged = (
  field: LockedIncomeField,
  current: Record<string, unknown>,
  next: unknown,
): boolean => {
  switch (field) {
    case 'amount':
      return Number(next) !== Number(current.amount);
    case 'date':
      return dayStr(next) !== dayStr(current.date);
    case 'type':
      return String(next) !== String(current.type);
    default:
      return idStr(next) !== idStr(current[field]);
  }
};

/** Các field khoá mà body thực sự gửi lên và có đổi giá trị. */
export const changedLockedFields = (
  current: Record<string, unknown>,
  body: Record<string, unknown>,
): LockedIncomeField[] =>
  LOCKED_INCOME_FIELDS.filter(
    (f) => Object.prototype.hasOwnProperty.call(body, f) && lockedFieldChanged(f, current, body[f]),
  );

/** `$set` khi đổi trạng thái xác nhận khoản thu. */
export const confirmationSet = (
  value: boolean,
  userId: Types.ObjectId | string,
  at = new Date(),
) =>
  value
    ? { accountantConfirmed: true, accountantConfirmedBy: userId, accountantConfirmedAt: at }
    : { accountantConfirmed: false, accountantConfirmedBy: null, accountantConfirmedAt: null };
