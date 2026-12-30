import { Request, Response } from 'express';
import { isValidObjectId, type Types } from 'mongoose';
import Customer from '../models/Customer';
import Student from '../models/Student';
import SizeChangeRequest from '../models/SizeChangeRequest';
import { sendResponse } from '../utils/response';

const MAX_SIZE_LENGTH = 20;
const MAX_NOTE_LENGTH = 200;

interface PopulatedRequest {
  _id: Types.ObjectId;
  student: { _id: Types.ObjectId; name: string; costumes: Types.ObjectId[] } | null;
  costume: { _id: Types.ObjectId; name: string } | null;
  currentSize: string;
  newSize: string;
  note?: string;
  updatedAt: Date;
}

/**
 * Yêu cầu còn hiệu lực của lớp: bỏ những dòng có học sinh đã xoá hoặc trang phục
 * đã bị bỏ khỏi học sinh sau khi gửi. Sắp theo tên học sinh.
 */
const loadRequests = async (customer: string) => {
  const rows = await SizeChangeRequest.find({ customer })
    .populate('student', 'name costumes')
    .populate('costume', 'name')
    .lean<PopulatedRequest[]>();
  return rows
    .filter(
      (r) =>
        r.student &&
        r.costume &&
        (r.student.costumes ?? []).some((c) => String(c) === String(r.costume!._id)),
    )
    .map((r) => ({
      _id: String(r._id),
      student: { _id: String(r.student!._id), name: r.student!.name },
      costume: { _id: String(r.costume!._id), name: r.costume!.name },
      currentSize: r.currentSize,
      newSize: r.newSize,
      note: r.note ?? '',
      updatedAt: r.updatedAt,
    }))
    .sort((a, b) => a.student.name.localeCompare(b.student.name, 'vi'));
};

// ── Public (link đổi size gửi học sinh) ─────────────────────────────────────

export const getPublic = async (req: Request, res: Response): Promise<void> => {
  const { customer } = req.params;
  if (!isValidObjectId(customer)) {
    sendResponse(res, 404, false, 'Không tìm thấy lớp');
    return;
  }
  const cls = await Customer.findById(customer)
    .select('className schoolId sizeChangeLocked')
    .populate<{ schoolId?: { _id: Types.ObjectId; name: string } | null }>('schoolId', 'name')
    .lean();
  if (!cls) {
    sendResponse(res, 404, false, 'Không tìm thấy lớp');
    return;
  }
  const [students, requests] = await Promise.all([
    Student.find({ customer })
      .select('name gender costumes')
      .populate('costumes', 'name')
      .sort({ name: 1 })
      .lean<
        {
          _id: Types.ObjectId;
          name: string;
          gender: 'male' | 'female';
          costumes: { _id: Types.ObjectId; name: string }[];
        }[]
      >(),
    loadRequests(customer),
  ]);
  sendResponse(res, 200, true, 'OK', {
    customer: {
      _id: String(cls._id),
      className: cls.className,
      schoolId: cls.schoolId ? { _id: String(cls.schoolId._id), name: cls.schoolId.name } : null,
    },
    locked: !!cls.sizeChangeLocked,
    students: students.map((s) => ({
      _id: String(s._id),
      name: s.name,
      gender: s.gender,
      costumes: (s.costumes ?? [])
        .filter(Boolean)
        .map((c) => ({ _id: String(c._id), name: c.name })),
    })),
    requests: requests.map(({ student, costume, currentSize, newSize, note }) => ({
      student: student._id,
      costume: costume._id,
      currentSize,
      newSize,
      note,
    })),
  });
};

/** Thay toàn bộ yêu cầu đổi size của 1 học sinh (items rỗng = huỷ hết). */
export const savePublicStudent = async (req: Request, res: Response): Promise<void> => {
  const { customer, student } = req.params;
  if (!isValidObjectId(customer) || !isValidObjectId(student)) {
    sendResponse(res, 404, false, 'Không tìm thấy học sinh');
    return;
  }
  const [cls, stu] = await Promise.all([
    Customer.findById(customer).select('sizeChangeLocked').lean(),
    Student.findOne({ _id: student, customer }).select('costumes').lean(),
  ]);
  if (!cls || !stu) {
    sendResponse(res, 404, false, 'Không tìm thấy học sinh');
    return;
  }
  if (cls.sizeChangeLocked) {
    sendResponse(res, 403, false, 'Lớp đã chốt danh sách đổi size');
    return;
  }

  const rawItems: unknown = req.body?.items;
  if (!Array.isArray(rawItems)) {
    sendResponse(res, 400, false, 'items phải là mảng');
    return;
  }
  const ownCostumes = new Set((stu.costumes ?? []).map(String));
  const items = new Map<string, { currentSize: string; newSize: string; note: string }>();
  for (const raw of rawItems as Record<string, unknown>[]) {
    const costume = String(raw?.costume ?? '');
    const currentSize = String(raw?.currentSize ?? '').trim();
    const newSize = String(raw?.newSize ?? '').trim();
    const note = String(raw?.note ?? '').trim();
    if (!ownCostumes.has(costume)) {
      sendResponse(res, 400, false, 'Trang phục không thuộc học sinh này');
      return;
    }
    if (!currentSize || !newSize) {
      sendResponse(res, 400, false, 'Vui lòng nhập đủ size hiện tại và size đổi');
      return;
    }
    if (currentSize.length > MAX_SIZE_LENGTH || newSize.length > MAX_SIZE_LENGTH) {
      sendResponse(res, 400, false, `Size tối đa ${MAX_SIZE_LENGTH} ký tự`);
      return;
    }
    if (note.length > MAX_NOTE_LENGTH) {
      sendResponse(res, 400, false, `Ghi chú tối đa ${MAX_NOTE_LENGTH} ký tự`);
      return;
    }
    items.set(costume, { currentSize, newSize, note });
  }

  await SizeChangeRequest.deleteMany({ student });
  if (items.size > 0) {
    await SizeChangeRequest.insertMany(
      [...items].map(([costume, sizes]) => ({ customer, student, costume, ...sizes })),
    );
  }
  sendResponse(
    res,
    200,
    true,
    items.size > 0 ? 'Đã gửi yêu cầu đổi size' : 'Đã huỷ yêu cầu đổi size',
  );
};

