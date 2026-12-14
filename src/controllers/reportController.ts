import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import Customer from '../models/Customer';
import Transaction from '../models/Transaction';
import User from '../models/User';
import { sendResponse } from '../utils/response';
import { RECEIVED_INCOME_MATCH } from '../utils/accountantConfirmation';
import {
  buildActualReport,
  buildClassRows,
  buildExpectedReport,
  buildStatusReport,
  DELETED_USER,
  type ClassRow,
  type ReportCustomer,
} from '../utils/reports';

const queryStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * Nạp mọi lớp của mùa đang chọn (`?season=`; bỏ trống = mọi mùa, như danh sách lớp) cùng tổng thu
 * của từng lớp. Trả null (đã gửi 400) nếu season sai định dạng.
 *
 * Tổng thu lọc theo MÙA CỦA LỚP, không theo `transaction.season`: mùa của giao dịch tính theo ngày
 * thu, nên lớp mùa này nộp cọc từ trước khi mùa bắt đầu (hoặc trả nốt sau khi mùa kết thúc) sẽ bị
 * chia sang mùa khác → công nợ của lớp sai. Gắn theo lớp thì mọi khoản thu của lớp đều được tính.
 */
const loadRows = async (
  req: Request,
  res: Response,
): Promise<{ rows: ClassRow[]; season: Types.ObjectId | null } | null> => {
  const seasonStr = queryStr(req.query.season);
  let season: Types.ObjectId | null = null;
  if (seasonStr) {
    if (!mongoose.isValidObjectId(seasonStr)) {
      sendResponse(res, 400, false, 'season không hợp lệ');
      return null;
    }
    season = new Types.ObjectId(seasonStr);
  }

  type RawCustomer = Omit<ReportCustomer, 'assignedSale' | 'createdBy'> & {
    assignedSale?: Types.ObjectId | null;
    createdBy?: Types.ObjectId | null;
  };
  const raw = await Customer.find(season ? { season } : {})
    .select(
      'className status total schoolId assignedSale createdBy contract.total contract.pricePerMember contract.package contract.extraServices.amount',
    )
    .populate('schoolId', 'name')
    .populate('contract.package', 'name pricePerMember')
    .lean<RawCustomer[]>();

  // Tra user bằng tay (không populate): populate trả null cho user đã xoá, không phân biệt được với
  // "chưa giao sale" — ở đây id còn đó mà không tìm thấy user → DELETED_USER.
  const userIds = [
    ...new Set(
      raw
        .flatMap((c) => [c.assignedSale, c.createdBy])
        .filter(Boolean)
        .map(String),
    ),
  ];
  const [users, collected] = await Promise.all([
    userIds.length
      ? User.find({ _id: { $in: userIds } })
          .select('name username')
          .lean<{ _id: Types.ObjectId; name?: string; username: string }[]>()
      : [],
    raw.length
      ? Transaction.aggregate<{ _id: Types.ObjectId; total: number }>([
          // Chỉ khoản thu Kế toán đã xác nhận đã nhận
          { $match: { ...RECEIVED_INCOME_MATCH, customer: { $in: raw.map((c) => c._id) } } },
          { $group: { _id: '$customer', total: { $sum: '$amount' } } },
        ])
      : [],
  ]);
  const usersById = new Map(users.map((u) => [String(u._id), u]));
  const userOf = (id: Types.ObjectId | null | undefined) =>
    id ? (usersById.get(String(id)) ?? DELETED_USER) : null;
  const customers: ReportCustomer[] = raw.map((c) => ({
    ...c,
    assignedSale: userOf(c.assignedSale),
    createdBy: userOf(c.createdBy),
  }));
  const collectedById = new Map(collected.map((r) => [String(r._id), r.total]));

  return { rows: buildClassRows(customers, collectedById), season };
};

/** GET /api/reports/status — Hiện trạng: lớp theo trạng thái, công nợ, theo sale. */
export const getStatusReport = async (req: Request, res: Response): Promise<void> => {
  const loaded = await loadRows(req, res);
  if (!loaded) return;
  sendResponse(res, 200, true, 'OK', buildStatusReport(loaded.rows));
};

/** GET /api/reports/expected-revenue — Doanh thu dự kiến của các lớp đã chốt. */
export const getExpectedRevenueReport = async (req: Request, res: Response): Promise<void> => {
  const loaded = await loadRows(req, res);
  if (!loaded) return;
  sendResponse(res, 200, true, 'OK', buildExpectedReport(loaded.rows));
};

/** GET /api/reports/actual-revenue — Doanh thu thực tế (các khoản thu gắn với lớp). */
export const getActualRevenueReport = async (req: Request, res: Response): Promise<void> => {
  const loaded = await loadRows(req, res);
  if (!loaded) return;
  // Thu không gắn lớp: lọc theo `transaction.season` (tự gán theo ngày thu) — không có lớp để lấy mùa.
  const [unlinked] = await Transaction.aggregate<{ total: number }>([
    {
      $match: {
        ...RECEIVED_INCOME_MATCH,
        customer: null,
        ...(loaded.season ? { season: loaded.season } : {}),
      },
    },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  sendResponse(res, 200, true, 'OK', buildActualReport(loaded.rows, unlinked?.total ?? 0));
};
