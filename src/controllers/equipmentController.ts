import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Equipment, {
  ASSIGNABLE_STATUSES,
  EQUIPMENT_STATUSES,
  type EquipmentStatus,
} from '../models/Equipment';
import EquipmentLog from '../models/EquipmentLog';
import EquipmentType from '../models/EquipmentType';
import User from '../models/User';
import { notifyUser } from '../services/telegramService';
import { sendResponse } from '../utils/response';
import { escapeHtml } from '../utils/seoHtml';
import { canManageEquipment, EQUIPMENT_FORBIDDEN_MSG } from '../utils/permissions';

export const STATUS_LABELS: Record<EquipmentStatus, string> = {
  available: 'Trong kho',
  in_use: 'Đang có người cầm',
  repair: 'Đang sửa/bảo hành',
  broken: 'Hỏng',
  lost: 'Mất',
  retired: 'Ngừng sử dụng',
};

const USER_FIELDS = 'name username';
const LOG_LIMIT = 200;
const NOTE_MAX = 500;
const NAME_MAX = 200;
const SERIAL_MAX = 200;
const DEVICE_NOTE_MAX = 1000;
/** Ảnh đã resize ở client (~800px JPEG) thường < 300KB; chặn trên để không phình document. */
const IMAGE_MAX_CHARS = 2_000_000;
const THUMBNAIL_MAX_CHARS = 200_000;
const DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;

const denyUnlessManager = (req: Request, res: Response): boolean => {
  if (canManageEquipment(req.user)) return false;
  sendResponse(res, 403, false, EQUIPMENT_FORBIDDEN_MSG);
  return true;
};

const invalidId = (res: Response, id: string): boolean => {
  if (mongoose.isValidObjectId(id)) return false;
  sendResponse(res, 400, false, 'ID không hợp lệ');
  return true;
};

const parseNote = (v: unknown): string =>
  typeof v === 'string' ? v.trim().slice(0, NOTE_MAX) : '';

/** Thiết bị kèm loại + người cầm; danh sách / kết quả thao tác bỏ ảnh lớn, chi tiết thì giữ. */
/**
 * Trường ẩn khi đọc: ảnh lớn (trừ API chi tiết) và giá mua (chỉ Superadmin/Admin được xem —
 * chặn ở server, không chỉ ẩn trên giao diện).
 */
const hiddenFields = (req: Request, withImage: boolean) =>
  [!withImage && '-image', !canManageEquipment(req.user) && '-purchasePrice']
    .filter(Boolean)
    .join(' ');

const findPopulated = (req: Request, id: string, withImage: boolean) => {
  const query = Equipment.findById(id).populate('type', 'name').populate('holder', USER_FIELDS);
  const hidden = hiddenFields(req, withImage);
  if (hidden) query.select(hidden);
  return query.lean();
};

interface EquipmentFields {
  name: string;
  type: string | null;
  serial: string;
  purchasePrice: number | null;
  purchaseDate: Date | null;
  note: string;
  /** undefined = giữ ảnh cũ; null = xoá ảnh */
  image?: string | null;
  thumbnail?: string | null;
}

/** Kiểm tra body tạo/sửa thiết bị. Trạng thái và người cầm chỉ đổi qua các thao tác giao/nhận. */
export const parseEquipmentBody = async (
  body: Record<string, unknown>,
): Promise<{ value?: EquipmentFields; error?: string }> => {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return { error: 'Tên thiết bị không được để trống' };
  if (name.length > NAME_MAX) return { error: `Tên thiết bị tối đa ${NAME_MAX} ký tự` };
  const serial = typeof body.serial === 'string' ? body.serial.trim() : '';
  if (serial.length > SERIAL_MAX) return { error: `Số serial / mã tối đa ${SERIAL_MAX} ký tự` };
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > DEVICE_NOTE_MAX) return { error: `Ghi chú tối đa ${DEVICE_NOTE_MAX} ký tự` };

  let type: string | null = null;
  if (body.type !== undefined && body.type !== null && body.type !== '') {
    if (!mongoose.isValidObjectId(body.type)) return { error: 'Loại thiết bị không hợp lệ' };
    if (!(await EquipmentType.exists({ _id: body.type }))) {
      return { error: 'Loại thiết bị không tồn tại' };
    }
    type = String(body.type);
  }

  let purchasePrice: number | null = null;
  if (
    body.purchasePrice !== undefined &&
    body.purchasePrice !== null &&
    body.purchasePrice !== ''
  ) {
    const n = Number(body.purchasePrice);
    if (!Number.isFinite(n) || n < 0) return { error: 'Giá mua phải là số không âm' };
    purchasePrice = Math.round(n);
  }

  let purchaseDate: Date | null = null;
  if (body.purchaseDate) {
    const d = new Date(String(body.purchaseDate));
    if (Number.isNaN(d.getTime())) return { error: 'Ngày mua không hợp lệ' };
    purchaseDate = d;
  }

  const value: EquipmentFields = {
    name,
    type,
    serial,
    purchasePrice,
    purchaseDate,
    note,
  };

  if (body.image === null) {
    value.image = null;
    value.thumbnail = null;
  } else if (body.image !== undefined) {
    const { image, thumbnail } = body;
    if (
      typeof image !== 'string' ||
      typeof thumbnail !== 'string' ||
      !DATA_URL_RE.test(image) ||
      !DATA_URL_RE.test(thumbnail)
    ) {
      return { error: 'Ảnh không hợp lệ' };
    }
    if (image.length > IMAGE_MAX_CHARS || thumbnail.length > THUMBNAIL_MAX_CHARS) {
      return { error: 'Ảnh quá lớn, hãy chọn ảnh khác' };
    }
    value.image = image;
    value.thumbnail = thumbnail;
  }

  return { value };
};