// ── Admin (trang Thông tin học sinh) ────────────────────────────────────────

export const getForCustomer = async (req: Request, res: Response): Promise<void> => {
  const cls = await Customer.findById(req.params.id).select('sizeChangeLocked').lean();
  if (!cls) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  sendResponse(res, 200, true, 'OK', {
    locked: !!cls.sizeChangeLocked,
    requests: await loadRequests(req.params.id),
  });
};

/** Xoá yêu cầu đổi size của cả lớp, hoặc của 1 học sinh khi có `:student`. */
export const removeForCustomer = async (req: Request, res: Response): Promise<void> => {
  const { id, student } = req.params;
  if (student !== undefined && !isValidObjectId(student)) {
    sendResponse(res, 404, false, 'Không tìm thấy học sinh');
    return;
  }
  const { deletedCount } = await SizeChangeRequest.deleteMany(
    student ? { customer: id, student } : { customer: id },
  );
  sendResponse(res, 200, true, 'Đã xoá yêu cầu đổi size', { deleted: deletedCount });
};

/** Nhân viên xoá 1 yêu cầu (1 món của 1 học sinh). */
export const removeOneForCustomer = async (req: Request, res: Response): Promise<void> => {
  const { id, requestId } = req.params;
  if (!isValidObjectId(requestId)) {
    sendResponse(res, 404, false, 'Không tìm thấy yêu cầu');
    return;
  }
  const deleted = await SizeChangeRequest.findOneAndDelete({ _id: requestId, customer: id });
  if (!deleted) {
    sendResponse(res, 404, false, 'Không tìm thấy yêu cầu');
    return;
  }
  sendResponse(res, 200, true, 'Đã xoá yêu cầu đổi size', { deleted: 1 });
};

/** Nhân viên sửa 1 yêu cầu (size hiện tại, size đổi, ghi chú) — kể cả khi link đã khoá. */
export const updateForCustomer = async (req: Request, res: Response): Promise<void> => {
  const { id, requestId } = req.params;
  if (!isValidObjectId(requestId)) {
    sendResponse(res, 404, false, 'Không tìm thấy yêu cầu');
    return;
  }
  const currentSize = String(req.body?.currentSize ?? '').trim();
  const newSize = String(req.body?.newSize ?? '').trim();
  const note = String(req.body?.note ?? '').trim();
  if (!currentSize || !newSize) {
    sendResponse(res, 400, false, 'Vui lòng nhập đủ size hiện tại và size đổi');
    return;
  }
  if (currentSize.length > MAX_SIZE_LENGTH || newSize.length > MAX_SIZE_LENGTH) {
    sendResponse(res, 400, false, `Size tối đa ${MAX_SIZE_LENGTH} ký tự`);
    return;
  }
  if (note.length > MAX_NOTE_LENGTH) {
    sendResponse(res, 400, false, `Ghi chú tối đa ${MAX_NOTE_LENGTH} ký tự`);
    return;
  }
  const updated = await SizeChangeRequest.findOneAndUpdate(
    { _id: requestId, customer: id },
    { currentSize, newSize, note },
    { new: true },
  ).lean();
  if (!updated) {
    sendResponse(res, 404, false, 'Không tìm thấy yêu cầu');
    return;
  }
  sendResponse(res, 200, true, 'Đã cập nhật yêu cầu đổi size', {
    currentSize: updated.currentSize,
    newSize: updated.newSize,
    note: updated.note ?? '',
  });
};

export const setLock = async (req: Request, res: Response): Promise<void> => {
  if (typeof req.body?.locked !== 'boolean') {
    sendResponse(res, 400, false, 'locked phải là true/false');
    return;
  }
  const cls = await Customer.findByIdAndUpdate(
    req.params.id,
    { sizeChangeLocked: req.body.locked },
    { new: true },
  )
    .select('sizeChangeLocked')
    .lean();
  if (!cls) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  sendResponse(
    res,
    200,
    true,
    cls.sizeChangeLocked ? 'Đã khoá link đổi size' : 'Đã mở lại link đổi size',
    { locked: !!cls.sizeChangeLocked },
  );
};