/**
 * Ghi lịch sử sau khi thiết bị đã cập nhật (không dùng transaction). Lỗi ghi log chỉ được log ra,
 * không làm hỏng phản hồi: thao tác chính đã thành công.
 */
const writeLog = async (entry: Record<string, unknown>) => {
  try {
    await EquipmentLog.create(entry);
  } catch (err) {
    console.error('[Equipment] Lỗi ghi lịch sử thiết bị:', err);
  }
};

const notifyAssigned = (
  userId: string,
  equipment: { name: string; serial?: string },
  performer: { name?: string; username?: string } | undefined,
  note: string,
) => {
  const by = performer?.name || performer?.username || 'Quản trị viên';
  const text =
    `📷 <b>Bạn vừa được giao thiết bị</b>\n` +
    `${escapeHtml(equipment.name)}${equipment.serial ? ` (${escapeHtml(equipment.serial)})` : ''}\n` +
    `Người giao: ${escapeHtml(by)}` +
    (note ? `\nGhi chú: ${escapeHtml(note)}` : '');
  // Không để lỗi Telegram làm hỏng thao tác giao thiết bị
  notifyUser(userId, text).catch((err: unknown) =>
    console.error('[Telegram] Lỗi gửi thông báo giao thiết bị:', err),
  );
};

// ── Đọc (mọi tài khoản) ──────────────────────────────────────────────────────

/** Danh sách (không kèm ảnh lớn). `?holder=me` → thiết bị người đăng nhập đang cầm. */
export const getAll = async (req: Request, res: Response): Promise<void> => {
  const filter: Record<string, unknown> = {};
  const { holder } = req.query;
  if (holder === 'me') {
    filter.holder = req.user?._id;
  } else if (typeof holder === 'string' && holder) {
    if (invalidId(res, holder)) return;
    filter.holder = holder;
  }
  const items = await Equipment.find(filter)
    .select(hiddenFields(req, false))
    .populate('type', 'name')
    .populate('holder', USER_FIELDS)
    .collation({ locale: 'vi' })
    .sort({ name: 1 })
    .lean();
  sendResponse(res, 200, true, 'OK', items);
};

export const getOne = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (invalidId(res, id)) return;
  const item = await findPopulated(req, id, true);
  if (!item) {
    sendResponse(res, 404, false, 'Không tìm thấy thiết bị');
    return;
  }
  sendResponse(res, 200, true, 'OK', item);
};

export const getLogs = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (invalidId(res, id)) return;
  const logs = await EquipmentLog.find({ equipment: id })
    .sort({ createdAt: -1, _id: -1 })
    .limit(LOG_LIMIT)
    .populate('fromUser', USER_FIELDS)
    .populate('toUser', USER_FIELDS)
    .populate('performedBy', USER_FIELDS)
    .lean();
  sendResponse(res, 200, true, 'OK', logs);
};

// ── Ghi (Superadmin / Admin) ────────────────────────────────────────────────

export const create = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { value, error } = await parseEquipmentBody(req.body);
  if (!value) {
    sendResponse(res, 400, false, error ?? 'Dữ liệu không hợp lệ');
    return;
  }
  const created = await Equipment.create(value);
  sendResponse(
    res,
    201,
    true,
    'Đã thêm thiết bị',
    await findPopulated(req, String(created._id), false),
  );
};

export const update = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { id } = req.params;
  if (invalidId(res, id)) return;
  const { value, error } = await parseEquipmentBody(req.body);
  if (!value) {
    sendResponse(res, 400, false, error ?? 'Dữ liệu không hợp lệ');
    return;
  }
  const updated = await Equipment.findByIdAndUpdate(id, { $set: value }, { runValidators: true });
  if (!updated) {
    sendResponse(res, 404, false, 'Không tìm thấy thiết bị');
    return;
  }
  sendResponse(res, 200, true, 'Đã cập nhật thiết bị', await findPopulated(req, id, false));
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { id } = req.params;
  if (invalidId(res, id)) return;
  const deleted = await Equipment.findByIdAndDelete(id);
  if (!deleted) {
    sendResponse(res, 404, false, 'Không tìm thấy thiết bị');
    return;
  }
  await EquipmentLog.deleteMany({ equipment: id });
  sendResponse(res, 200, true, 'Đã xoá thiết bị');
};

/**
 * Giao thiết bị cho một tài khoản nội bộ. Đang có người A cầm thì chuyển thẳng sang B
 * (ghi một dòng "transfer": A trả + B nhận). Chỉ giao được khi trạng thái là Trong kho / Đang có người cầm.
 */
export const assign = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { id } = req.params;
  if (invalidId(res, id)) return;
  const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
  if (!mongoose.isValidObjectId(userId)) {
    sendResponse(res, 400, false, 'Chọn người nhận thiết bị');
    return;
  }
  const note = parseNote(req.body?.note);
  const target = await User.findById(userId).select('name username isActive').lean();
  if (!target || !target.isActive) {
    sendResponse(res, 400, false, 'Người nhận không tồn tại hoặc đã ngừng hoạt động');
    return;
  }

  // Cập nhật nguyên tử: điều kiện trạng thái + người cầm nằm trong filter, nên hai lượt giao
  // đồng thời không thể ghi đè trạng thái chặn (sửa/hỏng/mất) và log luôn lấy đúng người cầm trước đó.
  const prev = await Equipment.findOneAndUpdate(
    { _id: id, status: { $in: ASSIGNABLE_STATUSES }, holder: { $ne: userId } },
    { $set: { holder: userId, status: 'in_use', heldSince: new Date() } },
    { new: false },
  ).lean();

  if (!prev) {
    const current = await Equipment.findById(id).select('status holder').lean();
    if (!current) {
      sendResponse(res, 404, false, 'Không tìm thấy thiết bị');
    } else if (current.holder && String(current.holder) === userId) {
      sendResponse(res, 409, false, 'Người này đang cầm thiết bị');
    } else {
      sendResponse(
        res,
        409,
        false,
        `Thiết bị đang ở trạng thái "${STATUS_LABELS[current.status]}". Chuyển về "Trong kho" trước khi giao.`,
      );
    }
    return;
  }

  const fromUser = prev.holder ?? null;
  await writeLog({
    equipment: id,
    action: fromUser ? 'transfer' : 'assign',
    fromUser,
    toUser: userId,
    fromStatus: prev.status,
    toStatus: 'in_use',
    note,
    performedBy: req.user?._id ?? null,
  });

  notifyAssigned(userId, prev, req.user, note);

  sendResponse(
    res,
    200,
    true,
    `Đã giao thiết bị cho ${target.name || target.username}`,
    await findPopulated(req, id, false),
  );
};

/** Nhận lại thiết bị về kho: gỡ người cầm, trạng thái về Trong kho. */
export const returnToStorage = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { id } = req.params;
  if (invalidId(res, id)) return;
  const note = parseNote(req.body?.note);

  const prev = await Equipment.findOneAndUpdate(
    { _id: id, holder: { $ne: null } },
    { $set: { holder: null, status: 'available', heldSince: null } },
    { new: false },
  ).lean();

  if (!prev) {
    if (await Equipment.exists({ _id: id })) {
      sendResponse(res, 409, false, 'Thiết bị đang không có ai cầm');
    } else {
      sendResponse(res, 404, false, 'Không tìm thấy thiết bị');
    }
    return;
  }

  await writeLog({
    equipment: id,
    action: 'return',
    fromUser: prev.holder,
    toUser: null,
    fromStatus: prev.status,
    toStatus: 'available',
    note,
    performedBy: req.user?._id ?? null,
  });

  sendResponse(res, 200, true, 'Đã nhận lại thiết bị', await findPopulated(req, id, false));
};

/**
 * Đổi trạng thái (Trong kho / Đang sửa / Hỏng / Mất / Ngừng sử dụng). Luôn gỡ người đang cầm;
 * lịch sử giữ lại người cầm cuối (fromUser). "Đang có người cầm" chỉ đạt được qua thao tác giao.
 */
export const changeStatus = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { id } = req.params;
  if (invalidId(res, id)) return;
  const status = req.body?.status as EquipmentStatus;
  if (!EQUIPMENT_STATUSES.includes(status)) {
    sendResponse(res, 400, false, 'Trạng thái không hợp lệ');
    return;
  }
  if (status === 'in_use') {
    sendResponse(res, 400, false, 'Dùng "Giao cho…" để giao thiết bị cho một người');
    return;
  }
  const note = parseNote(req.body?.note);

  const prev = await Equipment.findOneAndUpdate(
    { _id: id, status: { $ne: status } },
    { $set: { status, holder: null, heldSince: null } },
    { new: false },
  ).lean();

  if (!prev) {
    if (await Equipment.exists({ _id: id })) {
      sendResponse(res, 409, false, `Thiết bị đã ở trạng thái "${STATUS_LABELS[status]}"`);
    } else {
      sendResponse(res, 404, false, 'Không tìm thấy thiết bị');
    }
    return;
  }

  await writeLog({
    equipment: id,
    action: 'status',
    fromUser: prev.holder ?? null,
    toUser: null,
    fromStatus: prev.status,
    toStatus: status,
    note,
    performedBy: req.user?._id ?? null,
  });

  sendResponse(
    res,
    200,
    true,
    `Đã chuyển sang "${STATUS_LABELS[status]}"`,
    await findPopulated(req, id, false),
  );
};
